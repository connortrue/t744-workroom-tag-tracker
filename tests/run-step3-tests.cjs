/*
 * T-744 step 3 unit tests: receiver-to-engine link (SSE and polling), pose to
 * scene transform, lock gating in the viewer, scene render calls, and a real
 * HTTP round trip through the receiver.
 * Plain Node (>=18 for built-in fetch), no packages.
 * Run: node tests/run-step3-tests.cjs
 */
"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const vm = require("vm");

const root = path.join(__dirname, "..");
// Locally the viewer sits in public/viewer; on the gh-pages branch it sits in viewer/.
function viewerFile(name) {
  const local = path.join(root, "public", "viewer", name);
  return fs.existsSync(local) ? local : path.join(root, "viewer", name);
}
function trackerFile(name) {
  const local = path.join(root, "public", "engine", name);
  return fs.existsSync(local) ? local : path.join(root, "engine", name);
}

let PoseView, PoseLinkModule, receiverModule, PoseStream;
const loadErrors = [];
function need(name, fn) {
  try {
    return fn();
  } catch (err) {
    loadErrors.push(name + ": " + (err && err.message ? err.message : String(err)));
    return null;
  }
}
PoseStream = need("engine/stream.js", () => require(trackerFile("stream.js")));
PoseView = need("viewer/pose-view.js", () => require(viewerFile("pose-view.js")));
PoseLinkModule = need("viewer/link.js", () => require(viewerFile("link.js")));
receiverModule = need("receiver/receiver-stub.cjs", () => require(path.join(root, "receiver", "receiver-stub.cjs")));

if (loadErrors.length > 0) {
  for (const line of loadErrors) console.log("FAIL  load module :: " + line);
  console.log("\n0 passed, " + loadErrors.length + " failed (modules missing)");
  process.exit(1);
}

const PoseLink = PoseLinkModule;
const createReceiver = receiverModule.createReceiver;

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
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(5);
  return JSON.stringify(v);
}
function near(a, b, tol) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

// ---------- message helpers ----------
function lockedMsg(seq, over) {
  return Object.assign({
    v: 1,
    type: "t744.pose",
    seq: seq,
    t_ms: 1798720000000 + seq * 90,
    lock: { state: "locked", locked: true, steady: true, hits: 4 },
    tag: { code: "5", binary: "0101", id: "square_tag:blue-border:4-corner-boxes:centre-dot:white-inside:code:5", side_m: 0.063 },
    pose: {
      method: "single_tag_plane_homography",
      frame: "tag_centre",
      position_m: { x: 0, y: 0, z: -0.25 },
      distance_m: 0.25,
      orientation_deg: { yaw: 0, pitch: 0, roll: 0 },
      rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      reprojection_rms_px: 0
    },
    confidence: 1,
    camera: { width_px: 480, height_px: 360, focal_px: 376.4, fov_deg: 65, focal_source: "assumed" }
  }, over || {});
}
function poseWith(seq, pos, yaw, pitch, roll, over) {
  const msg = lockedMsg(seq, over);
  msg.pose.position_m = { x: pos[0], y: pos[1], z: pos[2] };
  msg.pose.distance_m = Math.sqrt(pos[0] * pos[0] + pos[1] * pos[1] + pos[2] * pos[2]);
  msg.pose.orientation_deg = { yaw: yaw, pitch: pitch, roll: roll };
  msg.pose.rotation = eulerMatrix(yaw, pitch, roll).flat();
  return msg;
}
function noLockMsg(seq, state, locked, tagCode) {
  return {
    v: 1,
    type: "t744.pose",
    seq: seq,
    t_ms: 1798720000000 + seq * 90,
    lock: { state: state, locked: !!locked, steady: false, hits: locked ? 4 : 1 },
    tag: tagCode ? { code: tagCode, binary: "0101", id: "square_tag:blue-border:4-corner-boxes:centre-dot:white-inside:code:" + tagCode, side_m: 0.063 } : null,
    pose: null,
    confidence: 0,
    camera: { width_px: 480, height_px: 360, focal_px: 376.4, fov_deg: 65, focal_source: "assumed" }
  };
}
// Rotation matrix R_ct = Ry(yaw) * Rx(pitch) * Rz(roll), same convention as pose.js.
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
function eulerMatrix(yaw, pitch, roll) {
  return matMul(matMul(rotY(yaw), rotX(pitch)), rotZ(roll));
}

