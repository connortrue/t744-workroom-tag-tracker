/* T-744 step 3: workroom viewer page. Reads the phone pose stream and moves the scene camera. */
(function () {
  "use strict";

  var canvas = document.getElementById("view");
  var ctx = canvas.getContext("2d");
  var statusPill = document.getElementById("statusPill");
  var messageEl = document.getElementById("message");
  var receiverInput = document.getElementById("receiverUrl");
  var connectBtn = document.getElementById("connectBtn");
  var linkStatus = document.getElementById("linkStatus");
  var phoneHint = document.getElementById("phoneHint");
  var lockStateEl = document.getElementById("lockState");
  var seqVal = document.getElementById("seqVal");
  var poseDist = document.getElementById("poseDist");
  var posePos = document.getElementById("posePos");
  var poseAng = document.getElementById("poseAng");
  var poseConf = document.getElementById("poseConf");
  var ageVal = document.getElementById("ageVal");
  var rateVal = document.getElementById("rateVal");

  var scene = PoseView.makeScene();
  var fovDeg = PoseView.DEFAULT_FOV_DEG;
  var viewW = 1;
  var viewH = 1;
  var dpr = 1;

  var lastMsg = null;
  var lastPoseMsg = null;
  var lastCamera = null;
  var messageTimes = [];
  var lastUiAt = 0;

  function queryParam(name) {
    try {
      return new URLSearchParams(window.location.search).get(name);
    } catch (err) {
      return null;
    }
  }

  var fovParam = parseFloat(queryParam("fov"));
  if (fovParam > 20 && fovParam < 120) fovDeg = fovParam;

  function setMessage(text, isError) {
    messageEl.textContent = text || "";
    messageEl.className = "message" + (isError ? " error" : "");
    messageEl.hidden = !text;
  }

  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  function resize() {
    var rect = canvas.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    viewW = Math.max(1, rect.width);
    viewH = Math.max(1, rect.height);
    canvas.width = Math.max(1, Math.round(viewW * dpr));
    canvas.height = Math.max(1, Math.round(viewH * dpr));
  }

  var link = new PoseLink({
    url: "",
    onMessage: onMessage,
    onStatus: function () { updateUi(); }
  });

  function onMessage(msg) {
    lastMsg = msg;
    messageTimes.push(Date.now());
    var cutoff = Date.now() - 1000;
    while (messageTimes.length && messageTimes[0] < cutoff) messageTimes.shift();

    // Only a locked, steady message moves the camera. Every other message
    // leaves the last view frozen and blanks the pose numbers.
    var cam = PoseView.cameraFromMessage(msg);
    if (cam) {
      lastCamera = cam;
      lastPoseMsg = msg;
    }
    updateUi();
  }

  function transportLabel(st) {
    if (!st.transport || st.transport === "none") return "Live";
    return "Live over " + st.transport.toUpperCase();
  }

  function updateStatus() {
    var st = link.state();
    var stale = st.status === "live" && link.isStale(Date.now());
    var text;
    var cls = "pill";
    if (st.status === "idle") {
      text = "NO LINK";
    } else if (st.status === "connecting") {
      text = "CONNECTING";
    } else if (st.status === "waiting") {
      text = "WAITING FOR PHONE";
      cls = "pill warn";
    } else if (st.status === "offline") {
      text = "RECEIVER OFFLINE";
      cls = "pill error";
    } else if (stale) {
      text = "LIVE · STALE";
      cls = "pill warn";
    } else if (st.hasPose) {
      text = "LIVE · LOCKED " + (lastMsg && lastMsg.tag ? lastMsg.tag.code : "");
      cls = "pill live";
    } else if (st.locked) {
      text = "LIVE · HOLD";
      cls = "pill warn";
    } else {
      text = "LIVE · NO LOCK";
      cls = "pill warn";
    }
    setText(statusPill, text);
    if (statusPill.className !== cls) statusPill.className = cls;

    var line;
    var lineCls = "";
    if (st.status === "idle") {
      line = "Not connected · enter the receiver URL (the same one the phone posts to)";
    } else if (st.status === "connecting") {
      line = "Connecting to " + st.endpoints.base + " over SSE…";
    } else if (st.status === "waiting") {
      line = "Connected to " + st.endpoints.base + " · no message from the phone yet";
      lineCls = " warn";
    } else if (st.status === "offline") {
      line = "Receiver offline (" + (st.lastError || "no answer") + ") · retrying " + st.endpoints.base;
      lineCls = " error";
    } else if (stale) {
      line = transportLabel(st) + " · no message for more than a second";
      lineCls = " warn";
    } else {
      line = transportLabel(st) + " · " + st.received + " messages";
      lineCls = " ok";
    }
    setText(linkStatus, line);
    if (linkStatus.className !== "link-status" + lineCls) linkStatus.className = "link-status" + lineCls;

    if (st.endpoints) {
      setText(phoneHint, "Receiver base: " + st.endpoints.base + " · type this on the phone tracker page.");
    } else {
      setText(phoneHint, "Phone: open the tracker page and enter the same receiver URL.");
    }
  }

  function updateUi() {
    lastUiAt = Date.now();
    var st = link.state();
    updateStatus();

    if (lastMsg) {
      var lockText;
      var tagCode = lastMsg.tag && lastMsg.tag.code ? lastMsg.tag.code : "";
      if (st.hasPose) lockText = "LOCKED" + (tagCode ? " · " + tagCode : "");
      else lockText = String(lastMsg.lock.state || "?").toUpperCase() + (tagCode ? " · " + tagCode : "");
      setText(lockStateEl, lockText);
      setText(seqVal, lastMsg.seq !== undefined ? String(lastMsg.seq) : "–");
    } else {
      setText(lockStateEl, "–");
      setText(seqVal, "–");
    }

    var formatted = lastPoseMsg && st.hasPose ? PoseView.formatPose(lastPoseMsg) : null;
    if (formatted) {
      setText(poseDist, formatted.distance);
      setText(posePos, formatted.position);
      setText(poseAng, formatted.angles);
      setText(poseConf, formatted.confidence);
    } else {
      setText(poseDist, "–");
      setText(posePos, "–");
      setText(poseAng, "–");
      setText(poseConf, formatted ? formatted.confidence : "–");
    }

    if (st.lastAt) {
      setText(ageVal, Math.max(0, Date.now() - st.lastAt) + " ms");
    } else {
      setText(ageVal, "–");
    }

    var cutoff = Date.now() - 1000;
    while (messageTimes.length && messageTimes[0] < cutoff) messageTimes.shift();
    setText(rateVal, st.status === "live" ? messageTimes.length + " /s" : "–");
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    PoseView.renderScene(ctx, lastCamera, { width: viewW, height: viewH, fovDeg: fovDeg }, scene);
  }

  function frame() {
    draw();
    // Age and stale state change without a new message.
    if (Date.now() - lastUiAt > 250) updateUi();
    requestAnimationFrame(frame);
  }

  function connect(raw, save) {
    var text = String(raw || "").trim();
    var eps = PoseLink.endpoints(text);
    if (!eps) {
      setMessage("Enter the receiver URL, for example https://your-pc.your-tailnet.ts.net", true);
      return;
    }
    setMessage("");
    link.setUrl(text);
    if (save) {
      try { window.localStorage.setItem("t744.viewer.receiverUrl", text); } catch (err) { /* private mode */ }
    }
    if (receiverInput.value !== text) receiverInput.value = text;
    link.start();
    updateUi();
  }

  connectBtn.addEventListener("click", function () { connect(receiverInput.value, true); });
  receiverInput.addEventListener("keydown", function (ev) {
    if (ev.key === "Enter") {
      ev.preventDefault();
      connect(receiverInput.value, true);
    }
  });
  window.addEventListener("resize", resize);
  window.addEventListener("orientationchange", function () { setTimeout(resize, 150); });

  // Receiver URL: ?recv= wins, then the last URL saved on this PC.
  var initialRecv = queryParam("recv");
  if (!initialRecv) {
    try { initialRecv = window.localStorage.getItem("t744.viewer.receiverUrl") || ""; } catch (err) { initialRecv = ""; }
  }
  resize();
  if (initialRecv) {
    receiverInput.value = initialRecv;
    connect(initialRecv, false);
  } else {
    updateUi();
  }
  requestAnimationFrame(frame);

  // Small dev hook for the browser check: feed stream messages without a phone.
  window.T744Viewer = {
    link: link,
    connect: connect,
    handleMessage: function (msg) { return link.handleMessage(msg); },
    state: function () {
      return {
        link: link.state(),
        camera: lastCamera,
        lastPoseSeq: lastPoseMsg ? lastPoseMsg.seq : null,
        hasCamera: !!lastCamera
      };
    }
  };
})();
