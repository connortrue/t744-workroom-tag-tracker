/*
 * T-744 step 3: pose to scene for the web viewer ("workroom desk" project).
 *
 * The tracker page sends pose numbers in the tag frame:
 *   origin at the tag centre, x right, y down, z into the tag, camera in
 *   front of the tag at negative z. rotation maps camera vectors (x right,
 *   y down, z forward) to the tag frame: p_tag = rotation * p_cam + position.
 *
 * The scene world frame is y up, z toward the viewer (the phone side):
 *   world = C * tag, C = diag(1, -1, -1).
 * So the tag card lies on the z = 0 plane facing the phone and the phone sits
 * at world (0, 0, +distance). The scene camera uses the phone pose, so when
 * the phone turns, the view turns; when it tilts, the world tips; when the
 * phone moves closer, the scene grows.
 *
 * Only a locked, steady message with pose numbers gives a camera
 * (cameraFromMessage). Every other message moves nothing.
 *
 * Plain JavaScript, no library. Works in the browser (globalThis.PoseView)
 * and in Node (module.exports).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.PoseView = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var DEFAULT_FOV_DEG = 65; // same assumed phone field of view as the tracker
  var NEAR_M = 0.01;
  var TAG_SIDE_M = 0.063;

  function finite(v) {
    return typeof v === "number" && isFinite(v);
  }

  /** Focal length in pixels from a field of view over the long side. */
  function focalFromFov(fovDeg, width, height) {
    if (!(fovDeg > 0) || !(width > 0) || !(height > 0)) return 0;
    return (Math.max(width, height) * 0.5) / Math.tan((fovDeg * Math.PI / 180) * 0.5);
  }

  /** Tag frame to scene world frame: x right, y up, z toward the viewer. */
  function tagToWorld(v) {
    return [v[0], -v[1], -v[2]];
  }

  /**
   * Camera for a pose object from a stream message.
   * Returns { position: [x, y, z] world, basis: row-major 9, world from
   * camera-oriented vectors } or null when the pose is missing or broken.
   */
  function cameraFromPose(pose) {
    if (!pose || typeof pose !== "object") return null;
    var p = pose.position_m;
    var r = pose.rotation;
    if (!p || !finite(p.x) || !finite(p.y) || !finite(p.z)) return null;
    if (!r || r.length !== 9) return null;
    for (var i = 0; i < 9; i++) {
      if (!finite(r[i])) return null;
    }
    // C * R * C with C = diag(1, -1, -1), row-major.
    var basis = [
      r[0], -r[1], -r[2],
      -r[3], r[4], r[5],
      -r[6], r[7], r[8]
    ];
    return {
      position: [p.x, -p.y, -p.z],
      basis: basis
    };
  }

  /** Camera from a stream message only when the lock is locked and steady. */
  function cameraFromMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    if (!msg.lock || msg.lock.locked !== true || msg.lock.steady !== true) return null;
    return cameraFromPose(msg.pose);
  }

  /** World point to camera coordinates: x right, y down, z forward. */
  function toCamera(point, camera) {
    var b = camera.basis;
    var dx = point[0] - camera.position[0];
    var dy = point[1] - camera.position[1];
    var dz = point[2] - camera.position[2];
    var qx = b[0] * dx + b[3] * dy + b[6] * dz;
    var qy = b[1] * dx + b[4] * dy + b[7] * dz;
    var qz = b[2] * dx + b[5] * dy + b[8] * dz;
    return [qx, -qy, -qz];
  }

  /**
   * Project one world point to screen pixels.
   * Returns { x, y, z, inFront }; x and y are NaN when the point is behind
   * the camera.
   */
  function project(point, camera, focal, cx, cy) {
    if (!camera) return { x: NaN, y: NaN, z: 0, inFront: false };
    var c = toCamera(point, camera);
    var inFront = c[2] > 1e-6;
    return {
      x: inFront ? cx + focal * c[0] / c[2] : NaN,
      y: inFront ? cy + focal * c[1] / c[2] : NaN,
      z: c[2],
      inFront: inFront
    };
  }

  /** Clip a camera-space polygon against z = near. */
  function clipNearPolygon(points, near) {
    var out = [];
    var n = points.length;
    for (var i = 0; i < n; i++) {
      var a = points[i];
      var b = points[(i + 1) % n];
      var aIn = a[2] >= near;
      var bIn = b[2] >= near;
      if (aIn) out.push(a);
      if (aIn !== bIn) {
        var t = (near - a[2]) / (b[2] - a[2]);
        out.push([
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          near
        ]);
      }
    }
    return out;
  }

  /** The workroom desk project: tag card on the wall, shelf with boxes. */
  function makeScene() {
    return {
      tag: { sideM: TAG_SIDE_M, centre: [0, 0, 0] },
      grid: { y: -0.085, xMin: -0.25, xMax: 0.25, zMin: 0.0, zMax: 0.30, step: 0.05 },
      boxes: [
        { id: "shelf", name: "Shelf", centre: [0, -0.055, 0.06], size: [0.22, 0.008, 0.09], colour: [96, 116, 138] },
        { id: "robot", name: "Robot box", centre: [-0.075, -0.030, 0.05], size: [0.040, 0.042, 0.040], colour: [57, 255, 156] },
        { id: "crate", name: "Crate", centre: [0.078, -0.035, 0.055], size: [0.032, 0.032, 0.038], colour: [255, 209, 102] },
        { id: "tower", name: "Small tower", centre: [-0.030, -0.033, 0.085], size: [0.028, 0.036, 0.028], colour: [255, 107, 107] }
      ]
    };
  }

  function boxFaces(box) {
    var c = box.centre, s = box.size;
    var x0 = c[0] - s[0] / 2, x1 = c[0] + s[0] / 2;
    var y0 = c[1] - s[1] / 2, y1 = c[1] + s[1] / 2;
    var z0 = c[2] - s[2] / 2, z1 = c[2] + s[2] / 2;
    return [
      { n: [1, 0, 0], v: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]] },
      { n: [-1, 0, 0], v: [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]] },
      { n: [0, 1, 0], v: [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]] },
      { n: [0, -1, 0], v: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]] },
      { n: [0, 0, 1], v: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]] },
      { n: [0, 0, -1], v: [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]] }
    ];
  }

  var LIGHT = (function () {
    var l = [0.35, 0.85, 0.55];
    var len = Math.sqrt(l[0] * l[0] + l[1] * l[1] + l[2] * l[2]);
    return [l[0] / len, l[1] / len, l[2] / len];
  })();

  function shadeColour(rgb, normal) {
    var lambert = normal[0] * LIGHT[0] + normal[1] * LIGHT[1] + normal[2] * LIGHT[2];
    if (lambert < 0) lambert = 0;
    var k = 0.40 + 0.60 * lambert;
    return "rgb(" + Math.round(rgb[0] * k) + "," + Math.round(rgb[1] * k) + "," + Math.round(rgb[2] * k) + ")";
  }

  /**
   * Draw the scene on a 2D canvas context from one pose camera.
   * viewport = { width, height, fovDeg? } in CSS pixels.
   * Returns { faces, lines } = the number of polygons and grid lines drawn.
   * With camera null only the empty backdrop is drawn.
   */
  function renderScene(ctx, camera, viewport, scene) {
    scene = scene || makeScene();
    var w = viewport && viewport.width > 0 ? viewport.width : 1;
    var h = viewport && viewport.height > 0 ? viewport.height : 1;
    var fov = viewport && viewport.fovDeg > 0 ? viewport.fovDeg : DEFAULT_FOV_DEG;
    var cx = w / 2;
    var cy = h / 2;
    var focal = focalFromFov(fov, w, h);

    ctx.save();
    // Backdrop: dark room wall gradient (plain fill when the context has none).
    var grad = typeof ctx.createLinearGradient === "function" ? ctx.createLinearGradient(0, 0, 0, h) : null;
    if (grad && typeof grad.addColorStop === "function") {
      grad.addColorStop(0, "#071018");
      grad.addColorStop(1, "#03070a");
      ctx.fillStyle = grad;
    } else {
      ctx.fillStyle = "#05090c";
    }
    ctx.fillRect(0, 0, w, h);

    if (!camera) {
      ctx.restore();
      return { faces: 0, lines: 0 };
    }

    var lines = 0;
    var faces = 0;

    function screenOf(point) {
      var c = toCamera(point, camera);
      return { x: cx + focal * c[0] / c[2], y: cy + focal * c[1] / c[2], z: c[2] };
    }

    // Floor grid.
    var g = scene.grid;
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(126, 255, 214, 0.22)";
    ctx.beginPath();
    function addLine(a, b) {
      var ca = toCamera(a, camera);
      var cb = toCamera(b, camera);
      var na = ca[2] >= NEAR_M;
      var nb = cb[2] >= NEAR_M;
      if (!na && !nb) return;
      if (na !== nb) {
        var t = (NEAR_M - ca[2]) / (cb[2] - ca[2]);
        var mid = [ca[0] + (cb[0] - ca[0]) * t, ca[1] + (cb[1] - ca[1]) * t, NEAR_M];
        if (na) cb = mid; else ca = mid;
      }
      ctx.moveTo(cx + focal * ca[0] / ca[2], cy + focal * ca[1] / ca[2]);
      ctx.lineTo(cx + focal * cb[0] / cb[2], cy + focal * cb[1] / cb[2]);
      lines++;
    }
    var gi;
    for (gi = 0; gi <= 20; gi++) {
      var gx = g.xMin + (g.xMax - g.xMin) * (gi / 20);
      addLine([gx, g.y, g.zMin], [gx, g.y, g.zMax]);
    }
    for (gi = 0; gi <= 6; gi++) {
      var gz = g.zMin + (g.zMax - g.zMin) * (gi / 6);
      addLine([g.xMin, g.y, gz], [g.xMax, g.y, gz]);
    }
    ctx.stroke();

    // Tag card on the wall at z = 0.
    var hs = scene.tag.sideM / 2;
    var tagWorld = [[-hs, -hs, 0], [hs, -hs, 0], [hs, hs, 0], [-hs, hs, 0]];
    var tagPoly = clipNearPolygon(tagWorld.map(function (p) { return toCamera(p, camera); }), NEAR_M);
    if (tagPoly.length >= 3) {
      ctx.beginPath();
      for (var ti = 0; ti < tagPoly.length; ti++) {
        var tp = tagPoly[ti];
        var tx = cx + focal * tp[0] / tp[2];
        var ty = cy + focal * tp[1] / tp[2];
        if (ti === 0) ctx.moveTo(tx, ty); else ctx.lineTo(tx, ty);
      }
      ctx.closePath();
      ctx.fillStyle = "rgba(28, 70, 196, 0.55)";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#7ea8ff";
      ctx.stroke();
      // White inner card outline and centre dot.
      var hs2 = hs * 0.62;
      var inner = [[-hs2, -hs2, 0], [hs2, -hs2, 0], [hs2, hs2, 0], [-hs2, hs2, 0]].map(function (p) {
        return screenOf(p);
      });
      ctx.beginPath();
      ctx.moveTo(inner[0].x, inner[0].y);
      for (var ii = 1; ii < 4; ii++) ctx.lineTo(inner[ii].x, inner[ii].y);
      ctx.closePath();
      ctx.strokeStyle = "rgba(242, 242, 238, 0.85)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      var dot = screenOf([0, 0, 0]);
      ctx.beginPath();
      ctx.arc(dot.x, dot.y, Math.max(2, focal * 0.004 / Math.max(dot.z, NEAR_M)), 0, Math.PI * 2);
      ctx.fillStyle = "#f2f2ee";
      ctx.fill();
    }

    // Box faces: cull back faces, clip at the near plane, far to near.
    var list = [];
    for (var bi = 0; bi < scene.boxes.length; bi++) {
      var box = scene.boxes[bi];
      var fs = boxFaces(box);
      for (var fi = 0; fi < fs.length; fi++) {
        var face = fs[fi];
        var nx = face.n[0], ny = face.n[1], nz = face.n[2];
        var fc = [
          (face.v[0][0] + face.v[1][0] + face.v[2][0] + face.v[3][0]) / 4,
          (face.v[0][1] + face.v[1][1] + face.v[2][1] + face.v[3][1]) / 4,
          (face.v[0][2] + face.v[1][2] + face.v[2][2] + face.v[3][2]) / 4
        ];
        var vx = fc[0] - camera.position[0];
        var vy = fc[1] - camera.position[1];
        var vz = fc[2] - camera.position[2];
        if (nx * vx + ny * vy + nz * vz >= 0) continue; // back face
        var camPts = face.v.map(function (p) { return toCamera(p, camera); });
        var maxZ = -Infinity;
        var allBehind = true;
        for (var ci = 0; ci < camPts.length; ci++) {
          if (camPts[ci][2] > maxZ) maxZ = camPts[ci][2];
          if (camPts[ci][2] >= NEAR_M) allBehind = false;
        }
        if (allBehind) continue;
        var clipped = clipNearPolygon(camPts, NEAR_M);
        if (clipped.length < 3) continue;
        var sumZ = 0;
        for (var si = 0; si < clipped.length; si++) sumZ += clipped[si][2];
        list.push({
          depth: sumZ / clipped.length,
          camPts: clipped,
          colour: shadeColour(box.colour, face.n)
        });
      }
    }
    list.sort(function (a, b) { return b.depth - a.depth; });
    for (var li = 0; li < list.length; li++) {
      var item = list[li];
      ctx.beginPath();
      for (var pi = 0; pi < item.camPts.length; pi++) {
        var cp = item.camPts[pi];
        var sx = cx + focal * cp[0] / cp[2];
        var sy = cy + focal * cp[1] / cp[2];
        if (pi === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      ctx.fillStyle = item.colour;
      ctx.fill();
      ctx.strokeStyle = "rgba(0, 0, 0, 0.35)";
      ctx.lineWidth = 1;
      ctx.stroke();
      faces++;
    }

    ctx.restore();
    return { faces: faces, lines: lines };
  }

  function signed(v, digits) {
    var text = Number(v).toFixed(digits);
    return v >= 0 ? "+" + text : text;
  }

  function rounded(v) {
    var n = Math.round(v);
    return n === 0 ? 0 : n;
  }

  /**
   * Readout strings for one message, with units. Returns null when the
   * message has no locked pose numbers.
   */
  function formatPose(msg) {
    if (!msg || !msg.pose || !msg.lock || msg.lock.locked !== true || msg.lock.steady !== true) return null;
    var p = msg.pose;
    if (!p.position_m || !p.orientation_deg || !finite(p.distance_m)) return null;
    return {
      distance: Number(p.distance_m).toFixed(2) + " m",
      position: signed(p.position_m.x, 3) + " " + signed(p.position_m.y, 3) + " " + signed(p.position_m.z, 3),
      angles: rounded(p.orientation_deg.yaw) + "° " + rounded(p.orientation_deg.pitch) + "° " + rounded(p.orientation_deg.roll) + "°",
      confidence: Math.round((finite(msg.confidence) ? msg.confidence : 0) * 100) + "%"
    };
  }

  return {
    TAG_SIDE_M: TAG_SIDE_M,
    DEFAULT_FOV_DEG: DEFAULT_FOV_DEG,
    focalFromFov: focalFromFov,
    tagToWorld: tagToWorld,
    cameraFromPose: cameraFromPose,
    cameraFromMessage: cameraFromMessage,
    project: project,
    makeScene: makeScene,
    renderScene: renderScene,
    formatPose: formatPose
  };
});
