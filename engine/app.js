/* T-744: camera loop, overlay outline, decoded code, lock UI, pose and pose stream. */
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
  var poseDist = document.getElementById("poseDist");
  var posePos = document.getElementById("posePos");
  var poseAng = document.getElementById("poseAng");
  var poseConf = document.getElementById("poseConf");
  var receiverInput = document.getElementById("receiverUrl");
  var sendStatus = document.getElementById("sendStatus");

  var stream = null;
  var running = false;
  var lastProcess = 0;
  var lastResult = null;
  var lastPose = null;
  var mapper = null;
  var lock = new LockTracker({ minHits: 3, maxMisses: 2, holdMs: 700 });

  // Limit the processed frame to keep plain JS fast on a phone.
  var MAX_PROCESS_SIDE = 480;
  var PROCESS_INTERVAL_MS = 90;

  // Pose settings: 63 mm tag side (T-406 square inner card tag) and an assumed
  // field of view over the long frame side (the browser reports no focal
  // length for getUserMedia). ?fov=68 changes the assumed degrees.
  var TAG_SIDE_M = 0.063;
  var fovDeg = 65;
  var seq = 0;
  var lastSentPose = false;
  var sender = new PoseSender({ url: "" });

  function queryParam(name) {
    try {
      var params = new URLSearchParams(window.location.search);
      return params.get(name);
    } catch (err) {
      return null;
    }
  }

  var fovParam = parseFloat(queryParam("fov"));
  if (fovParam > 20 && fovParam < 120) fovDeg = fovParam;

  function normalizeReceiverUrl(raw) {
    var text = String(raw || "").trim();
    if (text === "") return "";
    if (!/^https?:\/\//i.test(text)) text = "https://" + text;
    try {
      var parsed = new URL(text);
      if (parsed.pathname === "" || parsed.pathname === "/") {
        parsed.pathname = "/t744/pose";
      }
      return parsed.toString();
    } catch (err) {
      return text;
    }
  }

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

  function signed(v, digits) {
    var text = Number(v).toFixed(digits);
    return v >= 0 ? "+" + text : text;
  }

  function renderPose(state) {
    var p = lastPose && lastPose.ok && state.state === "locked" ? lastPose.pose : null;
    if (p) {
      poseDist.textContent = p.distance_m.toFixed(2) + " m";
      posePos.textContent = signed(p.position_m.x, 3) + " " + signed(p.position_m.y, 3) + " " + signed(p.position_m.z, 3);
      poseAng.textContent = Math.round(p.orientation_deg.yaw) + "° " + Math.round(p.orientation_deg.pitch) + "° " + Math.round(p.orientation_deg.roll) + "°";
      poseConf.textContent = Math.round(lastPose.confidence * 100) + "%";
    } else {
      poseDist.textContent = "–";
      posePos.textContent = "–";
      poseAng.textContent = "–";
      poseConf.textContent = state.locked && lastPose && !lastPose.ok ? "no pose" : "–";
    }
  }

  function renderSendStatus() {
    var text;
    var isError = false;
    var url = sender.url;
    if (!url) {
      text = "Not sending · enter a receiver URL";
    } else if (window.isSecureContext && /^http:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(url)) {
      text = "Not sending · this https page needs an https:// receiver";
      isError = true;
    } else if (sender.lastError) {
      text = "Send error: " + sender.lastError + " · " + sender.sent + " sent";
      isError = true;
    } else if (sender.sent > 0) {
      text = "Sending · " + sender.sent + " sent" + (lastSentPose ? " · pose" : " · status only");
    } else {
      text = "Sending · waiting for the first frame";
    }
    setTextIfChanged(sendStatus, text);
    sendStatus.className = "send-status" + (isError ? " error" : (sender.sent > 0 && !sender.lastError && url ? " ok" : ""));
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
      setTextIfChanged(codeValue, tag.code);
      setTextIfChanged(codeBits, tag.binary);
      setTextIfChanged(tagIdEl, tag.tagId);
      var extra = Math.round(tag.widthPx) + " px side";
      if (held) extra += " · held for a moment";
      else if (!locked) extra += " · locking " + state.hits + "/" + lock.minHits;
      setTextIfChanged(detailEl, extra);
    } else if (state.state === "searching") {
      setTextIfChanged(codeValue, "–");
      setTextIfChanged(codeBits, "----");
      setTextIfChanged(tagIdEl, "no tag");
      setTextIfChanged(detailEl, "Point the back camera at the workroom square tag");
    }
    renderPose(state);
    renderSendStatus();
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

    // Pose only from a locked tag. The stream message keeps pose null in every
    // other lock state, so no pose numbers go out unless the lock is steady.
    lastPose = null;
    if (state.state === "locked" && state.locked && state.tag) {
      try {
        lastPose = TagPose.poseFromTag(state.tag, ww, wh, { fovDeg: fovDeg, sideM: TAG_SIDE_M });
      } catch (err) {
        lastPose = { ok: false, reason: "pose error: " + (err && err.message ? err.message : String(err)), pose: null, confidence: 0 };
      }
    }
    seq++;
    var msg = PoseStream.buildMessage({
      state: state,
      pose: lastPose,
      camera: { width: ww, height: wh, fovDeg: fovDeg, focalSource: "assumed" },
      sideM: TAG_SIDE_M,
      seq: seq,
      nowMs: Date.now()
    });
    lastSentPose = !!(msg.pose && msg.lock.locked);
    if (sender.url) {
      sender.send(msg).then(renderSendStatus);
    }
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
      lastPose = null;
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

  function applyReceiverUrl(raw, save) {
    var url = normalizeReceiverUrl(raw);
    sender.setUrl(url);
    if (save) {
      try {
        if (url) window.localStorage.setItem("t744.receiverUrl", url);
        else window.localStorage.removeItem("t744.receiverUrl");
      } catch (err) { /* private mode: keep the URL for this page only */ }
    }
    if (url && receiverInput.value !== url) receiverInput.value = url;
    renderSendStatus();
  }

  receiverInput.addEventListener("change", function () { applyReceiverUrl(receiverInput.value, true); });
  receiverInput.addEventListener("blur", function () { applyReceiverUrl(receiverInput.value, true); });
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

  // Receiver URL: ?recv= wins, then the last URL saved on this phone.
  var initialRecv = queryParam("recv");
  if (!initialRecv) {
    try { initialRecv = window.localStorage.getItem("t744.receiverUrl") || ""; } catch (err) { initialRecv = ""; }
  }
  if (initialRecv) applyReceiverUrl(initialRecv, false);

  resizeOverlay();
  renderSendStatus();
  // Try to open the camera immediately; the button stays as the manual retry.
  if (window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    startCamera();
  } else {
    setMessage("Camera needs HTTPS. Open the https:// link on the phone.", true);
  }
})();