// =====================================================================
// A. Pose to scene: view turns, tips and scales with the phone pose
// =====================================================================
{
  // Straight-on phone at 0.25 m from the tag centre: camera sits in front of
  // the tag (world +z) and looks back at the tag wall.
  const msg = lockedMsg(1);
  const cam = PoseView.cameraFromMessage(msg);
  check(cam && near(cam.position[0], 0, 1e-9) && near(cam.position[1], 0, 1e-9) && near(cam.position[2], 0.25, 1e-9),
    "view: phone at (0, 0, -0.25) m in the tag frame sits at world (0, 0, +0.25) m",
    cam && fmt(cam.position));
  const f = 400, cx = 240, cy = 180;
  const origin = PoseView.project([0, 0, 0], cam, f, cx, cy);
  check(origin && origin.inFront === true && near(origin.x, 240, 1e-6) && near(origin.y, 180, 1e-6),
    "view: the tag centre projects to the screen centre when the phone faces it straight on",
    origin && fmt([origin.x, origin.y, origin.z]));
}

{
  // Closer phone: the same object spans more screen pixels.
  const f = 400, cx = 240, cy = 180;
  const farCam = PoseView.cameraFromMessage(poseWith(1, [0, 0, -0.30], 0, 0, 0));
  const nearCam = PoseView.cameraFromMessage(poseWith(2, [0, 0, -0.15], 0, 0, 0));
  const a = PoseView.project([0, 0, 0], farCam, f, cx, cy);
  const b = PoseView.project([0.063, 0, 0], farCam, f, cx, cy);
  const a2 = PoseView.project([0, 0, 0], nearCam, f, cx, cy);
  const b2 = PoseView.project([0.063, 0, 0], nearCam, f, cx, cy);
  const farSpan = Math.abs(b.x - a.x);
  const nearSpan = Math.abs(b2.x - a2.x);
  check(nearSpan / farSpan > 1.9 && nearSpan / farSpan < 2.1,
    "view: moving from 0.30 m to 0.15 m makes the same 63 mm span about twice as wide on screen",
    fmt(farSpan) + " px -> " + fmt(nearSpan) + " px, ratio " + fmt(nearSpan / farSpan));
}

{
  // Turn the phone (yaw +15 degrees): the tag centre moves left on screen and
  // the camera looks toward the tag's +x side.
  const f = 400, cx = 240, cy = 180;
  const straight = PoseView.cameraFromMessage(poseWith(1, [0, 0, -0.25], 0, 0, 0));
  const turned = PoseView.cameraFromMessage(poseWith(2, [0, 0, -0.25], 15, 0, 0));
  const p0 = PoseView.project([0, 0, 0], straight, f, cx, cy);
  const p1 = PoseView.project([0, 0, 0], turned, f, cx, cy);
  check(p1.inFront && p1.x < cx - 40,
    "view: yaw +15 degrees turns the view right, so the tag centre moves left on screen",
    fmt([p0.x, p1.x]));
  // Camera forward (+z in camera coords) in world: C * basis * (0, 0, 1) = -column 2 of basis.
  const forward = [-turned.basis[2], -turned.basis[5], -turned.basis[8]];
  check(forward[0] > 0.2 && forward[2] < -0.9,
    "view: the phone forward vector turns toward world +x when yaw is positive",
    fmt(forward));
}

{
  // Tilt the phone (pitch +10 degrees): camera looks up (world +y), so the tag
  // centre moves down on screen.
  const f = 400, cx = 240, cy = 180;
  const tilted = PoseView.cameraFromMessage(poseWith(3, [0, 0, -0.25], 0, 10, 0));
  const p = PoseView.project([0, 0, 0], tilted, f, cx, cy);
  check(p.inFront && p.y > cy + 20,
    "view: pitch +10 degrees tilts the view up, so the tag centre moves down on screen",
    fmt([p.x, p.y]));
  const fwd = [-tilted.basis[2], -tilted.basis[5], -tilted.basis[8]];
  check(fwd[1] > 0.1 && fwd[2] < -0.9,
    "view: the phone forward vector tilts toward world +y when pitch is positive",
    fmt(fwd));
}

