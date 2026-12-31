/*
 * T-744 step 2 unit tests: pose from the square tag, lock gate, stream format
 * and receiver stub. Plain Node (>=18 for built-in fetch), no packages.
 * Run: node tests/run-step2-tests.cjs
 */
"use strict";

const fs = require("fs");
const path = require("path");
// Locally the engine sits in public/engine; on the gh-pages branch it sits in engine/.
function engineFile(name) {
  const root = path.join(__dirname, "..");
  const local = path.join(root, "public", "engine", name);
  return fs.existsSync(local) ? local : path.join(root, "engine", name);
}

let TagFinder, LockTracker, TagPose, PoseStream, HttpSender, receiverModule;
const loadErrors = [];
function need(name, fn) {
  try {
    return fn();
  } catch (err) {
    loadErrors.push(name + ": " + (err && err.message ? err.message : String(err)));
    return null;
  }
}
TagFinder = need("tag-finder.js", () => require(engineFile("tag-finder.js")));
LockTracker = need("lock.js", () => require(engineFile("lock.js")));
TagPose = need("pose.js", () => require(engineFile("pose.js")));
PoseStream = need("stream.js", () => require(engineFile("stream.js")));
receiverModule = need("receiver-stub.cjs", () => require(path.join(__dirname, "..", "receiver", "receiver-stub.cjs")));

if (loadErrors.length > 0) {
  for (const line of loadErrors) console.log("FAIL  load module :: " + line);
  console.log("\n0 passed, " + loadErrors.length + " failed (modules missing)");
  process.exit(1);
}

const Lock = LockTracker.LockTracker;
const HttpPoseSender = PoseStream.HttpSender;

let passed = 0;
let failed = 0;
function check(cond, name, detail) {
  if (cond) {
    passed++;
    console.log("PASS  " + name);
  } else {
    failed++;
    console.log("FAIL  " + name + (detail !== undefined && detail !== "" ? " :: " + detail : ""));
  }
}
function fmt(v) {
  if (typeof v === "number") return v.toFixed(5);
  return JSON.stringify(v);
}
function near(a, b, tol) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

// ---------- draw helpers (same tag layout as step 1 tests) ----------
function makeFrame(w, h, rgb) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return data;
}
function setPixel(data, w, x, y, rgb) {
  const i = (y * w + x) * 4;
  data[i] = rgb[0];
  data[i + 1] = rgb[1];
  data[i + 2] = rgb[2];
  data[i + 3] = 255;
}
const BLUE = [28, 70, 196];
const WHITE = [242, 242, 238];
const WOOD = [104, 72, 44];
function drawTag(data, w, h, opts) {
  const cx = opts.cx;
  const cy = opts.cy;
  const side = opts.side;
  const angle = opts.angle || 0;
  const bits = opts.bits;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const border = 0.10;
  const boxStart = 0.14;
  const boxEnd = 0.25;
  const dotR = 0.075;
  const codeSide = 0.10;
  const cells = [[0.5, 0.24], [0.76, 0.5], [0.5, 0.76], [0.24, 0.5]];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const u = (dx * cos + dy * sin) / side + 0.5;
      const v = (-dx * sin + dy * cos) / side + 0.5;
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;
      let colour = WHITE;
      if (u <= border || u >= 1 - border || v <= border || v >= 1 - border) {
        colour = BLUE;
      } else {
        const nearX = (u >= boxStart && u <= boxEnd) || (u >= 1 - boxEnd && u <= 1 - boxStart);
        const nearY = (v >= boxStart && v <= boxEnd) || (v >= 1 - boxEnd && v <= 1 - boxStart);
        if (nearX && nearY) colour = BLUE;
        const ddx = u - 0.5;
        const ddy = v - 0.5;
        if (ddx * ddx + ddy * ddy <= dotR * dotR) colour = BLUE;
        if (bits) {
          for (let b = 0; b < 4; b++) {
            if (!bits[b]) continue;
            if (Math.abs(u - cells[b][0]) <= codeSide / 2 && Math.abs(v - cells[b][1]) <= codeSide / 2) {
              colour = BLUE;
            }
          }
        }
      }
      setPixel(data, w, x, y, colour);
    }
  }
}
function tagFrame(w, h, opts) {
  const data = makeFrame(w, h, WOOD);
  drawTag(data, w, h, opts);
  return data;
}

