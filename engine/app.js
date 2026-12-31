/* T-744 step 1: camera loop, overlay outline, decoded code and lock UI. */
(function () {
  "use strict";

  var video = document.getElementById("camera");
  var overlay = document.getElementById("overlay");
  var work = document.createElement("canvas");
  var ctx = overlay.getContext("2d");
  var workCtx = work.getContext("2d", { willReadFrequently: true });

  var statusPill = document.getElementById("statusPill");
  var codeValue = document.getElementById("codeValue");
  var codeBits = document.getElementById("codeBits");
  var tagIdEl = document.getElementById("tagId");
  var detailEl = document.getElementById("detail");
  var startBtn = document.getElementById("startBtn");
  var messageEl = document.getElementById("message");

  var stream = null;
  var running = false;
  var lastProcess = 0;
  var lastResult = null;
  var mapper = null;
  var lock = new LockTracker({ minHits: 3, maxMisses: 2, holdMs: 700 });

  // Limit the processed frame to keep plain JS fast on a phone.
  var MAX_PROCESS_SIDE = 480;
  var PROCESS_INTERVAL_MS = 90;

  function setMessage(text, isError) {
    messageEl.textContent = text || "";
    messageEl.className = "message" + (isError ? " error" : "");
    messageEl.hidden = !text;
  }

  function resizeOverlay() {
    var rect = overlay.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    overlay.width = Math.max(1, Math.round(rect.width * dpr));
    overlay.height = Math.max(1, Math.round(rect.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (lastResult) renderState(lastResult);
  }

  /** Map work-canvas pixel coordinates to overlay CSS pixels (object-fit: cover). */
  function makeMapper(videoW, videoH, workW, workH) {
    var rect = overlay.getBoundingClientRect();
    var cssW = rect.width;
    var cssH = rect.height;
    var scale = Math.max(cssW / videoW, cssH / videoH);
    var drawW = videoW * scale;
    var drawH = videoH * scale;
    var offsetX = (cssW - drawW) / 2;
    var offsetY = (cssH - drawH) / 2;
    return function (pt) {
      var vx = (pt[0] / workW) * videoW;
      var vy = (pt[1] / workH) * videoH;
      return [offsetX + vx * scale, offsetY + vy * scale];
    };
  }

  function setTextIfChanged(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  function renderState(state) {
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    var tag = state.tag;
    var locked = state.locked;
    var held = state.held;

    if (tag && mapper && tag.corners && tag.corners.length === 4) {
      var pts = tag.corners.map(mapper);
      var colour = locked ? (held ? "#ffd166" : "#39ff9c") : "#ffd166";
      ctx.save();
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fillStyle = colour === "#39ff9c" ? "rgba(57,255,156,0.12)" : "rgba(255,209,102,0.12)";
      ctx.fill();
      ctx.lineWidth = locked ? 4 : 3;
      ctx.strokeStyle = colour;
      ctx.stroke();

      // Corner ticks.
      ctx.lineWidth = 2;
      for (var c = 0; c < pts.length; c++) {
        ctx.beginPath();
        ctx.arc(pts[c][0], pts[c][1], locked ? 6 : 4, 0, Math.PI * 2);
        ctx.fillStyle = colour;
        ctx.fill();
      }

      // Code label near the tag's top-left corner.
      var label = "CODE " + tag.code + "  " + tag.binary;
      ctx.font = "700 15px ui-monospace, SFMono-Regular, Menlo, monospace";
      var metrics = ctx.measureText(label);
      var lx = Math.max(8, Math.min(pts[0][0], overlay.clientWidth - metrics.width - 20));
      var ly = Math.max(26, pts[0][1] - 14);
      ctx.fillStyle = "rgba(6,12,16,0.86)";
      ctx.fillRect(lx - 7, ly - 16, metrics.width + 14, 24);
      ctx.fillStyle = colour;
      ctx.fillText(label, lx, ly + 1);
      ctx.restore();
    }

    var text;
    if (locked) {
      text = held ? "HOLD · " + tag.code : "LOCKED · " + tag.code;
      statusPill.className = "pill locked" + (held ? " held" : "");
    } else if (state.state === "acquiring") {
      text = "TAG SEEN · HOLD STEADY";
      statusPill.className = "pill acquiring";
    } else {
      text = "SEARCHING";
      statusPill.className = "pill";
    }
    setTextIfChanged(statusPill, text);

    if (tag) {
      codeValue.textContent = tag.code;
      codeBits.textContent = tag.binary;
      tagIdEl.textContent = tag.tagId;
      var extra = Math.round(tag.widthPx) + " px side";
      if (held) extra += " · held for a moment";
      else if (!locked) extra += " · locking " + state.hits + "/" + lock.minHits;
      detailEl.textContent = extra;
    } else if (state.state === "searching") {
      codeValue.textContent = "–";
      codeBits.textContent = "----";
      tagIdEl.textContent = "no tag";
      detailEl.textContent = "Point the back camera at the workroom square tag";
    }
  }

  function processFrame(now) {
    if (!running || video.readyState < 2) return;
    if (now - lastProcess < PROCESS_INTERVAL_MS) return;
    lastProcess = now;
    var vw = video.videoWidth;
    var vh = video.videoHeight;
    if (!vw || !vh) return;

    var scale = Math.min(1, MAX_PROCESS_SIDE / Math.max(vw, vh));
    var ww = Math.max(16, Math.round(vw * scale));
    var wh = Math.max(16, Math.round(vh * scale));
    if (work.width !== ww || work.height !== wh) {
      work.width = ww;
      work.height = wh;
    }
    workCtx.drawImage(video, 0, 0, ww, wh);
    var imageData = workCtx.getImageData(0, 0, ww, wh);
    var result;
    try {
      result = TagFinder.detectTags(imageData.data, ww, wh);
    } catch (err) {
      setMessage("Detector error: " + (err && err.message ? err.message : String(err)), true);
      return;
    }
    mapper = makeMapper(vw, vh, ww, wh);
    var state = lock.update(result.tags, ww, wh, now);
    lastResult = state;
    renderState(state);
  }

  function loop(now) {
    if (!running) return;
    processFrame(now);
    requestAnimationFrame(loop);
  }

  async function startCamera() {
    setMessage("");
    if (!window.isSecureContext) {
      setMessage("Camera needs HTTPS. Open the https:// link on the phone.", true);
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setMessage("This browser has no camera API. Open the page in Chrome on Android over HTTPS.", true);
      return;
    }
    startBtn.disabled = true;
    setMessage("Opening the back camera…");
    try {
      if (stream) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        stream = null;
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 720 }
        }
      });
      video.srcObject = stream;
      video.setAttribute("playsinline", "");
      video.muted = true;
      await video.play();
      running = true;
      lock.reset();
      lastResult = null;
      startBtn.hidden = true;
      resizeOverlay();
      setMessage("Camera is on. Hold the blue square tag in view.", false);
      requestAnimationFrame(loop);
    } catch (err) {
      var name = err && err.name ? err.name : "Error";
      var text = err && err.message ? err.message : String(err);
      if (name === "NotAllowedError" || name === "SecurityError") {
        setMessage("Camera permission was blocked. Allow camera for this site, then tap Start camera.", true);
      } else if (name === "NotFoundError" || name === "OverconstrainedError") {
        setMessage("No back camera was found. Tap Start camera to try again.", true);
      } else {
        setMessage("Could not start camera (" + name + "): " + text, true);
      }
      startBtn.disabled = false;
    }
  }

  startBtn.addEventListener("click", startCamera);
  window.addEventListener("resize", resizeOverlay);
  window.addEventListener("orientationchange", function () { setTimeout(resizeOverlay, 150); });
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      running = false;
    } else if (stream) {
      running = true;
      requestAnimationFrame(loop);
    }
  });

  resizeOverlay();
  // Try to open the camera immediately; the button stays as the manual retry.
  if (window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    startCamera();
  } else {
    setMessage("Camera needs HTTPS. Open the https:// link on the phone.", true);
  }
})();