{
  // Roll the phone +20 degrees about the viewing axis: a point right of the
  // tag centre moves up on screen (the world turns counter-clockwise).
  const f = 400, cx = 240, cy = 180;
  const flat = PoseView.cameraFromMessage(poseWith(4, [0, 0, -0.25], 0, 0, 0));
  const rolled = PoseView.cameraFromMessage(poseWith(5, [0, 0, -0.25], 0, 0, 20));
  const before = PoseView.project([0.05, 0, 0], flat, f, cx, cy);
  const after = PoseView.project([0.05, 0, 0], rolled, f, cx, cy);
  check(after.inFront && after.y < before.y - 15 && after.y < cy,
    "view: roll +20 degrees rotates the scene counter-clockwise on screen",
    fmt([before.x, before.y]) + " -> " + fmt([after.x, after.y]));
}

{
  // Shift the phone sideways: the tag centre moves the other way on screen.
  const f = 400, cx = 240, cy = 180;
  const shifted = PoseView.cameraFromMessage(poseWith(6, [0.06, 0, -0.25], 0, 0, 0));
  const p = PoseView.project([0, 0, 0], shifted, f, cx, cy);
  check(p.inFront && p.x < cx - 40,
    "view: phone shifted to tag +x sees the tag centre to the left on screen",
    fmt([p.x, p.y]));
}

{
  // Lock gate in the view: only a locked, steady message with pose numbers
  // produces a camera.
  const okCam = PoseView.cameraFromMessage(lockedMsg(1));
  const acquiring = PoseView.cameraFromMessage(noLockMsg(2, "acquiring", false, "5"));
  const held = PoseView.cameraFromMessage(noLockMsg(3, "held", false, "5"));
  const unsteady = PoseView.cameraFromMessage(lockedMsg(4, { lock: { state: "locked", locked: true, steady: false, hits: 4 } }));
  const lockedNoPose = PoseView.cameraFromMessage(lockedMsg(5, { pose: null }));
  const badPose = PoseView.cameraFromMessage(lockedMsg(6, { pose: { position_m: { x: 0, y: 0, z: "x" }, rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1] } }));
  check(okCam !== null, "gate: a locked steady message gives a camera");
  check(acquiring === null, "gate: acquiring message moves nothing");
  check(held === null, "gate: held message (lock on screen, not steady) moves nothing");
  check(unsteady === null, "gate: steady=false moves nothing");
  check(lockedNoPose === null, "gate: locked message without pose numbers moves nothing");
  check(badPose === null, "gate: a broken pose number moves nothing");
}

{
  // Readout strings keep units on screen.
  const r = PoseView.formatPose(lockedMsg(1, { confidence: 1 }));
  check(r && r.distance === "0.25 m" && r.position === "+0.000 +0.000 -0.250" && r.angles === "0° 0° 0°" && r.confidence === "100%",
    "readout: pose numbers show with units", JSON.stringify(r));
  const moved = PoseView.formatPose(poseWith(2, [-0.024, -0.01, -0.148], -4, 2, -23, { confidence: 0.87 }));
  check(moved && moved.distance.startsWith("0.15") && moved.position === "-0.024 -0.010 -0.148" &&
        moved.angles === "-4° 2° -23°" && moved.confidence === "87%",
    "readout: shifted, turned pose formats yaw, pitch and roll in degrees", JSON.stringify(moved));
  check(PoseView.formatPose(noLockMsg(3, "held", false, "5")) === null,
    "readout: no pose numbers when the message has no pose");
}

