/*
 * T-744 step 2: phone pose from one locked square tag.
 *
 * Port of the single-view half of T-406 two_view_pose.gd
 * (connortrue/revvl, branch t406-two-phone): fit a homography from the metric
 * tag plane to the four tag corners in the image, then split it with the
 * pinhole camera matrix K = [[f, 0, cx], [0, f, cy], [0, 0, 1]].
 *
 * Plain JavaScript, no library, no network. Works in the browser
 * (globalThis.TagPose) and in Node (module.exports).
 *
 * Tag frame (the pose frame):
 *   origin at the tag centre, x to the right along the tag as the camera sees
 *   the printed side, y down along the tag, z into the tag (away from the
 *   camera). A phone that faces the tag straight on sits at (0, 0, -d):
 *   distance_m is d, a positive number.
 *
 * rotation is a row-major 3x3 matrix that maps a vector in camera
 * coordinates (x right, y down, z forward) to the tag frame:
 *   p_tag = rotation * p_cam + position_m.
 *
 * orientation_deg holds yaw, pitch and roll in degrees from
 *   rotation = Ry(yaw) * Rx(pitch) * Rz(roll),
 * so all three are 0 when the phone faces the tag straight on, upright in the
 * same plane as the tag.
 *
 * Estimated, not measured: the browser gives no camera focal length for
 * getUserMedia, so the focal length comes from an assumed field of view over
 * the long side of the frame (default 65 degrees) and the principal point is
 * the frame centre. See receiver/README.md for accuracy notes.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.TagPose = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var TAG_SIDE_M = 0.063; // T-406 square inner card tag, 63 x 63 mm
  var DEFAULT_FOV_DEG = 65; // assumed field of view over the long frame side
  var MAX_ORTHOGONALITY_ERROR = 0.25;
  var MAX_SCALE_MISMATCH = 0.35;
  var MIN_TAG_SIDE_PX = 30;
  var CONFIDENT_TAG_SIDE_PX = 90;

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function deg(rad) {
    return rad * 180 / Math.PI;
  }

  function allFinite(values) {
    for (var i = 0; i < values.length; i++) {
      if (!isFinite(values[i])) return false;
    }
    return true;
  }

  /** Focal length in pixels from a field of view over the long frame side. */
  function focalFromFov(fovDeg, frameW, frameH) {
    var longSide = Math.max(frameW, frameH);
    return (longSide * 0.5) / Math.tan((fovDeg * Math.PI / 180) * 0.5);
  }

  /** Solve the 8x8 homography from four world points to four image points. */
  function solveHomography(world, image) {
    if (!world || !image || world.length !== 4 || image.length !== 4) return null;
    var rows = [];
    for (var i = 0; i < 4; i++) {
      var wx = world[i][0];
      var wy = world[i][1];
      var u = image[i][0];
      var v = image[i][1];
      rows.push([wx, wy, 1, 0, 0, 0, -wx * u, -wy * u, u]);
      rows.push([0, 0, 0, wx, wy, 1, -wx * v, -wy * v, v]);
    }
    for (var col = 0; col < 8; col++) {
      var pivot = col;
      for (var row = col + 1; row < 8; row++) {
        if (Math.abs(rows[row][col]) > Math.abs(rows[pivot][col])) pivot = row;
      }
      if (Math.abs(rows[pivot][col]) < 1e-12) return null;
      if (pivot !== col) {
        var swap = rows[col];
        rows[col] = rows[pivot];
        rows[pivot] = swap;
      }
      var divisor = rows[col][col];
      for (var k = col; k < 9; k++) rows[col][k] /= divisor;
      for (var r2 = 0; r2 < 8; r2++) {
        if (r2 === col) continue;
        var factor = rows[r2][col];
        if (Math.abs(factor) < 1e-15) continue;
        for (var k2 = col; k2 < 9; k2++) rows[r2][k2] -= factor * rows[col][k2];
      }
    }
    var h = [];
    for (var j = 0; j < 8; j++) h.push(rows[j][8]);
    h.push(1.0);
    if (!allFinite(h)) return null;
    return h;
  }

  function applyH(h, x, y) {
    var w = h[6] * x + h[7] * y + h[8];
    if (Math.abs(w) < 1e-12) return null;
    return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
  }

  function reprojectionRms(h, world, image) {
    var total = 0;
    for (var i = 0; i < world.length; i++) {
      var got = applyH(h, world[i][0], world[i][1]);
      if (!got) return Infinity;
      var dx = got[0] - image[i][0];
      var dy = got[1] - image[i][1];
      total += dx * dx + dy * dy;
    }
    return Math.sqrt(total / world.length);
  }

  function unknown(reason) {
    return { ok: false, reason: reason, pose: null, confidence: 0 };
  }

  function dot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  }

  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }

  function norm(a) {
    var len = Math.sqrt(dot(a, a));
    if (len < 1e-12) return null;
    return [a[0] / len, a[1] / len, a[2] / len];
  }

  /**
   * Pose from four tag corners in the image, in the tag-finder order:
   * [top-left, top-right, bottom-right, bottom-left] clockwise on screen.
   * opts: { focalPx, fovDeg, sideM, focalSource }
   */
  function poseFromCorners(corners, frameW, frameH, opts) {
    opts = opts || {};
    if (!corners || corners.length !== 4) return unknown("need four tag corners");
    if (!(frameW > 0) || !(frameH > 0)) return unknown("frame size is missing");

    var fovDeg = opts.fovDeg > 0 ? opts.fovDeg : DEFAULT_FOV_DEG;
    var givenFocal = opts.focalPx > 0;
    var focalPx = givenFocal ? opts.focalPx : focalFromFov(fovDeg, frameW, frameH);
    var focalSource = givenFocal ? (opts.focalSource || "given") : "assumed";
    var sideM = opts.sideM > 0 ? opts.sideM : TAG_SIDE_M;

    for (var c = 0; c < 4; c++) {
      if (!corners[c] || !isFinite(corners[c][0]) || !isFinite(corners[c][1])) {
        return unknown("tag corner is not a finite point");
      }
    }

    // Mean image side of the square: a small tag gives a noisy pose.
    var sideSum = 0;
    for (var s = 0; s < 4; s++) {
      var a = corners[s];
      var b = corners[(s + 1) % 4];
      sideSum += Math.sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]));
    }
    var sidePx = sideSum / 4;
    if (!isFinite(sidePx) || sidePx < MIN_TAG_SIDE_PX) {
      return unknown("tag too small for a stable pose (" + Math.round(sidePx) + " px side)");
    }

    // Metric tag plane, top-left corner at the origin.
    var world = [[0, 0], [sideM, 0], [sideM, sideM], [0, sideM]];
    var h = solveHomography(world, corners);
    if (!h) return unknown("cannot fit the tag homography");

    var cx = frameW * 0.5;
    var cy = frameH * 0.5;
    // M = K^-1 * H, columns m1, m2, m3.
    var m1 = [(h[0] - cx * h[6]) / focalPx, (h[3] - cy * h[6]) / focalPx, h[6]];
    var m2 = [(h[1] - cx * h[7]) / focalPx, (h[4] - cy * h[7]) / focalPx, h[7]];
    var m3 = [(h[2] - cx * h[8]) / focalPx, (h[5] - cy * h[8]) / focalPx, h[8]];
    if (!allFinite(m1) || !allFinite(m2) || !allFinite(m3)) return unknown("homography is degenerate");

    var n1 = Math.sqrt(dot(m1, m1));
    var n2 = Math.sqrt(dot(m2, m2));
    if (n1 < 1e-12 || n2 < 1e-12) return unknown("homography is degenerate");
    var scaleMismatch = Math.abs(n1 - n2) / Math.max(n1, n2);
    if (scaleMismatch > MAX_SCALE_MISMATCH) return unknown("tag shape does not fit one square in 3D (scale mismatch " + scaleMismatch.toFixed(2) + ")");

    var scale = (n1 + n2) * 0.5;
    if (scale < 1e-12) return unknown("homography has no metric scale");
    var r1 = [m1[0] / scale, m1[1] / scale, m1[2] / scale];
    var r2 = [m2[0] / scale, m2[1] / scale, m2[2] / scale];
    var t = [m3[0] / scale, m3[1] / scale, m3[2] / scale];
    if (t[2] < 0) {
      r1 = [-r1[0], -r1[1], -r1[2]];
      r2 = [-r2[0], -r2[1], -r2[2]];
      t = [-t[0], -t[1], -t[2]];
    }
    var r1n = norm(r1);
    var r2pre = norm(r2);
    if (!r1n || !r2pre) return unknown("homography axes collapse");
    var orthoError = Math.abs(dot(r1n, r2pre));
    if (orthoError > MAX_ORTHOGONALITY_ERROR) {
      return unknown("tag corners do not fit a square view (orthogonality " + orthoError.toFixed(2) + ")");
    }
    // Gram-Schmidt on r2, then r3 = r1 x r2. Columns of R_cam_tag.
    var proj = dot(r1n, r2pre);
    var r2raw = [r2pre[0] - r1n[0] * proj, r2pre[1] - r1n[1] * proj, r2pre[2] - r1n[2] * proj];
    var r2n = norm(r2raw);
    if (!r2n) return unknown("homography axes collapse");
    var r3n = norm(cross(r1n, r2n));
    if (!r3n) return unknown("homography axes collapse");

    // R maps tag-plane points (relative to the tag's top-left corner) to the
    // camera frame: X_cam = R * X_world + t. Columns are r1n, r2n, r3n.
    var R = [
      [r1n[0], r2n[0], r3n[0]],
      [r1n[1], r2n[1], r3n[1]],
      [r1n[2], r2n[2], r3n[2]]
    ];
    // Camera centre in tag world coordinates, then relative to the tag centre.
    var camTag = [
      -(R[0][0] * t[0] + R[1][0] * t[1] + R[2][0] * t[2]),
      -(R[0][1] * t[0] + R[1][1] * t[1] + R[2][1] * t[2]),
      -(R[0][2] * t[0] + R[1][2] * t[1] + R[2][2] * t[2])
    ];
    var position = [camTag[0] - sideM * 0.5, camTag[1] - sideM * 0.5, camTag[2]];
    // R_ct = R^T maps camera vectors to tag-frame vectors.
    var c0 = [R[0][0], R[0][1], R[0][2]];
    var c1 = [R[1][0], R[1][1], R[1][2]];
    var c2 = [R[2][0], R[2][1], R[2][2]];
    var rotation = [
      c0[0], c1[0], c2[0],
      c0[1], c1[1], c2[1],
      c0[2], c1[2], c2[2]
    ];
    var numbers = position.concat(rotation);
    if (!allFinite(numbers)) return unknown("pose has a non-finite number");

    var distance = Math.sqrt(dot(position, position));
    if (!(distance > 1e-6)) return unknown("tag plane sits at the camera centre");
    // Camera centre must be behind the tag's printed side: z < 0 in tag frame.
    if (!(position[2] < 0)) return unknown("tag plane falls behind the camera");

    // Orientation from R_ct = Ry(yaw) * Rx(pitch) * Rz(roll).
    var r02 = rotation[2], r12 = rotation[5], r22 = rotation[8];
    var r10 = rotation[3], r11 = rotation[4];
    var pitch = Math.asin(clamp(-r12, -1, 1));
    var yaw = Math.atan2(r02, r22);
    var roll = Math.atan2(r10, r11);

    var rms = reprojectionRms(h, world, corners);
    if (!isFinite(rms)) return unknown("cannot reproject the tag corners");

    var geometry = clamp(1 - orthoError / MAX_ORTHOGONALITY_ERROR, 0, 1) *
                   clamp(1 - scaleMismatch / MAX_SCALE_MISMATCH, 0, 1);
    var sizeTerm = clamp((sidePx - MIN_TAG_SIDE_PX) / (CONFIDENT_TAG_SIDE_PX - MIN_TAG_SIDE_PX), 0, 1);
    var confidence = clamp(geometry * sizeTerm, 0, 1);
    if (!isFinite(confidence)) return unknown("confidence is not a finite number");

    return {
      ok: true,
      reason: "",
      confidence: confidence,
      pose: {
        method: "single_tag_plane_homography",
        frame: "tag_centre",
        axes: "x right along tag, y down along tag, z into tag (away from camera)",
        side_m: sideM,
        focal_px: focalPx,
        fov_deg: fovDeg,
        focal_source: focalSource,
        position_m: { x: position[0], y: position[1], z: position[2] },
        distance_m: distance,
        orientation_deg: { yaw: deg(yaw), pitch: deg(pitch), roll: deg(roll) },
        rotation: rotation,
        reprojection_rms_px: rms,
        orthogonality_error: orthoError,
        scale_mismatch: scaleMismatch,
        tag_side_px: sidePx,
        confidence: confidence
      }
    };
  }

  /** Pose from one accepted tag from TagFinder.detectTags. */
  function poseFromTag(tag, frameW, frameH, opts) {
    if (!tag || tag.kind !== "square_tag") return unknown("not a square tag");
    if (!tag.code || tag.code === "0") return unknown("tag has no code");
    if (!tag.corners || tag.corners.length !== 4) return unknown("tag has no four corners");
    return poseFromCorners(tag.corners, frameW, frameH, opts);
  }

  return {
    poseFromCorners: poseFromCorners,
    poseFromTag: poseFromTag,
    focalFromFov: focalFromFov,
    constants: {
      TAG_SIDE_M: TAG_SIDE_M,
      DEFAULT_FOV_DEG: DEFAULT_FOV_DEG,
      MIN_TAG_SIDE_PX: MIN_TAG_SIDE_PX,
      CONFIDENT_TAG_SIDE_PX: CONFIDENT_TAG_SIDE_PX,
      MAX_ORTHOGONALITY_ERROR: MAX_ORTHOGONALITY_ERROR,
      MAX_SCALE_MISMATCH: MAX_SCALE_MISMATCH
    }
  };
});