// ---------- synthetic projection helpers (ground truth poses) ----------
const S = 0.063; // tag side in metres (T-406 square inner card tag)
function matMul(a, b) {
  const out = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    out[r][c] = a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c];
  }
  return out;
}
function rotX(deg) { const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); return [[1, 0, 0], [0, c, -s], [0, s, c]]; }
function rotY(deg) { const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); return [[c, 0, s], [0, 1, 0], [-s, 0, c]]; }
function rotZ(deg) { const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); return [[c, -s, 0], [s, c, 0], [0, 0, 1]]; }
/** R_ct = Ry(yaw) * Rx(pitch) * Rz(roll): maps camera vectors to tag-frame vectors. */
function eulerMatrix(yaw, pitch, roll) {
  return matMul(matMul(rotY(yaw), rotX(pitch)), rotZ(roll));
}
/** Project the four tag corners [TL, TR, BR, BL] for a known camera pose. */
function projectTagCorners(Rct, pos, f, w, h) {
  const cx = w / 2;
  const cy = h / 2;
  const local = [[-S / 2, -S / 2, 0], [S / 2, -S / 2, 0], [S / 2, S / 2, 0], [-S / 2, S / 2, 0]];
  // p_cam = R_ct^T * (p_tag - pos)
  return local.map((p) => {
    const d = [p[0] - pos[0], p[1] - pos[1], p[2] - pos[2]];
    const x = Rct[0][0] * d[0] + Rct[1][0] * d[1] + Rct[2][0] * d[2];
    const y = Rct[0][1] * d[0] + Rct[1][1] * d[1] + Rct[2][1] * d[2];
    const z = Rct[0][2] * d[0] + Rct[1][2] * d[1] + Rct[2][2] * d[2];
    return [cx + f * x / z, cy + f * y / z];
  });
}

// =====================================================================
// A. Pose math with exact synthetic corners
// =====================================================================
{
  const f = 400;
  const w = 480;
  const h = 360;
  const R = eulerMatrix(0, 0, 0);
  const pos = [0, 0, -0.25];
  const corners = projectTagCorners(R, pos, f, w, h);
  const res = TagPose.poseFromCorners(corners, w, h, { focalPx: f });
  const p = res.pose;
  check(res.ok === true && p, "centred tag: pose solves", res.reason);
  check(p && near(p.position_m.x, 0, 1e-6) && near(p.position_m.y, 0, 1e-6) && near(p.position_m.z, -0.25, 1e-6),
    "centred tag: position is (0, 0, -0.25) m at the tag centre (about 100 px tag side)",
    p && fmt(p.position_m));
  check(p && near(p.distance_m, 0.25, 1e-6), "centred tag: distance is 0.25 m", p && fmt(p.distance_m));
  check(p && near(p.orientation_deg.yaw, 0, 1e-3) && near(p.orientation_deg.pitch, 0, 1e-3) && near(p.orientation_deg.roll, 0, 1e-3),
    "centred tag: yaw, pitch and roll are 0 degrees",
    p && fmt(p.orientation_deg));
  check(p && res.confidence > 0.8 && res.confidence <= 1, "centred tag: high confidence", res.confidence);
  console.log("      position=" + fmt(p.position_m) + " distance=" + fmt(p.distance_m) + " confidence=" + fmt(res.confidence));
}

{
  const f = 400;
  const w = 480;
  const h = 360;
  const R = eulerMatrix(0, 0, 0);
  const pos = [0.08, -0.05, -0.45];
  const corners = projectTagCorners(R, pos, f, w, h);
  const res = TagPose.poseFromCorners(corners, w, h, { focalPx: f });
  const p = res.pose;
  check(res.ok && p && near(p.position_m.x, 0.08, 1e-6) && near(p.position_m.y, -0.05, 1e-6) && near(p.position_m.z, -0.45, 1e-6),
    "shifted tag: shifted phone position is recovered",
    p && fmt(p.position_m));
  check(p && near(p.distance_m, Math.sqrt(0.08 * 0.08 + 0.05 * 0.05 + 0.45 * 0.45), 1e-6),
    "shifted tag: distance is the 3D length of the position", p && fmt(p.distance_m));
  console.log("      position=" + fmt(p.position_m) + " distance=" + fmt(p.distance_m));
}

