/*
 * T-744 step 2: pose stream message and HTTP sender.
 *
 * One small JSON message per processed camera frame (about 11 per second in
 * the page). The lock gate lives in buildMessage: pose numbers are included
 * only when the lock state is "locked" (3 or more steady frames, same code)
 * and the pose solved. Every other state sends the same envelope with
 * "pose": null and confidence 0, so the receiver keeps the lock state and
 * never sees a pose number without a steady lock.
 *
 * Transport: HTTP POST with Content-Type: application/json to one receiver
 * URL. See receiver/README.md for the message fields and the receiver stub.
 *
 * Works in the browser (globalThis.PoseStream, globalThis.PoseSender) and in
 * Node (module.exports).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.PoseStream = api.PoseStream;
    root.PoseSender = api.HttpSender;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var VERSION = 1;
  var TYPE = "t744.pose";

  function finiteOr(value, fallback) {
    return (typeof value === "number" && isFinite(value)) ? value : fallback;
  }

  /** Focal in pixels from the field of view over the long frame side. */
  function focalFromFov(fovDeg, width, height) {
    if (!(fovDeg > 0) || !(width > 0) || !(height > 0)) return 0;
    return (Math.max(width, height) * 0.5) / Math.tan((fovDeg * Math.PI / 180) * 0.5);
  }

  /**
   * Build one stream message.
   * input = {
   *   state: result of LockTracker.update (state, tag, hits, locked),
   *   pose: result of TagPose.poseFromTag or null,
   *   camera: { width, height, fovDeg },
   *   sideM: tag side in metres,
   *   seq: whole number that counts up per frame,
   *   nowMs: epoch milliseconds
   * }
   */
  function buildMessage(input) {
    input = input || {};
    var st = input.state || {};
    var tag = st.tag || null;
    var locked = st.state === "locked" && st.locked === true && !!tag && !!tag.code;
    var poseResult = input.pose || null;
    var poseOk = locked && poseResult && poseResult.ok === true && poseResult.pose;
    var p = poseOk ? poseResult.pose : null;
    var camera = input.camera || {};
    var camW = finiteOr(camera.width, 0);
    var camH = finiteOr(camera.height, 0);
    var camFov = finiteOr(camera.fovDeg, 0);
    var camFocal = finiteOr(camera.focalPx, 0);
    if (!(camFocal > 0)) camFocal = focalFromFov(camFov, camW, camH);

    var out = {
      v: VERSION,
      type: TYPE,
      seq: finiteOr(input.seq, 0),
      t_ms: finiteOr(input.nowMs, 0),
      lock: {
        state: String(st.state || "searching"),
        locked: locked,
        steady: locked,
        hits: finiteOr(st.hits, 0)
      },
      tag: tag && tag.code ? {
        code: String(tag.code),
        binary: String(tag.binary || ""),
        id: String(tag.tagId || ""),
        side_m: finiteOr(input.sideM, 0.063)
      } : null,
      pose: poseOk ? {
        method: p.method,
        frame: p.frame,
        position_m: {
          x: finiteOr(p.position_m && p.position_m.x, 0),
          y: finiteOr(p.position_m && p.position_m.y, 0),
          z: finiteOr(p.position_m && p.position_m.z, 0)
        },
        distance_m: finiteOr(p.distance_m, 0),
        orientation_deg: {
          yaw: finiteOr(p.orientation_deg && p.orientation_deg.yaw, 0),
          pitch: finiteOr(p.orientation_deg && p.orientation_deg.pitch, 0),
          roll: finiteOr(p.orientation_deg && p.orientation_deg.roll, 0)
        },
        rotation: Array.isArray(p.rotation) ? p.rotation.slice(0, 9) : [],
        reprojection_rms_px: finiteOr(p.reprojection_rms_px, 0)
      } : null,
      confidence: poseOk ? finiteOr(poseResult.confidence, 0) : 0,
      camera: {
        width_px: camW,
        height_px: camH,
        focal_px: camFocal,
        fov_deg: camFov,
        focal_source: String(camera.focalSource || (finiteOr(camera.focalPx, 0) > 0 ? "given" : "assumed"))
      }
    };
    if (locked && !poseOk) {
      out.pose_reason = String((poseResult && poseResult.reason) || "pose not solved");
    }
    return out;
  }

  /**
   * One HTTP POST per message. If a POST is still in flight the next message
   * is skipped (the newest pose is always the useful one). Never throws.
   */
  function HttpSender(options) {
    options = options || {};
    this.url = String(options.url || "").trim();
    this.fetchImpl = options.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    this.inFlight = false;
    this.sent = 0;
    this.failed = 0;
    this.skipped = 0;
    this.lastError = "";
    this.lastOkMs = 0;
  }

  HttpSender.prototype.setUrl = function (url) {
    this.url = String(url || "").trim();
    this.lastError = "";
  };

  HttpSender.prototype.send = function (message) {
    var self = this;
    if (!this.url) {
      this.skipped++;
      return Promise.resolve({ ok: false, skipped: true, reason: "no receiver URL" });
    }
    if (this.inFlight) {
      this.skipped++;
      return Promise.resolve({ ok: false, skipped: true, reason: "busy" });
    }
    if (!this.fetchImpl) {
      this.failed++;
      this.lastError = "no fetch in this browser";
      return Promise.resolve({ ok: false, error: this.lastError });
    }
    this.inFlight = true;
    var request;
    try {
      request = this.fetchImpl(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(message),
        mode: "cors",
        cache: "no-store",
        credentials: "omit"
      });
    } catch (err) {
      this.inFlight = false;
      this.failed++;
      this.lastError = err && err.message ? err.message : String(err);
      return Promise.resolve({ ok: false, error: this.lastError });
    }
    return Promise.resolve(request).then(function (res) {
      if (!res || !res.ok) {
        throw new Error("receiver answered " + (res && res.status !== undefined ? res.status : "nothing"));
      }
      self.sent++;
      self.lastError = "";
      self.lastOkMs = Date.now();
      self.inFlight = false;
      return { ok: true };
    }).catch(function (err) {
      self.failed++;
      self.lastError = err && err.message ? err.message : String(err);
      self.inFlight = false;
      return { ok: false, error: self.lastError };
    });
  };

  return {
    VERSION: VERSION,
    TYPE: TYPE,
    buildMessage: buildMessage,
    HttpSender: HttpSender
  };
});