// =====================================================================
// B. Scene render on a canvas 2D context (fake ctx, call counting)
// =====================================================================
{
  function fakeCtx() {
    const calls = [];
    const target = {};
    const ctx = new Proxy(target, {
      get(t, p) {
        if (p in t) return t[p];
        return function () { calls.push([String(p)].concat(Array.prototype.slice.call(arguments))); };
      },
      set(t, p, v) { t[p] = v; return true; }
    });
    return { ctx, calls };
  }
  const viewport = { width: 800, height: 450, fovDeg: 65 };
  const { ctx, calls } = fakeCtx();
  const cam = PoseView.cameraFromMessage(lockedMsg(1));
  const scene = PoseView.makeScene();
  check(scene && Array.isArray(scene.boxes) && scene.boxes.length >= 3 && scene.tag && scene.grid,
    "scene: the workroom project has boxes, the tag card and a floor grid",
    scene && ("boxes " + scene.boxes.length));
  const res = PoseView.renderScene(ctx, cam, viewport, scene);
  const fills = calls.filter((c) => c[0] === "fill").length;
  const strokes = calls.filter((c) => c[0] === "stroke").length;
  check(res && res.faces > 10 && fills >= res.faces,
    "render: a straight-on 0.25 m camera draws the scene faces", res && ("faces " + res.faces + " fills " + fills));
  check(res.lines > 10 && strokes > 0,
    "render: floor grid and outlines are drawn", res && ("lines " + res.lines + " strokes " + strokes));

  // No camera: the page draws the empty backdrop and nothing moves.
  const empty = fakeCtx();
  const none = PoseView.renderScene(empty.ctx, null, viewport, scene);
  check(none && none.faces === 0 && none.lines === 0,
    "render: no camera draws no scene faces", JSON.stringify(none));

  // Closer camera: the drawn faces cover a larger screen area (bounding box
  // of the drawn polygons grows).
  function bboxArea(camera) {
    const f = fakeCtx();
    PoseView.renderScene(f.ctx, camera, viewport, scene);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, count = 0;
    // Replay with a ctx that records each polygon at fill time.
    const polys = [];
    let cur = [];
    const rec = new Proxy({}, {
      get(t, p) {
        if (p === "beginPath") return function () { cur = []; };
        if (p === "moveTo") return function (x, y) { cur.push([x, y]); };
        if (p === "lineTo") return function (x, y) { cur.push([x, y]); };
        if (p === "arc") return function (x, y, r) { cur.push([x - r, y - r]); cur.push([x + r, y + r]); };
        if (p === "fill" || p === "stroke") return function () { if (cur.length >= 3) polys.push(cur.slice()); };
        if (p === "fillRect") return function () { /* backdrop, not a scene polygon */ };
        return function () {};
      },
      set() { return true; }
    });
    PoseView.renderScene(rec, camera, viewport, scene);
    for (const poly of polys) for (const pt of poly) {
      if (pt[0] < minX) minX = pt[0];
      if (pt[0] > maxX) maxX = pt[0];
      if (pt[1] < minY) minY = pt[1];
      if (pt[1] > maxY) maxY = pt[1];
      count++;
    }
    return count ? (maxX - minX) * (maxY - minY) : 0;
  }
  const farArea = bboxArea(PoseView.cameraFromMessage(poseWith(10, [0, 0, -0.40], 0, 0, 0)));
  const nearArea = bboxArea(PoseView.cameraFromMessage(poseWith(11, [0, 0, -0.20], 0, 0, 0)));
  check(nearArea > farArea * 2 && farArea > 0,
    "render: moving the phone from 0.40 m to 0.20 m grows the drawn scene on screen",
    fmt(farArea) + " -> " + fmt(nearArea));

  // Turning the phone changes what is drawn (not the same picture).
  function snapshot(camera) {
    const f = fakeCtx();
    PoseView.renderScene(f.ctx, camera, viewport, scene);
    return JSON.stringify(f.calls.filter((c) => c[0] === "lineTo" || c[0] === "moveTo").slice(0, 40));
  }
  const straight = snapshot(PoseView.cameraFromMessage(lockedMsg(12)));
  const turned = snapshot(PoseView.cameraFromMessage(poseWith(13, [0, 0, -0.25], 18, 0, 0)));
  check(straight !== turned, "render: a yaw 18 degree turn draws a different view");

  // Phone pushed through the scene (very close): near-plane clipping keeps
  // the render alive without throwing.
  let crashed = null;
  try {
    const f = fakeCtx();
    PoseView.renderScene(f.ctx, PoseView.cameraFromMessage(poseWith(14, [0, 0, -0.005], 0, 0, 0)), viewport, scene);
  } catch (err) { crashed = err; }
  check(crashed === null, "render: a phone almost on the tag does not crash the renderer", crashed && crashed.message);
}

// =====================================================================
// C. Link: receiver endpoints and SSE / polling client
// =====================================================================
{
  const a = PoseLink.endpoints("box.tail1234.ts.net");
  check(a && a.base === "https://box.tail1234.ts.net" && a.pose === a.base + "/t744/pose" &&
        a.latest === a.base + "/t744/latest" && a.stream === a.base + "/t744/stream",
    "link: a bare host becomes https endpoints for pose, latest and stream", JSON.stringify(a));
  const b = PoseLink.endpoints("https://box.tail1234.ts.net/t744/pose");
  check(b && b.base === "https://box.tail1234.ts.net" && b.stream === "https://box.tail1234.ts.net/t744/stream",
    "link: a full /t744/pose URL is reduced to the same base", JSON.stringify(b));
  check(PoseLink.endpoints("") === null && PoseLink.endpoints("   ") === null,
    "link: an empty URL gives no endpoints");
}