{
  const f = 400;
  const w = 480;
  const h = 360;
  const R = eulerMatrix(15, -10, 20);
  const pos = [0.05, 0.02, -0.4];
  const corners = projectTagCorners(R, pos, f, w, h);
  const res = TagPose.poseFromCorners(corners, w, h, { focalPx: f });
  const p = res.pose;
  check(res.ok && p && near(p.orientation_deg.yaw, 15, 1e-3) && near(p.orientation_deg.pitch, -10, 1e-3) && near(p.orientation_deg.roll, 20, 1e-3),
    "rotated tag: yaw 15, pitch -10, roll 20 degrees are recovered",
    p && fmt(p.orientation_deg));
  check(p && near(p.position_m.x, 0.05, 1e-6) && near(p.position_m.y, 0.02, 1e-6) && near(p.position_m.z, -0.4, 1e-6),
    "rotated tag: position is still recovered", p && fmt(p.position_m));
  check(p && Array.isArray(p.rotation) && p.rotation.length === 9 && p.rotation.every(Number.isFinite),
    "rotated tag: rotation is a finite row-major 3x3 matrix", p && JSON.stringify(p.rotation));
  console.log("      angles=" + fmt(p.orientation_deg) + " position=" + fmt(p.position_m));
}

{
  const f = 400;
  const w = 480;
  const h = 360;
  const R = eulerMatrix(0, 0, 0);
  const far = TagPose.poseFromCorners(projectTagCorners(R, [0, 0, -0.8], f, w, h), w, h, { focalPx: f });
  const nearPose = TagPose.poseFromCorners(projectTagCorners(R, [0, 0, -0.2], f, w, h), w, h, { focalPx: f });
  check(far.ok && nearPose.ok && near(far.pose.distance_m, 0.8, 1e-6) && near(nearPose.pose.distance_m, 0.2, 1e-6),
    "scaled case: distance 0.8 m and 0.2 m are recovered",
    [far.pose && fmt(far.pose.distance_m), nearPose.pose && fmt(nearPose.pose.distance_m)].join(" / "));
  check(nearPose.pose && nearPose.pose.tag_side_px > 2.0 * far.pose.tag_side_px,
    "scaled case: the nearer tag has a larger image side",
    nearPose.pose.tag_side_px + " vs " + far.pose.tag_side_px);
}

{
  // A tag too small in the frame must not give pose numbers.
  const f = 400;
  const corners = projectTagCorners(eulerMatrix(0, 0, 0), [0, 0, -6.0], f, 480, 360);
  const res = TagPose.poseFromCorners(corners, 480, 360, { focalPx: f });
  check(res.ok === false && res.pose === null && /small/i.test(res.reason),
    "tiny tag: no pose, reason names the small size", res.reason);
}

{
  // Broken perspective: corners that do not fit one square frustum.
  const f = 400;
  // A real tilted view (yaw 25 degrees) projected from a known pose, with
  // whole-pixel corners like the detector returns.
  const tilted = projectTagCorners(eulerMatrix(25, 0, 0), [0, 0, -0.3], f, 480, 360)
    .map((c) => [Math.round(c[0]), Math.round(c[1])]);
  const res = TagPose.poseFromCorners(tilted, 480, 360, { focalPx: f, sideM: 0.063 });
  // This trapezoid is a valid square view, so check the opposite: a corner set
  // with a wildly uneven axis scale must fail.
  const skewCorners = [[150, 150], [170, 150], [170, 300], [150, 300]]; // rectangle, not square
  const skew = TagPose.poseFromCorners(skewCorners, 480, 360, { focalPx: f, sideM: 0.063 });
  // Whole-pixel corners on an 84 px tag move the tilt by a few degrees, so the
  // check allows 4 degrees against the 25 degree true yaw.
  check(res.ok === true && res.pose && Math.abs(res.pose.orientation_deg.yaw - 25) < 4 && res.confidence > 0,
    "perspective trapezoid: a yaw 25 degree square view with whole-pixel corners solves within 4 degrees",
    res.reason + " yaw=" + (res.pose && fmt(res.pose.orientation_deg.yaw)));
  check(skew.ok === false && skew.pose === null, "uneven rectangle is rejected as a square-tag pose", skew.reason);
  console.log("      rectangle reason: " + skew.reason + (skew.ok ? "" : ""));
}

