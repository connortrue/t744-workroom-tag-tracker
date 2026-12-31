/*
 * T-744 step 1 unit tests. Plain Node, no packages, no network.
 * Run: node tests/run-tests.cjs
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
const TagFinder = require(engineFile("tag-finder.js"));
const LockTracker = require(engineFile("lock.js")).LockTracker;

let passed = 0;
let failed = 0;

function check(cond, name, detail) {
  if (cond) {
    passed++;
    console.log("PASS  " + name);
  } else {
    failed++;
    console.log("FAIL  " + name + (detail ? " :: " + detail : ""));
  }
}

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

/**
 * Draw the square tag in code with the T-384/T-406 print layout:
 * 10% blue border, white inside, 4 corner boxes, centre dot, 4-bit mid-edge
 * code cells at [top, right, bottom, left]. Supports rotation and scale.
 */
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
      // Inverse rotate into tag space.
      const u = (dx * cos + dy * sin) / side + 0.5;
      const v = (-dx * sin + dy * cos) / side + 0.5;
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;

      let colour = WHITE;
      // Outer border.
      if (u <= border || u >= 1 - border || v <= border || v >= 1 - border) {
        colour = BLUE;
      } else {
        // Four corner boxes.
        const nearX = (u >= boxStart && u <= boxEnd) || (u >= 1 - boxEnd && u <= 1 - boxStart);
        const nearY = (v >= boxStart && v <= boxEnd) || (v >= 1 - boxEnd && v <= 1 - boxStart);
        if (nearX && nearY) colour = BLUE;
        // Centre dot.
        const ddx = u - 0.5;
        const ddy = v - 0.5;
        if (ddx * ddx + ddy * ddy <= dotR * dotR) colour = BLUE;
        // Code cells.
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

function describe(result) {
  if (result.tags.length > 0) {
    return "found code=" + result.tags[0].code + " binary=" + result.tags[0].binary +
      " id=" + result.tags[0].tagId;
  }
  return "no tag; rejected=" + JSON.stringify(result.rejected.slice(0, 3));
}

// 1. Tag 5: 0101 (mid-left and mid-right marked).
{
  const data = tagFrame(480, 360, { cx: 240, cy: 180, side: 160, bits: [0, 1, 0, 1] });
  const res = TagFinder.detectTags(data, 480, 360);
  const tag = res.tags[0];
  check(res.tags.length === 1 && tag.code === "5" && tag.binary === "0101",
    "tag 5 image decodes 0101 and code 5", describe(res));
  check(tag && tag.tagId === TagFinder.tagIdentity("5"),
    "tag 5 identity uses the code", tag && tag.tagId);
  console.log("      " + describe(res));
}

// 2. Tag 6: 0110 (mid-right and mid-bottom marked).
{
  const data = tagFrame(480, 360, { cx: 240, cy: 180, side: 140, bits: [0, 1, 1, 0] });
  const res = TagFinder.detectTags(data, 480, 360);
  const tag = res.tags[0];
  check(res.tags.length === 1 && tag.code === "6" && tag.binary === "0110",
    "tag 6 image decodes 0110 and code 6", describe(res));
  check(tag && tag.tagId === TagFinder.tagIdentity("6"),
    "tag 6 identity uses the code", tag && tag.tagId);
  console.log("      " + describe(res));
}

// 3. Rotated copy of tag 5.
{
  const data = tagFrame(480, 360, {
    cx: 235, cy: 175, side: 150, angle: (23 * Math.PI) / 180, bits: [0, 1, 0, 1]
  });
  const res = TagFinder.detectTags(data, 480, 360);
  check(res.tags.length === 1 && res.tags[0].code === "5" && res.tags[0].binary === "0101",
    "tag 5 rotated 23 degrees still decodes 0101", describe(res));
  console.log("      " + describe(res));
}

// 4. Scaled copies of tag 6: small and large.
{
  const small = tagFrame(480, 360, { cx: 240, cy: 180, side: 76, bits: [0, 1, 1, 0] });
  const resSmall = TagFinder.detectTags(small, 480, 360);
  check(resSmall.tags.length === 1 && resSmall.tags[0].code === "6",
    "tag 6 scaled down to 76 px still decodes 6", describe(resSmall));
  console.log("      " + describe(resSmall));

  const large = tagFrame(480, 360, { cx: 240, cy: 180, side: 210, bits: [0, 1, 1, 0] });
  const resLarge = TagFinder.detectTags(large, 480, 360);
  check(resLarge.tags.length === 1 && resLarge.tags[0].code === "6",
    "tag 6 scaled up to 210 px still decodes 6", describe(resLarge));
  console.log("      " + describe(resLarge));
}

// 5. Non-tag image: a plain blue box and a white patch on the wood desk.
//    It contains the blue colour and white light, but no tag pattern or code.
{
  const w = 480;
  const h = 360;
  const data = makeFrame(w, h, WOOD);
  for (let y = 100; y < 250; y++) {
    for (let x = 130; x < 330; x++) {
      const isBorder = y < 115 || y >= 235 || x < 145 || x >= 315;
      setPixel(data, w, x, y, isBorder ? BLUE : WHITE);
    }
  }
  const res = TagFinder.detectTags(data, w, h);
  check(res.tags.length === 0, "plain blue-and-white non-tag image does not lock", describe(res));
  console.log("      " + describe(res));
}

// 6. Extra guard: blank square tag with code 0000 is rejected.
{
  const data = tagFrame(480, 360, { cx: 240, cy: 180, side: 160, bits: [0, 0, 0, 0] });
  const res = TagFinder.detectTags(data, 480, 360);
  check(res.tags.length === 0, "blank tag with code 0000 is rejected", describe(res));
  console.log("      " + describe(res));
}

// 7. Lock gate: needs 3 good frames, holds through a short miss, then clears.
{
  const w = 480;
  const h = 360;
  const data5 = tagFrame(w, h, { cx: 240, cy: 180, side: 160, bits: [0, 1, 0, 1] });
  const blank = makeFrame(w, h, WOOD);
  const tags5 = TagFinder.detectTags(data5, w, h).tags;
  const none = TagFinder.detectTags(blank, w, h).tags;
  const lock = new LockTracker({ minHits: 3, maxMisses: 2, holdMs: 700 });

  const r1 = lock.update(tags5, w, h, 1000);
  const r2 = lock.update(tags5, w, h, 1100);
  const r3 = lock.update(tags5, w, h, 1200);
  check(r1.state === "acquiring" && r2.state === "acquiring" && r3.state === "locked",
    "lock acquires after 3 steady frames", [r1.state, r2.state, r3.state].join(","));

  const h1 = lock.update(none, w, h, 1300);
  const h2 = lock.update(none, w, h, 1500);
  check(h1.locked && h1.held && h1.tag.code === "5" && h2.locked && h2.held,
    "lock holds for 700 ms across missed frames", [h1.state, h2.state].join(","));

  const gone = lock.update(none, w, h, 2100);
  check(!gone.locked && gone.state === "searching",
    "lock clears after the hold time expires", gone.state);

  const otherData = tagFrame(w, h, { cx: 240, cy: 180, side: 160, bits: [0, 1, 1, 0] });
  const tags6 = TagFinder.detectTags(otherData, w, h).tags;
  const switched = lock.update(tags6, w, h, 2300);
  check(switched.tag && switched.tag.code === "6" && switched.state === "acquiring",
    "a different code starts a new acquire, not an instant lock",
    switched.state + " code=" + (switched.tag && switched.tag.code));
}

console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed === 0 ? 0 : 1);