{
  // SSE text parsing: comments, retry, multi-line data, two events in one chunk.
  const text = "retry: 1000\n\n: ping\n\ndata: {\"seq\":1}\n\ndata: {\"seq\":\ndata: 2}\n\n";
  const events = PoseLink.parseSseText(text);
  check(events.length === 2 && events[0] === "{\"seq\":1}" && events[1] === "{\"seq\":\n2}",
    "sse: parser drops comments and retry lines and joins multi-line data", JSON.stringify(events));
  const got = [];
  const parser = PoseLink.createSseParser((data) => got.push(data));
  parser.push("data: {\"se");
  parser.push("q\":7}\n");
  parser.push("\ndata: {\"seq\":8}\n\n");
  check(got.length === 2 && got[0] === "{\"seq\":7}" && got[1] === "{\"seq\":8}",
    "sse: parser handles an event split across chunks", JSON.stringify(got));
}

class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    FakeEventSource.instances.push(this);
  }
  close() { this.closed = true; }
  emit(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
  fail() { if (this.onerror) this.onerror({}); }
}
FakeEventSource.instances = [];

async function linkTests() {
  // SSE path with a fake EventSource.
  FakeEventSource.instances = [];
  const seen = [];
  const statuses = [];
  const link = new PoseLink({
    url: "https://box.tail1234.ts.net",
    EventSource: FakeEventSource,
    fetch: () => Promise.reject(new Error("polling must not start while SSE is open")),
    onMessage: (m) => seen.push(m),
    onStatus: (s) => statuses.push(s),
    pollMs: 30
  });
  link.start();
  const es = FakeEventSource.instances[0];
  check(es && es.url === "https://box.tail1234.ts.net/t744/stream",
    "link: SSE opens GET /t744/stream on the receiver base", es && es.url);
  check(link.state().status === "connecting" && link.state().transport === "sse",
    "link: starts in connecting over SSE", JSON.stringify(link.state()));
  es.emit(lockedMsg(20));
  es.emit(noLockMsg(21, "held", false, "5"));
  check(seen.length === 2 && seen[0].seq === 20 && seen[1].seq === 21,
    "link: SSE data frames reach onMessage in order", seen.map((m) => m.seq).join(","));
  check(link.state().status === "live" && link.state().transport === "sse" && link.state().seq === 21,
    "link: state shows live with the newest sequence number", JSON.stringify(link.state()));
  check(link.state().locked === false && link.state().hasPose === false,
    "link: a held message reports no live lock and no pose", JSON.stringify(link.state()));

  // Duplicate seq is ignored.
  es.emit(lockedMsg(21, { pose: null }));
  check(seen.length === 2, "link: the same sequence number is not delivered twice", seen.length);

  // SSE error falls back to polling.
  let pollCount = 0;
  const pollLink = new PoseLink({
    url: "https://box.tail1234.ts.net/t744/pose",
    EventSource: FakeEventSource,
    fetch: () => {
      pollCount++;
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(lockedMsg(30))
      });
    },
    onMessage: (m) => seen.push(m),
    pollMs: 20
  });
  pollLink.start();
  const es2 = FakeEventSource.instances[FakeEventSource.instances.length - 1];
  es2.fail();
  await new Promise((r) => setTimeout(r, 80));
  check(es2.closed === true && pollLink.state().transport === "poll" && seen.some((m) => m.seq === 30),
    "link: an SSE error closes SSE and falls back to polling /t744/latest",
    "closed=" + es2.closed + " transport=" + pollLink.state().transport + " seq=" + pollLink.state().seq);
  pollLink.stop();
  const afterStop = pollCount;
  await new Promise((r) => setTimeout(r, 60));
  check(pollCount <= afterStop + 1, "link: stop() ends the polling loop", pollCount + " vs " + afterStop);

  // Wrong message type is dropped.
  FakeEventSource.instances = [];
  const badSeen = [];
  const badLink = new PoseLink({
    url: "https://box.tail1234.ts.net/t744/pose",
    EventSource: FakeEventSource,
    fetch: () => Promise.reject(new Error("no poll")),
    onMessage: (m) => badSeen.push(m),
    pollMs: 30
  });
  badLink.start();
  const es3 = FakeEventSource.instances[0];
  es3.emit({ v: 1, type: "something.else", seq: 1, lock: { state: "locked", locked: true, steady: true }, pose: { position_m: { x: 0, y: 0, z: -1 } } });
  es3.emit({ v: 2, type: "t744.pose", seq: 2, lock: { state: "locked", locked: true, steady: true }, pose: { position_m: { x: 0, y: 0, z: -1 } } });
  check(badSeen.length === 0, "link: messages with the wrong type or version are dropped", badSeen.length);
  check(badLink.state().status !== "live", "link: dropped messages do not mark the link live", badLink.state().status);
  badLink.stop();
  link.stop();

  // A message that claims a pose without a locked flag is not treated as a pose.
  const gatedSeen = [];
  const gateLink = new PoseLink({ url: "", onMessage: (m) => gatedSeen.push(m) });
  const sneaky = lockedMsg(40, { lock: { state: "acquiring", locked: false, steady: false, hits: 1 } });
  const accepted = gateLink.handleMessage(sneaky);
  check(accepted === true && gateLink.state().hasPose === false,
    "link: pose numbers without a locked flag are never reported as a live pose", JSON.stringify(gateLink.state()));
  const ok = gateLink.handleMessage(lockedMsg(41));
  check(ok === true && gateLink.state().hasPose === true && gateLink.state().locked === true,
    "link: a locked message with pose numbers reports hasPose true");
  const stale = gateLink.isStale(Date.now() + 5000, 1500);
  check(stale === true, "link: a message older than the stale limit is reported stale");
  gateLink.stop();
}