// =====================================================================
// B. Pose from drawn tag images (end to end with the step-1 detector)
// =====================================================================
const FOV = 65;
const FW = 480;
const FH = 360;
const FOCAL = (Math.max(FW, FH) / 2) / Math.tan((FOV * Math.PI / 180) / 2);

function detectAndPose(frame, opts) {
  const res = TagFinder.detectTags(frame, FW, FH);
  if (res.tags.length === 0) return { tag: null, pose: null };
  const tag = res.tags[0];
  const pose = TagPose.poseFromTag(tag, FW, FH, Object.assign({ fovDeg: FOV }, opts || {}));
  return { tag, pose };
}

{
  const frame = tagFrame(FW, FH, { cx: 240, cy: 180, side: 160, bits: [0, 1, 0, 1] });
  const { tag, pose } = detectAndPose(frame);
  const p = pose && pose.pose;
  check(tag && tag.code === "5" && pose && pose.ok === true, "drawn tag 5 centred: detector and pose both succeed", pose && pose.reason);
  check(p && Math.abs(p.position_m.x) < 0.02 && Math.abs(p.position_m.y) < 0.02,
    "drawn tag 5 centred: phone sits on the tag centre line", p && fmt(p.position_m));
  const expectedD = FOCAL * S / 160;
  check(p && p.distance_m > expectedD * 0.9 && p.distance_m < expectedD * 1.1,
    "drawn tag 5 centred: distance is about focal * side / tag side",
    p && (fmt(p.distance_m) + " vs " + fmt(expectedD)));
  check(p && pose.confidence > 0.7, "drawn tag 5 centred: confidence is high", pose && pose.confidence);
  check(p && p.focal_source === "assumed" && near(p.focal_px, FOCAL, 0.01),
    "drawn tag 5 centred: focal is the assumed 65 degree value", p && fmt(p.focal_px));
  console.log("      distance=" + fmt(p.distance_m) + " m position=" + fmt(p.position_m) + " confidence=" + fmt(pose.confidence));
}

{
  const frame = tagFrame(FW, FH, { cx: 300, cy: 205, side: 160, bits: [0, 1, 0, 1] });
  const { tag, pose } = detectAndPose(frame);
  const p = pose && pose.pose;
  check(tag && tag.code === "5" && pose && pose.ok === true, "drawn tag 5 shifted: pose solves", pose && pose.reason);
  check(p && p.position_m.x < -0.01 && p.position_m.y < -0.005,
    "drawn tag 5 shifted right and down: phone is left of and above the tag centre",
    p && fmt(p.position_m));
  const d = p ? p.distance_m : 0;
  check(p && near(p.position_m.x, -(300 - 240) * d / FOCAL, 0.01) && near(p.position_m.y, -(205 - 180) * d / FOCAL, 0.01),
    "drawn tag 5 shifted: offset matches pixel shift * distance / focal",
    p && fmt(p.position_m));
  console.log("      position=" + fmt(p.position_m) + " distance=" + fmt(p.distance_m));
}

{
  const angle = 23 * Math.PI / 180;
  const frame = tagFrame(FW, FH, { cx: 240, cy: 180, side: 160, angle, bits: [0, 1, 0, 1] });
  const { tag, pose } = detectAndPose(frame);
  const p = pose && pose.pose;
  check(tag && tag.code === "5" && pose && pose.ok === true, "drawn tag 5 rotated 23 degrees: pose solves", pose && pose.reason);
  check(p && Math.abs(p.orientation_deg.roll + 23) < 4,
    "drawn tag 5 rotated 23 degrees clockwise in the image: roll is about -23 degrees",
    p && fmt(p.orientation_deg));
  check(p && Math.abs(p.orientation_deg.yaw) < 6 && Math.abs(p.orientation_deg.pitch) < 6,
    "drawn tag 5 rotated in plane: yaw and pitch stay near 0", p && fmt(p.orientation_deg));
  console.log("      angles=" + fmt(p.orientation_deg));
}

