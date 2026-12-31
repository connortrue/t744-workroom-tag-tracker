/*
 * T-744 step 1: plain-JavaScript port of the T-406 square-tag rules from
 * connortrue/revvl, branch t406-two-phone, xr/scripts/tag_finder.gd.
 *
 * No library, no network. Input is RGBA pixels from a canvas.
 * Works in the browser (globalThis.TagFinder) and in Node (module.exports).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.TagFinder = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // Constants copied from xr/scripts/tag_finder.gd (T-406).
  var SQUARE_TAG_CODE_CELLS = [[0.5, 0.24], [0.76, 0.5], [0.5, 0.76], [0.24, 0.5]];
  var SQUARE_TAG_ID_PREFIX = "square_tag:blue-border:4-corner-boxes:centre-dot:white-inside:code:";
  var SQUARE_TAG_MAX_ASPECT = 1.30;
  var SQUARE_TAG_MIN_SIDE_PX = 20.0;
  var SQUARE_TAG_MAX_AREA_RATIO = 0.35;
  var SQUARE_TAG_BORDER_FRACTION = 0.16;
  var SQUARE_TAG_RING_MIN = 0.35;
  var SQUARE_TAG_SIDE_MIN = 0.35;
  var SQUARE_TAG_INNER_LIGHT_MIN = 0.50;
  var SQUARE_TAG_CORNER_START = 0.12;
  var SQUARE_TAG_CORNER_END = 0.38;
  var SQUARE_TAG_CORNER_MIN = 0.04;
  var SQUARE_TAG_CENTRE_RADIUS = 0.10;
  var SQUARE_TAG_CENTRE_MIN = 0.10;
  var LIGHT_MIN = 150;
  var BLUE_MIN_OVER_RED = 30;
  var BLUE_MIN_OVER_GREEN = 10;
  var TAG_MIN_COMPONENT_PIXELS = 10;
  var TAG_MERGE_GAP = 2;
  var TAG_WHOLE_FRAME_RATIO = 0.8;
  var HULL_QUAD_TOLERANCE_PX = 4.0;
  var HULL_QUAD_TOLERANCE_RATIO = 0.07;

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function cross(a, b, c) {
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  }

  function dist(a, b) {
    var dx = a[0] - b[0];
    var dy = a[1] - b[1];
    return Math.sqrt(dx * dx + dy * dy);
  }

  /** Same planes as _prepare_planes: blue mask for colour frames, luma for white. */
  function preparePlanes(rgba, w, h) {
    if (!rgba || w < 16 || h < 16 || rgba.length < w * h * 4) return null;
    var n = w * h;
    var luma = new Uint8Array(n);
    var blue = new Uint8Array(n);
    for (var i = 0; i < n; i++) {
      var base = i * 4;
      var r = rgba[base];
      var g = rgba[base + 1];
      var b = rgba[base + 2];
      luma[i] = Math.floor((r + g + b) / 3);
      blue[i] = (b - r >= BLUE_MIN_OVER_RED && b - g >= BLUE_MIN_OVER_GREEN) ? 1 : 0;
    }
    return { w: w, h: h, luma: luma, blue: blue };
  }

  /** Solve the 8x8 homography from world (unit square) to image corners. */
  function solveHomography(world, imagePoints) {
    if (world.length < 4 || imagePoints.length < 4) return null;
    var rows = [];
    for (var i = 0; i < 4; i++) {
      var wx = world[i][0];
      var wz = world[i][1];
      var u = imagePoints[i][0];
      var v = imagePoints[i][1];
      rows.push([wx, wz, 1, 0, 0, 0, -wx * u, -wz * u, u]);
      rows.push([0, 0, 0, wx, wz, 1, -wx * v, -wz * v, v]);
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
    var out = new Float64Array(9);
    for (var j = 0; j < 8; j++) out[j] = rows[j][8];
    out[8] = 1.0;
    return out;
  }

  /** Project unit-square point (u,v) to image pixel coordinates. */
  function project(h, u, v) {
    var denom = h[6] * u + h[7] * v + h[8];
    if (Math.abs(denom) < 1e-12) return [0, 0];
    return [
      (h[0] * u + h[1] * v + h[2]) / denom,
      (h[3] * u + h[4] * v + h[5]) / denom
    ];
  }

  function sampleUnit(h, u, v, data, w, hgt) {
    var denom = h[6] * u + h[7] * v + h[8];
    if (Math.abs(denom) < 1e-12) return 0;
    var px = clamp(Math.round((h[0] * u + h[1] * v + h[2]) / denom), 0, w - 1);
    var py = clamp(Math.round((h[3] * u + h[4] * v + h[5]) / denom), 0, hgt - 1);
    return data[py * w + px];
  }

  /** True when any ink pixel sits inside the square radius around the sample. */
  function sampleMaskNear(h, u, v, mask, w, hgt, radius) {
    var denom = h[6] * u + h[7] * v + h[8];
    if (Math.abs(denom) < 1e-12) return false;
    var cx = clamp(Math.round((h[0] * u + h[1] * v + h[2]) / denom), 0, w - 1);
    var cy = clamp(Math.round((h[3] * u + h[4] * v + h[5]) / denom), 0, hgt - 1);
    var x0 = Math.max(0, cx - radius);
    var x1 = Math.min(w - 1, cx + radius);
    var y0 = Math.max(0, cy - radius);
    var y1 = Math.min(hgt - 1, cy + radius);
    for (var py = y0; py <= y1; py++) {
      var row = py * w;
      for (var px = x0; px <= x1; px++) {
        if (mask[row + px] !== 0) return true;
      }
    }
    return false;
  }

  function inCornerZone(u, v) {
    var a = SQUARE_TAG_CORNER_START;
    var b = SQUARE_TAG_CORNER_END;
    var inU = (u >= a && u <= b) || (u >= 1 - b && u <= 1 - a);
    var inV = (v >= a && v <= b) || (v >= 1 - b && v <= 1 - a);
    return inU && inV;
  }

  function inCentreZone(u, v) {
    var r = SQUARE_TAG_CENTRE_RADIUS;
    return Math.abs(u - 0.5) <= r && Math.abs(v - 0.5) <= r;
  }

  /** Read the 4-bit code at the mid-edge cells, MSB first. 0 means blank. */
  function readSquareTagCode(unitH, ink, w, h, nearRadius) {
    var value = 0;
    for (var i = 0; i < SQUARE_TAG_CODE_CELLS.length; i++) {
      var cell = SQUARE_TAG_CODE_CELLS[i];
      var bit = sampleMaskNear(unitH, cell[0], cell[1], ink, w, h, nearRadius) ? 1 : 0;
      value = (value << 1) | bit;
    }
    if (value === 0) return "";
    return value.toString(16).toUpperCase();
  }

  function tagIdentity(code) {
    var cleaned = String(code || "").trim().toUpperCase();
    if (cleaned === "" || cleaned === "0" || cleaned === "0000") return "";
    return SQUARE_TAG_ID_PREFIX + cleaned;
  }

  /** Full square-tag evaluation, in the same order as _evaluate_square. */
  function evaluateSquare(cand, planes) {
    var aspect = cand.aspect;
    if (aspect > SQUARE_TAG_MAX_ASPECT) return { ok: false, reason: "wide rectangle is not a tag" };
    if (aspect < 1 / SQUARE_TAG_MAX_ASPECT) return { ok: false, reason: "not a square tag: shape is not square" };
    if (cand.heightPx < SQUARE_TAG_MIN_SIDE_PX) return { ok: false, reason: "too small for square tag" };
    var w = planes.w;
    var h = planes.h;
    if (cand.area / Math.max(1, w * h) > SQUARE_TAG_MAX_AREA_RATIO) return { ok: false, reason: "too big for square tag" };
    if (cand.touchesEdge) return { ok: false, reason: "outside the frame" };

    var unitWorld = [[0, 0], [1, 0], [1, 1], [0, 1]];
    var unitH = solveHomography(unitWorld, cand.corners);
    if (!unitH) return { ok: false, reason: "not a tag shape" };

    var ink = planes.blue;
    var luma = planes.luma;
    var nearRadius = clamp(Math.round(cand.heightPx * 0.05), 2, 4);

    // 1. Blue border ring.
    var grid = 24;
    var edge = SQUARE_TAG_BORDER_FRACTION;
    var ringTotal = 0;
    var ringInk = 0;
    for (var j = 0; j < grid; j++) {
      var v = (j + 0.5) / grid;
      for (var i = 0; i < grid; i++) {
        var u = (i + 0.5) / grid;
        if (u <= edge || u >= 1 - edge || v <= edge || v >= 1 - edge) {
          ringTotal++;
          if (sampleMaskNear(unitH, u, v, ink, w, h, nearRadius)) ringInk++;
        }
      }
    }
    if (ringTotal <= 0 || ringInk / ringTotal < SQUARE_TAG_RING_MIN) {
      return { ok: false, reason: "not a square tag: no blue border" };
    }

    // 2. All four border sides.
    for (var side = 0; side < 4; side++) {
      var sideTotal = 12;
      var sideInk = 0;
      for (var k = 0; k < sideTotal; k++) {
        var t = lerp(0.08, 0.92, (k + 0.5) / sideTotal);
        var su = t;
        var sv = t;
        if (side === 0) sv = edge * 0.25;
        else if (side === 1) sv = 1 - edge * 0.25;
        else if (side === 2) su = edge * 0.25;
        else su = 1 - edge * 0.25;
        if (sampleMaskNear(unitH, su, sv, ink, w, h, nearRadius)) sideInk++;
      }
      if (sideInk / sideTotal < SQUARE_TAG_SIDE_MIN) {
        return { ok: false, reason: "not a square tag: no blue border" };
      }
    }

    // 3. White inside, skipping the corner boxes and the centre dot.
    var innerTotal = 0;
    var innerLight = 0;
    var innerGrid = 12;
    for (var j2 = 0; j2 < innerGrid; j2++) {
      var v2 = lerp(0.18, 0.82, (j2 + 0.5) / innerGrid);
      for (var i2 = 0; i2 < innerGrid; i2++) {
        var u2 = lerp(0.18, 0.82, (i2 + 0.5) / innerGrid);
        if (inCornerZone(u2, v2) || inCentreZone(u2, v2)) continue;
        innerTotal++;
        if (sampleUnit(unitH, u2, v2, luma, w, h) >= LIGHT_MIN) innerLight++;
      }
    }
    if (innerTotal <= 0 || innerLight / innerTotal < SQUARE_TAG_INNER_LIGHT_MIN) {
      return { ok: false, reason: "not a square tag: inside is not white" };
    }

    // 4. Four corner boxes.
    for (var corner = 0; corner < 4; corner++) {
      var u0 = SQUARE_TAG_CORNER_START;
      var u1 = SQUARE_TAG_CORNER_END;
      if (corner === 1 || corner === 2) {
        u0 = 1 - SQUARE_TAG_CORNER_END;
        u1 = 1 - SQUARE_TAG_CORNER_START;
      }
      var v0 = SQUARE_TAG_CORNER_START;
      var v1 = SQUARE_TAG_CORNER_END;
      if (corner === 2 || corner === 3) {
        v0 = 1 - SQUARE_TAG_CORNER_END;
        v1 = 1 - SQUARE_TAG_CORNER_START;
      }
      var cTotal = 0;
      var cInk = 0;
      for (var cj = 0; cj < 8; cj++) {
        var vv = lerp(v0, v1, (cj + 0.5) / 8);
        for (var ci = 0; ci < 8; ci++) {
          var uu = lerp(u0, u1, (ci + 0.5) / 8);
          cTotal++;
          if (sampleMaskNear(unitH, uu, vv, ink, w, h, nearRadius)) cInk++;
        }
      }
      if (cTotal <= 0 || cInk / cTotal < SQUARE_TAG_CORNER_MIN) {
        return { ok: false, reason: "not a square tag: missing corner boxes" };
      }
    }

    // 5. Centre dot.
    var dotTotal = 0;
    var dotInk = 0;
    var r = SQUARE_TAG_CENTRE_RADIUS;
    for (var dj = 0; dj < 9; dj++) {
      var dv = lerp(0.5 - r, 0.5 + r, (dj + 0.5) / 9);
      for (var di = 0; di < 9; di++) {
        var du = lerp(0.5 - r, 0.5 + r, (di + 0.5) / 9);
        dotTotal++;
        if (sampleMaskNear(unitH, du, dv, ink, w, h, nearRadius)) dotInk++;
      }
    }
    if (dotTotal <= 0 || dotInk / dotTotal < SQUARE_TAG_CENTRE_MIN) {
      return { ok: false, reason: "not a square tag: missing centre dot" };
    }

    // 6. Printed 4-bit code. Blank is rejected.
    var code = readSquareTagCode(unitH, ink, w, h, nearRadius);
    if (code === "") return { ok: false, reason: "not a square tag: missing identity code" };
    return { ok: true, reason: "", code: code };
  }

  function polygonArea(corners) {
    var total = 0;
    for (var i = 0; i < corners.length; i++) {
      var a = corners[i];
      var b = corners[(i + 1) % corners.length];
      total += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(total) * 0.5;
  }

  function quadIsConvex(corners) {
    var sign = 0;
    for (var i = 0; i < corners.length; i++) {
      var a = corners[i];
      var b = corners[(i + 1) % corners.length];
      var c = corners[(i + 2) % corners.length];
      var turn = cross(a, b, c);
      if (Math.abs(turn) < 1e-6) return false;
      if (sign === 0) sign = turn > 0 ? 1 : -1;
      else if (turn * sign < 0) return false;
    }
    for (var j = 0; j < corners.length; j++) {
      if (dist(corners[j], corners[(j + 1) % corners.length]) < 3.0) return false;
    }
    return true;
  }

  function candidateFromQuad(quad, pixelCount, touchesEdge) {
    if (!quad || quad.length !== 4) return null;
    if (!quadIsConvex(quad)) return null;
    var area = polygonArea(quad);
    var minSide = Infinity;
    var maxSide = 0;
    var cx = 0;
    var cy = 0;
    for (var i = 0; i < 4; i++) {
      var a = quad[i];
      var b = quad[(i + 1) % 4];
      cx += a[0];
      cy += a[1];
      var side = dist(a, b);
      if (side < minSide) minSide = side;
      if (side > maxSide) maxSide = side;
    }
    var widthPx = maxSide + 1;
    var heightPx = minSide + 1;
    return {
      corners: quad,
      centre: [cx / 4, cy / 4],
      area: area,
      widthPx: widthPx,
      heightPx: heightPx,
      aspect: widthPx / Math.max(heightPx, 0.001),
      pixelCount: pixelCount,
      touchesEdge: touchesEdge
    };
  }

  /** Andrew monotone chain, CCW, without the repeated closing point. */
  function convexHull(points) {
    if (points.length < 3) return [];
    var sorted = points.slice().sort(function (a, b) {
      return a[0] === b[0] ? a[1] - b[1] : a[0] - b[0];
    });
    var unique = [];
    for (var i = 0; i < sorted.length; i++) {
      if (i === 0 || sorted[i][0] !== sorted[i - 1][0] || sorted[i][1] !== sorted[i - 1][1]) {
        unique.push(sorted[i]);
      }
    }
    if (unique.length < 3) return [];
    var lower = [];
    for (var l = 0; l < unique.length; l++) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], unique[l]) <= 0) lower.pop();
      lower.push(unique[l]);
    }
    var upper = [];
    for (var u = unique.length - 1; u >= 0; u--) {
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], unique[u]) <= 0) upper.pop();
      upper.push(unique[u]);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  function reduceToQuad(hull) {
    var points = hull.slice();
    while (points.length > 4) {
      var bestIndex = 0;
      var bestArea = Infinity;
      for (var i = 0; i < points.length; i++) {
        var prev = points[(i - 1 + points.length) % points.length];
        var cur = points[i];
        var next = points[(i + 1) % points.length];
        var area = Math.abs(cross(prev, cur, next));
        if (area < bestArea) {
          bestArea = area;
          bestIndex = i;
        }
      }
      points.splice(bestIndex, 1);
    }
    return points;
  }

  /** Angle sort, then start at the top-left corner (smallest x+y). */
  function orderQuad(points) {
    if (points.length !== 4) return [];
    var cx = 0;
    var cy = 0;
    for (var i = 0; i < points.length; i++) {
      cx += points[i][0];
      cy += points[i][1];
    }
    cx /= 4;
    cy /= 4;
    var keyed = points.map(function (p) {
      return { p: p, angle: Math.atan2(p[1] - cy, p[0] - cx) };
    });
    keyed.sort(function (a, b) { return a.angle - b.angle; });
    var ordered = keyed.map(function (k) { return k.p; });
    var first = 0;
    var bestSum = Infinity;
    for (var j = 0; j < ordered.length; j++) {
      var sum = ordered[j][0] + ordered[j][1];
      if (sum < bestSum) {
        bestSum = sum;
        first = j;
      }
    }
    var out = [];
    for (var k = 0; k < ordered.length; k++) out.push(ordered[(first + k) % ordered.length]);
    return out;
  }

  function pointSegmentDistance(point, a, b) {
    var abx = b[0] - a[0];
    var aby = b[1] - a[1];
    var lenSq = abx * abx + aby * aby;
    var t = clamp(((point[0] - a[0]) * abx + (point[1] - a[1]) * aby) / Math.max(lenSq, 1e-9), 0, 1);
    return dist(point, [a[0] + abx * t, a[1] + aby * t]);
  }

  function hullFitsQuad(hull, quad) {
    if (hull.length <= 4) return true;
    var maxSide = 0;
    for (var i = 0; i < 4; i++) {
      var a = quad[i];
      var b = quad[(i + 1) % 4];
      maxSide = Math.max(maxSide, dist(a, b));
    }
    var tolerance = Math.max(HULL_QUAD_TOLERANCE_PX, maxSide * HULL_QUAD_TOLERANCE_RATIO);
    for (var p = 0; p < hull.length; p++) {
      var point = hull[p];
      var near = false;
      for (var s = 0; s < 4; s++) {
        if (pointSegmentDistance(point, quad[s], quad[(s + 1) % 4]) <= tolerance) {
          near = true;
          break;
        }
      }
      if (!near) return false;
    }
    return true;
  }

  /** 4-connected blue components, gap-2 bbox merge, hull, quad, candidate. */
  function candidatesFromMask(mask, w, h) {
    if (!mask || mask.length < w * h) return [];
    var n = w * h;
    var state = new Uint8Array(n);
    for (var i = 0; i < n; i++) state[i] = mask[i] !== 0 ? 1 : 0;
    var components = [];
    for (var start = 0; start < n; start++) {
      if (state[start] !== 1) continue;
      state[start] = 2;
      var stack = [start];
      var pixels = [];
      var minX = w;
      var minY = h;
      var maxX = 0;
      var maxY = 0;
      var touchesEdge = false;
      while (stack.length > 0) {
        var index = stack.pop();
        var py = Math.floor(index / w);
        var px = index - py * w;
        pixels.push(index);
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
        if (px <= 0 || py <= 0 || px >= w - 1 || py >= h - 1) touchesEdge = true;
        if (px > 0) {
          var left = index - 1;
          if (state[left] === 1) { state[left] = 2; stack.push(left); }
        }
        if (px + 1 < w) {
          var right = index + 1;
          if (state[right] === 1) { state[right] = 2; stack.push(right); }
        }
        if (py > 0) {
          var up = index - w;
          if (state[up] === 1) { state[up] = 2; stack.push(up); }
        }
        if (py + 1 < h) {
          var down = index + w;
          if (state[down] === 1) { state[down] = 2; stack.push(down); }
        }
      }
      if (pixels.length < 2) continue;
      components.push({
        pixels: pixels, minX: minX, minY: minY, maxX: maxX, maxY: maxY,
        touchesEdge: touchesEdge
      });
    }

    var merged = mergeComponents(components, TAG_MERGE_GAP);
    var wholeW = w * TAG_WHOLE_FRAME_RATIO;
    var wholeH = h * TAG_WHOLE_FRAME_RATIO;
    var candidates = [];
    for (var ci = 0; ci < merged.length; ci++) {
      var cluster = merged[ci];
      if (cluster.pixels.length < TAG_MIN_COMPONENT_PIXELS) continue;
      var bboxW = cluster.maxX - cluster.minX + 1;
      var bboxH = cluster.maxY - cluster.minY + 1;
      if (bboxW >= wholeW || bboxH >= wholeH) continue;
      var pts = [];
      for (var pi = 0; pi < cluster.pixels.length; pi++) {
        var idx = cluster.pixels[pi];
        var cyp = Math.floor(idx / w);
        pts.push([idx - cyp * w, cyp]);
      }
      var hull = convexHull(pts);
      if (hull.length < 4) continue;
      var quad = orderQuad(reduceToQuad(hull));
      if (quad.length !== 4) continue;
      if (!quadIsConvex(quad)) continue;
      if (!hullFitsQuad(hull, quad)) continue;
      var cand = candidateFromQuad(quad, cluster.pixels.length, cluster.touchesEdge);
      if (cand) candidates.push(cand);
    }
    return candidates;
  }

  function mergeComponents(components, gap) {
    var count = components.length;
    if (count === 0) return [];
    var parent = new Int32Array(count);
    for (var i = 0; i < count; i++) parent[i] = i;
    for (var a = 0; a < count; a++) {
      for (var b = a + 1; b < count; b++) {
        var ca = components[a];
        var cb = components[b];
        var aInB = ca.minX >= cb.minX - gap && ca.maxX <= cb.maxX + gap &&
                   ca.minY >= cb.minY - gap && ca.maxY <= cb.maxY + gap;
        var bInA = cb.minX >= ca.minX - gap && cb.maxX <= ca.maxX + gap &&
                   cb.minY >= ca.minY - gap && cb.maxY <= ca.maxY + gap;
        if (aInB || bInA) continue;
        if (ca.minX - gap <= cb.maxX && cb.minX - gap <= ca.maxX &&
            ca.minY - gap <= cb.maxY && cb.minY - gap <= ca.maxY) {
          var rootA = a;
          while (parent[rootA] !== rootA) rootA = parent[rootA];
          var rootB = b;
          while (parent[rootB] !== rootB) rootB = parent[rootB];
          if (rootA !== rootB) parent[rootB] = rootA;
        }
      }
    }
    var byRoot = new Map();
    var order = [];
    for (var k = 0; k < count; k++) {
      var root = k;
      while (parent[root] !== root) root = parent[root];
      var c = components[k];
      if (!byRoot.has(root)) {
        byRoot.set(root, {
          pixels: [], minX: c.minX, minY: c.minY, maxX: c.maxX, maxY: c.maxY,
          touchesEdge: c.touchesEdge
        });
        order.push(root);
      }
      var cluster = byRoot.get(root);
      for (var p = 0; p < c.pixels.length; p++) cluster.pixels.push(c.pixels[p]);
      if (c.minX < cluster.minX) cluster.minX = c.minX;
      if (c.minY < cluster.minY) cluster.minY = c.minY;
      if (c.maxX > cluster.maxX) cluster.maxX = c.maxX;
      if (c.maxY > cluster.maxY) cluster.maxY = c.maxY;
      if (c.touchesEdge) cluster.touchesEdge = true;
    }
    return order.map(function (r) { return byRoot.get(r); });
  }

  /**
   * Detect square tags in one RGBA frame.
   * Returns { tags: [...accepted, largest first], rejected: [...], candidatesTried }.
   * Each tag has kind, code (hex), binary, tagId, corners, centre, area, widthPx,
   * heightPx, aspect, pixelCount, touchesEdge.
   */
  function detectTags(rgba, w, h) {
    var planes = preparePlanes(rgba, w, h);
    if (!planes) return { tags: [], rejected: [], candidatesTried: 0 };
    var accepted = [];
    var rejected = [];
    var candidates = candidatesFromMask(planes.blue, w, h);
    for (var i = 0; i < candidates.length; i++) {
      var cand = candidates[i];
      var res = evaluateSquare(cand, planes);
      if (res.ok) {
        var value = parseInt(res.code, 16);
        var binary = ("000" + value.toString(2)).slice(-4);
        accepted.push({
          kind: "square_tag",
          role: "main",
          name: "Square inner card tag",
          code: res.code,
          binary: binary,
          tagId: tagIdentity(res.code),
          corners: cand.corners,
          centre: cand.centre,
          area: cand.area,
          widthPx: cand.widthPx,
          heightPx: cand.heightPx,
          aspect: cand.aspect,
          pixelCount: cand.pixelCount,
          touchesEdge: cand.touchesEdge,
          reason: "accepted"
        });
      } else {
        rejected.push({
          accepted: false,
          reason: res.reason,
          centre: cand.centre,
          widthPx: cand.widthPx,
          area: cand.area
        });
      }
    }
    accepted.sort(function (a, b) { return b.area - a.area; });
    return {
      tags: accepted,
      rejected: rejected,
      candidatesTried: accepted.length + rejected.length
    };
  }

  return {
    detectTags: detectTags,
    tagIdentity: tagIdentity,
    constants: {
      SQUARE_TAG_CODE_CELLS: SQUARE_TAG_CODE_CELLS,
      SQUARE_TAG_ID_PREFIX: SQUARE_TAG_ID_PREFIX,
      SQUARE_TAG_MIN_SIDE_PX: SQUARE_TAG_MIN_SIDE_PX,
      SQUARE_TAG_MAX_AREA_RATIO: SQUARE_TAG_MAX_AREA_RATIO,
      LIGHT_MIN: LIGHT_MIN,
      BLUE_MIN_OVER_RED: BLUE_MIN_OVER_RED,
      BLUE_MIN_OVER_GREEN: BLUE_MIN_OVER_GREEN
    }
  };
});