async function receiverSseTests() {
  const receiver = createReceiver({ quiet: true });
  const port = await receiver.listen(0, "127.0.0.1");
  const base = "http://127.0.0.1:" + port;

  // Post one message first, then connect: the stream replays the newest one.
  const m1 = lockedMsg(50);
  const firstPost = await fetch(base + "/t744/pose", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(m1)
  });
  check(firstPost.status === 200, "receiver: pose message posts before the stream test", firstPost.status);

  function openStream() {
    return new Promise((resolve, reject) => {
      const state = { buffer: "", closed: false };
      const req = http.get(base + "/t744/stream", (res) => {
        state.res = res;
        res.setEncoding("utf8");
        res.on("data", (chunk) => { state.buffer += chunk; });
        resolve({
          state: state,
          res: res,
          close: () => { req.destroy(); state.closed = true; }
        });
      });
      req.on("error", reject);
    });
  }
  async function waitFor(fn, ms) {
    const end = Date.now() + (ms || 1500);
    while (Date.now() < end) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 15));
    }
    return fn();
  }
  function dataFrames(buffer) {
    return buffer.split("\n\n").map((block) => {
      const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
      return data ? JSON.parse(data) : null;
    }).filter(Boolean);
  }

  const stream = await openStream();
  check(stream.res.statusCode === 200 && /text\/event-stream/.test(stream.res.headers["content-type"] || "") &&
        stream.res.headers["access-control-allow-origin"] === "*",
    "receiver: GET /t744/stream is an SSE stream open to the page origin",
    stream.res.statusCode + " " + stream.res.headers["content-type"] + " " + stream.res.headers["access-control-allow-origin"]);
  const replayed = await waitFor(() => dataFrames(stream.state.buffer).some((m) => m.seq === 50));
  check(replayed && /retry:\s*\d+/.test(stream.state.buffer),
    "receiver: a new stream client gets retry and the newest message at once", JSON.stringify(stream.state.buffer.slice(0, 160)));

  // A new pose message is pushed to the open stream.
  const m2 = poseWith(51, [0.01, 0, -0.2], 5, 0, 0);
  const post2 = await fetch(base + "/t744/pose", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(m2)
  });
  const pushed2 = await waitFor(() => dataFrames(stream.state.buffer).some((m) => m.seq === 51));
  check(post2.status === 200 && pushed2,
    "receiver: a new pose message is pushed to the open stream", "buffer=" + JSON.stringify(stream.state.buffer.slice(-160)));

  // A non-locked (held) message is pushed too, with pose null.
  const m3 = noLockMsg(52, "held", false, "5");
  await fetch(base + "/t744/pose", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(m3)
  });
  const pushed3 = await waitFor(() => dataFrames(stream.state.buffer).some((m) => m.seq === 52));
  const frame3 = dataFrames(stream.state.buffer).find((m) => m.seq === 52);
  check(pushed3 && frame3 && frame3.pose === null && frame3.lock.state === "held",
    "receiver: a held message reaches the stream with pose null");

  // A refused message never reaches the stream.
  const before = dataFrames(stream.state.buffer).length;
  const bad = await fetch(base + "/t744/pose", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.assign({}, lockedMsg(53), { pose: null }))
  });
  await new Promise((r) => setTimeout(r, 80));
  check(bad.status === 422 && dataFrames(stream.state.buffer).length === before,
    "receiver: a refused message is not pushed to the stream", bad.status + " frames " + dataFrames(stream.state.buffer).length);

  // Health shows the open stream.
  const health = await (await fetch(base + "/health")).json();
  check(health.streams === 1, "receiver: /health reports one open stream", JSON.stringify(health));

  // The viewer's polling client reads the newest message from this receiver.
  const pollSeen = [];
  const pollLink = new PoseLink({
    url: base,
    EventSource: null,
    fetch: (u, init) => fetch(u, init),
    onMessage: (m) => pollSeen.push(m),
    pollMs: 25
  });
  pollLink.start();
  const got = await waitFor(() => pollSeen.length > 0, 1500);
  check(got && pollSeen[pollSeen.length - 1].seq === 52 && pollLink.state().status === "live" && pollLink.state().transport === "poll",
    "link: polling against the real receiver delivers the newest message",
    "seen=" + pollSeen.map((m) => m.seq).join(",") + " state=" + JSON.stringify(pollLink.state()));
  pollLink.stop();

  stream.close();
  await new Promise((r) => setTimeout(r, 80));
  const health2 = await (await fetch(base + "/health")).json();
  check(health2.streams === 0, "receiver: a closed stream client is removed from /health", JSON.stringify(health2));

  await receiver.close();
}