{
  const small = detectAndPose(tagFrame(FW, FH, { cx: 240, cy: 180, side: 80, bits: [0, 1, 1, 0] }));
  const large = detectAndPose(tagFrame(FW, FH, { cx: 240, cy: 180, side: 210, bits: [0, 1, 1, 0] }));
  check(small.tag && small.tag.code === "6" && small.pose.ok && large.tag && large.tag.code === "6" && large.pose.ok,
    "drawn tag 6 at 80 px and 210 px: both give a pose",
    [small.pose && small.pose.reason, large.pose && large.pose.reason].join(" / "));
  const ratio = small.pose.pose.distance_m / large.pose.pose.distance_m;
  check(ratio > 2.3 && ratio < 2.9,
    "drawn tag 6 scaled: the 80 px tag reads about 2.6 times farther than the 210 px tag",
    fmt(ratio));
  check(small.pose.confidence < large.pose.confidence,
    "drawn tag 6 scaled: the smaller tag has lower confidence",
    fmt(small.pose.confidence) + " < " + fmt(large.pose.confidence));
  console.log("      distance 80px=" + fmt(small.pose.pose.distance_m) + " m, 210px=" + fmt(large.pose.pose.distance_m) + " m");
}

// =====================================================================
// C. Lock gate: pose numbers only go out when locked and code is steady
// =====================================================================
{
  const tags5 = TagFinder.detectTags(tagFrame(FW, FH, { cx: 240, cy: 180, side: 160, bits: [0, 1, 0, 1] }), FW, FH).tags;
  const tags6 = TagFinder.detectTags(tagFrame(FW, FH, { cx: 240, cy: 180, side: 160, bits: [0, 1, 1, 0] }), FW, FH).tags;
  const none = TagFinder.detectTags(makeFrame(FW, FH, WOOD), FW, FH).tags;
  const lock = new Lock({ minHits: 3, maxMisses: 2, holdMs: 700 });
  const cam = { width: FW, height: FH, fovDeg: FOV };
  let seq = 0;

  function step(tags, now) {
    const state = lock.update(tags, FW, FH, now);
    let poseResult = null;
    if (state.state === "locked" && state.tag) {
      poseResult = TagPose.poseFromTag(state.tag, FW, FH, { fovDeg: FOV });
    }
    seq++;
    const msg = PoseStream.buildMessage({ state, pose: poseResult, camera: cam, sideM: S, seq, nowMs: now });
    return { state, msg, text: JSON.stringify(msg) };
  }

  const a1 = step(tags5, 1000);
  const a2 = step(tags5, 1100);
  const a3 = step(tags5, 1200);
  check(a1.msg.lock.state === "acquiring" && a1.msg.pose === null && a1.msg.lock.locked === false && a1.msg.lock.steady === false,
    "gate: first frame is acquiring with no pose", a1.text);
  check(!a1.text.includes("position_m") && !a2.text.includes("position_m"),
    "gate: acquiring messages carry no position numbers");
  check(a3.msg.lock.state === "locked" && a3.msg.lock.locked === true && a3.msg.lock.steady === true,
    "gate: third steady frame is locked and steady", a3.text);
  check(a3.msg.pose !== null && typeof a3.msg.pose === "object" &&
        a3.msg.pose.position_m && a3.msg.pose.orientation_deg && a3.msg.pose.rotation.length === 9 &&
        a3.msg.pose.position_m.x === a3.msg.pose.position_m.x,
    "gate: locked message carries position, orientation and rotation", a3.text);
  check(a3.msg.tag && a3.msg.tag.code === "5" && a3.msg.tag.binary === "0101" && a3.msg.tag.id === TagFinder.tagIdentity("5"),
    "gate: locked message carries the tag code, bits and id", a3.text);
  check(a3.msg.v === 1 && a3.msg.type === "t744.pose" && a3.msg.seq === 3 && a3.msg.t_ms === 1200 &&
        Number.isFinite(a3.msg.confidence) && a3.msg.confidence > 0 && a3.msg.camera && a3.msg.camera.focal_px > 0,
    "gate: locked message has version, type, seq, time, confidence and camera",
    "seq=" + a3.msg.seq + " t=" + a3.msg.t_ms + " conf=" + a3.msg.confidence);
  check(a1.msg.seq === 1 && a2.msg.seq === 2 && a3.msg.seq === 3, "gate: sequence numbers count up");

  const held = step(none, 1300);
  check(held.msg.lock.state === "held" && held.msg.pose === null && held.msg.confidence === 0 && held.msg.tag && held.msg.tag.code === "5",
    "gate: held frame keeps the tag code but sends no pose", held.text);
  check(!held.text.includes("position_m"), "gate: held message carries no position numbers");

  const lost = step(none, 2200);
  check(lost.msg.lock.state === "searching" && lost.msg.pose === null && lost.msg.tag === null && lost.msg.lock.locked === false,
    "gate: lost lock sends searching with no pose and no tag", lost.text);

  const n1 = step(tags6, 2400);
  const n2 = step(tags6, 2500);
  check(n1.msg.lock.state === "acquiring" && n1.msg.pose === null && n2.msg.pose === null,
    "gate: new code 6 does not send a pose while acquiring", n1.text);
  const n3 = step(tags6, 2600);
  check(n3.msg.lock.state === "locked" && n3.msg.tag.code === "6" && n3.msg.pose !== null,
    "gate: new code 6 sends a pose after 3 steady frames", n3.text);

  // Direct gate check: even if a caller passes a pose with a non-locked state,
  // or one that failed, the message must not carry pose numbers.
  const bogus = PoseStream.buildMessage({
    state: { state: "acquiring", locked: false, hits: 1, tag: tags6[0] },
    pose: TagPose.poseFromTag(tags6[0], FW, FH, { fovDeg: FOV }),
    camera: cam, sideM: S, seq: 50, nowMs: 3000
  });
  check(bogus.pose === null && !JSON.stringify(bogus).includes("position_m"),
    "gate: passed-in pose is dropped when the lock state is not locked");
  const failedPose = { ok: false, reason: "tag too small for a stable pose", pose: null, confidence: 0 };
  const lockedButBad = PoseStream.buildMessage({
    state: { state: "locked", locked: true, hits: 4, tag: tags5[0] },
    pose: failedPose, camera: cam, sideM: S, seq: 51, nowMs: 3100
  });
  check(lockedButBad.lock.state === "locked" && lockedButBad.pose === null && lockedButBad.confidence === 0,
    "gate: locked state with a failed pose sends no pose numbers", JSON.stringify(lockedButBad));
}

// =====================================================================
// C2. Browser-style load: no module object, globals must be set
// =====================================================================
{
  const vm = require("vm");
  function loadAsBrowserScript(absPath, extra) {
    const code = fs.readFileSync(absPath, "utf8");
    const sandbox = Object.assign({ console: console }, extra || {});
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(code, sandbox, { filename: absPath });
    return sandbox;
  }
  const poseBox = loadAsBrowserScript(engineFile("pose.js"));
  check(poseBox.TagPose && typeof poseBox.TagPose.poseFromTag === "function" && typeof poseBox.TagPose.poseFromCorners === "function",
    "browser load: pose.js sets globalThis.TagPose with poseFromTag", typeof poseBox.TagPose);
  const streamBox = loadAsBrowserScript(engineFile("stream.js"));
  check(streamBox.PoseStream && typeof streamBox.PoseStream.buildMessage === "function",
    "browser load: stream.js sets globalThis.PoseStream with buildMessage", typeof streamBox.PoseStream);
  check(typeof streamBox.PoseSender === "function" && streamBox.PoseSender === streamBox.PoseStream.HttpSender,
    "browser load: stream.js sets globalThis.PoseSender to HttpSender", typeof streamBox.PoseSender);
}

// =====================================================================
// D. HTTP sender (coalescing, errors) with a fake fetch
// =====================================================================
async function senderTests() {
  let resolveFetch;
  const seen = [];
  const fakeFetch = (url, init) => {
    seen.push({ url, init });
    return new Promise((resolve) => { resolveFetch = resolve; });
  };
  const sender = new HttpPoseSender({ url: "https://example.test/t744/pose", fetch: fakeFetch });
  const msg = { v: 1, type: "t744.pose", seq: 1, t_ms: 10, lock: { state: "acquiring", locked: false, steady: false }, tag: null, pose: null, confidence: 0 };
  const p1 = sender.send(msg);
  const r2 = await sender.send(msg);
  check(r2.skipped === true && seen.length === 1, "sender: a second send while one is in flight is skipped");
  check(seen[0] && seen[0].url === "https://example.test/t744/pose" &&
        String(seen[0].init.method).toUpperCase() === "POST" &&
        String(seen[0].init.headers["Content-Type"]).toLowerCase() === "application/json" &&
        JSON.parse(seen[0].init.body).seq === 1,
    "sender: posts one JSON message with content type application/json");
  resolveFetch({ ok: true, status: 200 });
  const r1 = await p1;
  check(r1.ok === true && sender.sent === 1 && sender.failed === 0, "sender: a 200 answer counts as sent");

  const badSender = new HttpPoseSender({ url: "https://example.test/t744/pose", fetch: () => Promise.resolve({ ok: false, status: 503 }) });
  const bad = await badSender.send(msg);
  check(bad.ok === false && badSender.failed === 1 && /503/.test(badSender.lastError),
    "sender: a 503 answer is counted as failed with the status in the error", badSender.lastError);

  const noUrl = new HttpPoseSender({ url: "", fetch: fakeFetch });
  const none = await noUrl.send(msg);
  check(none.skipped === true && noUrl.sent === 0, "sender: no receiver URL means nothing is sent");
}