// =====================================================================
// D. Browser-style load and page wiring
// =====================================================================
{
  function loadAsBrowserScript(absPath) {
    const code = fs.readFileSync(absPath, "utf8");
    const sandbox = { console: console };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(code, sandbox, { filename: absPath });
    return sandbox;
  }
  const viewBox = loadAsBrowserScript(viewerFile("pose-view.js"));
  check(viewBox.PoseView && typeof viewBox.PoseView.cameraFromMessage === "function" &&
        typeof viewBox.PoseView.renderScene === "function",
    "browser load: viewer/pose-view.js sets globalThis.PoseView", typeof viewBox.PoseView);
  const linkBox = loadAsBrowserScript(viewerFile("link.js"));
  check(linkBox.PoseLink && typeof linkBox.PoseLink === "function" &&
        typeof linkBox.PoseLink.endpoints === "function" && typeof linkBox.PoseLink.createSseParser === "function",
    "browser load: viewer/link.js sets globalThis.PoseLink", typeof linkBox.PoseLink);

  const html = fs.readFileSync(viewerFile("index.html"), "utf8");
  const app = fs.readFileSync(viewerFile("app.js"), "utf8");
  const scriptOrder = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]);
  const orderOk = scriptOrder.indexOf("pose-view.js") >= 0 &&
    scriptOrder.indexOf("pose-view.js") < scriptOrder.indexOf("app.js") &&
    scriptOrder.indexOf("link.js") >= 0 && scriptOrder.indexOf("link.js") < scriptOrder.indexOf("app.js");
  check(orderOk, "page: viewer/index.html loads pose-view.js and link.js before app.js", scriptOrder.join(", "));
  const ids = [...app.matchAll(/getElementById\("([^"]+)"\)/g)].map((m) => m[1]);
  const missing = ids.filter((id) => !new RegExp("id=\"" + id + "\"").test(html));
  check(ids.length > 5 && missing.length === 0,
    "page: every element id used by viewer/app.js exists in viewer/index.html", "missing: " + missing.join(", "));
  check(/<canvas/i.test(html) && /receiver/i.test(html), "page: viewer/index.html has a canvas and a receiver URL field");
}

(async () => {
  await linkTests();
  await receiverSseTests();
  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.log("FAIL  test run crashed :: " + (err && err.stack ? err.stack : String(err)));
  console.log("\n" + passed + " passed, " + (failed + 1) + " failed");
  process.exit(1);
});