// =====================================================================
// E. Receiver stub over real HTTP on 127.0.0.1
// =====================================================================
async function receiverTests() {
  const receiver = receiverModule.createReceiver({ quiet: true });
  const port = await receiver.listen(0, "127.0.0.1");
  const base = "http://127.0.0.1:" + port;

  const tags5 = TagFinder.detectTags(tagFrame(FW, FH, { cx: 240, cy: 180, side: 160, bits: [0, 1, 0, 1] }), FW, FH).tags;
  const lock = new Lock({ minHits: 3, maxMisses: 2, holdMs: 700 });
  const cam = { width: FW, height: FH, fovDeg: FOV };
  let seq = 0;
  function lockedMessage(now) {
    let state, poseResult;
    for (let i = 0; i < 3; i++) {
      state = lock.update(tags5, FW, FH, now + i * 100);
      poseResult = TagPose.poseFromTag(state.tag, FW, FH, { fovDeg: FOV });
    }
    seq++;
    return PoseStream.buildMessage({ state, pose: poseResult, camera: cam, sideM: S, seq, nowMs: now + 300 });
  }
  function plainPost(bodyText, pathName) {
    return fetch(base + (pathName || "/t744/pose"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: bodyText
    });
  }

  // Preflight.
  const pre = await fetch(base + "/t744/pose", { method: "OPTIONS" });
  check(pre.status === 204 && pre.headers.get("access-control-allow-origin") === "*" &&
        /POST/.test(pre.headers.get("access-control-allow-methods") || "") &&
        /content-type/i.test(pre.headers.get("access-control-allow-headers") || ""),
    "receiver: OPTIONS preflight allows POST with JSON from the page origin",
    pre.status + " " + pre.headers.get("access-control-allow-origin"));

  // Locked message through the real sender.
  const lockedMsg = lockedMessage(1000);
  const sender = new HttpPoseSender({ url: base + "/t744/pose", fetch: (u, init) => fetch(u, init) });
  const sent = await sender.send(lockedMsg);
  check(sent.ok === true && sender.sent === 1, "receiver: a locked pose message posts and gets a 200", sent.error || "");
  const latest = receiver.latest();
  check(latest && latest.seq === lockedMsg.seq && latest.pose && latest.pose.position_m &&
        near(latest.pose.distance_m, lockedMsg.pose.distance_m, 1e-9) && latest.tag.code === "5",
    "receiver: latest() keeps the whole pose message", latest && JSON.stringify(latest.pose && latest.pose.position_m));
  check(receiver.stats().poses === 1 && receiver.stats().received === 1, "receiver: pose count is 1", JSON.stringify(receiver.stats()));

  // A held (no pose) message is accepted and does not count as a pose.
  const heldMsg = PoseStream.buildMessage({
    state: { state: "held", locked: true, hits: 3, tag: tags5[0] },
    pose: null, camera: cam, sideM: S, seq: 99, nowMs: 2000
  });
  const heldRes = await plainPost(JSON.stringify(heldMsg));
  const heldJson = await heldRes.json();
  check(heldRes.status === 200 && heldJson.ok === true && receiver.stats().poses === 1 && receiver.stats().received === 2,
    "receiver: a held message with no pose is accepted and is not counted as a pose",
    heldRes.status + " " + JSON.stringify(receiver.stats()));
  check(receiver.lastPose() && receiver.lastPose().seq === lockedMsg.seq,
    "receiver: lastPose() still holds the last locked pose");

  // Bad JSON.
  const badJson = await plainPost("{not json");
  check(badJson.status === 400, "receiver: broken JSON gets a 400", badJson.status);

  // Locked message without a pose breaks the gate.
  const noPoseLocked = Object.assign({}, lockedMsg, { pose: null });
  const noPoseRes = await plainPost(JSON.stringify(noPoseLocked));
  check(noPoseRes.status === 422, "receiver: a locked message without pose numbers is refused with 422", noPoseRes.status);

  // Non-locked message with pose numbers breaks the gate.
  const poseWhileAcquiring = Object.assign({}, heldMsg, {
    lock: { state: "acquiring", locked: false, steady: false, hits: 1 },
    pose: lockedMsg.pose
  });
  const poseBadRes = await plainPost(JSON.stringify(poseWhileAcquiring));
  const poseBadJson = await poseBadRes.json();
  check(poseBadRes.status === 422 && /pose/i.test(poseBadJson.error || ""),
    "receiver: pose numbers with a non-locked state are refused with 422", poseBadRes.status + " " + JSON.stringify(poseBadJson));

  // Wrong room, wrong path, wrong size.
  const wrongVersion = await plainPost(JSON.stringify(Object.assign({}, lockedMsg, { v: 2 })));
  check(wrongVersion.status === 422, "receiver: wrong message version is refused", wrongVersion.status);
  const wrongPath = await plainPost(JSON.stringify(lockedMsg), "/nope");
  check(wrongPath.status === 404, "receiver: an unknown path gets 404", wrongPath.status);
  const huge = await plainPost(JSON.stringify(Object.assign({}, lockedMsg, { pad: "x".repeat(5000) })));
  check(huge.status === 413, "receiver: an oversized message gets 413", huge.status);

  // GET endpoints.
  const latestRes = await fetch(base + "/t744/latest");
  const latestJson = await latestRes.json();
  check(latestRes.status === 200 && latestJson.seq === heldMsg.seq && latestJson.lock.state === "held",
    "receiver: GET /t744/latest returns the newest message", latestRes.status);
  const healthRes = await fetch(base + "/health");
  const health = await healthRes.json();
  check(healthRes.status === 200 && health.ok === true && health.received === 2 && health.poses === 1 && health.last_pose_seq === lockedMsg.seq,
    "receiver: GET /health reports the counters", JSON.stringify(health));
  check(receiver.stats().rejected >= 5, "receiver: rejected count tracks the refused messages", JSON.stringify(receiver.stats()));

  await receiver.close();
}

(async () => {
  await senderTests();
  await receiverTests();
  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.log("FAIL  test run crashed :: " + (err && err.stack ? err.stack : String(err)));
  console.log("\n" + passed + " passed, " + (failed + 1) + " failed");
  process.exit(1);
});
