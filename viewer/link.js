/*
 * T-744 step 3: engine-side link to the pose receiver.
 *
 * The viewer page is static (GitHub Pages, HTTPS). It reads the phone pose
 * stream from the receiver that also takes the phone's POSTs:
 *
 *   GET /t744/stream   Server-Sent Events, one "data: <message>" per message
 *   GET /t744/latest   newest message as JSON (polling fallback)
 *
 * The link opens SSE first (EventSource). If SSE fails or is not available
 * it falls back to polling /t744/latest. Every message is checked: version 1,
 * type t744.pose, numeric seq. A message with a sequence number already seen
 * is dropped. "locked" and "hasPose" are true only when the message itself
 * says the lock is locked and steady and carries pose numbers; a pose without
 * a locked flag never counts.
 *
 * Plain JavaScript, no library. Works in the browser (globalThis.PoseLink)
 * and in Node (module.exports).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.PoseLink = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /**
   * Turn what the user typed into receiver endpoints. Accepts a bare host,
   * a full host URL, or a full /t744/pose URL. Returns null for empty text.
   */
  function endpoints(raw) {
    var text = String(raw || "").trim();
    if (!text) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = "https://" + text;
    var parsed;
    try {
      parsed = new URL(text);
    } catch (err) {
      return null;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    var base = parsed.origin;
    return {
      base: base,
      pose: base + "/t744/pose",
      latest: base + "/t744/latest",
      stream: base + "/t744/stream"
    };
  }

  /** Parse complete SSE text into the list of data payloads. */
  function parseSseText(text) {
    var out = [];
    var dataLines = [];
    var lines = String(text || "").split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (line === "") {
        if (dataLines.length) {
          out.push(dataLines.join("\n"));
          dataLines = [];
        }
        continue;
      }
      if (line.charAt(0) === ":") continue;
      var idx = line.indexOf(":");
      var field = idx < 0 ? line : line.slice(0, idx);
      var value = idx < 0 ? "" : line.slice(idx + 1);
      if (value.charAt(0) === " ") value = value.slice(1);
      if (field === "data") dataLines.push(value);
    }
    return out;
  }

  /** Incremental SSE parser: push(textChunk) calls onData(payload) per event. */
  function createSseParser(onData) {
    var buffer = "";
    var dataLines = [];
    function handleLine(line) {
      if (line === "") {
        if (dataLines.length) {
          var payload = dataLines.join("\n");
          dataLines = [];
          onData(payload);
        }
        return;
      }
      if (line.charAt(0) === ":") return;
      var idx = line.indexOf(":");
      var field = idx < 0 ? line : line.slice(0, idx);
      var value = idx < 0 ? "" : line.slice(idx + 1);
      if (value.charAt(0) === " ") value = value.slice(1);
      if (field === "data") dataLines.push(value);
    }
    return {
      push: function (chunk) {
        buffer += String(chunk);
        var parts = buffer.split("\n");
        buffer = parts.pop();
        for (var i = 0; i < parts.length; i++) {
          var line = parts[i];
          if (line.length > 0 && line.charAt(line.length - 1) === "\r") line = line.slice(0, -1);
          handleLine(line);
        }
      }
    };
  }

  /**
   * PoseLink(options):
   *   url          receiver URL (bare host, host URL or /t744/pose URL)
   *   fetch        fetch function (default global fetch)
   *   EventSource  EventSource class (default global EventSource, null = no SSE)
   *   onMessage    called with each accepted message
   *   onStatus     called with state() after every change
   *   pollMs       polling interval when SSE is not usable (default 100 ms)
   *   staleMs      a message older than this is stale (default 1500 ms)
   */
  function PoseLink(options) {
    options = options || {};
    this.fetchImpl = options.fetch !== undefined
      ? options.fetch
      : (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    this.EventSourceImpl = options.EventSource !== undefined
      ? options.EventSource
      : (typeof EventSource === "function" ? EventSource : null);
    this.onMessage = typeof options.onMessage === "function" ? options.onMessage : function () {};
    this.onStatus = typeof options.onStatus === "function" ? options.onStatus : function () {};
    this.pollMs = options.pollMs > 0 ? options.pollMs : 100;
    this.staleMs = options.staleMs > 0 ? options.staleMs : 1500;

    this.endpoints = null;
    this._es = null;
    this._timer = null;
    this._stopped = true;
    this._inFlight = false;

    this._seq = -Infinity;
    this._received = 0;
    this._lastMsg = null;
    this._lastAt = 0;
    this._status = "idle";
    this._transport = "none";
    this._lastError = "";

    this.setUrl(options.url || "");
  }

  PoseLink.prototype.setUrl = function (raw) {
    this.endpoints = endpoints(raw);
    if (!this.endpoints) {
      this._status = "idle";
      this._transport = "none";
    }
  };

  PoseLink.prototype.state = function () {
    var msg = this._lastMsg;
    var locked = !!(msg && msg.lock && msg.lock.locked === true);
    var hasPose = !!(locked && msg.lock.steady === true && msg.pose && typeof msg.pose === "object");
    return {
      status: this._status,
      transport: this._transport,
      seq: this._received > 0 ? this._seq : null,
      received: this._received,
      locked: locked,
      hasPose: hasPose,
      lastAt: this._lastAt,
      lastError: this._lastError,
      endpoints: this.endpoints
    };
  };

  PoseLink.prototype._emit = function () {
    this.onStatus(this.state());
  };

  PoseLink.prototype._setStatus = function (status, error) {
    var nextError = error !== undefined ? String(error || "") : this._lastError;
    var changed = this._status !== status || this._lastError !== nextError;
    this._status = status;
    this._lastError = nextError;
    if (changed) this._emit();
  };

  PoseLink.prototype.start = function () {
    this._closeTransport();
    this._stopped = false;
    if (!this.endpoints) {
      this._transport = "none";
      this._setStatus("idle");
      return;
    }
    if (this.EventSourceImpl) this._openSse();
    else this._startPoll();
  };

  PoseLink.prototype.stop = function () {
    this._stopped = true;
    this._closeTransport();
    this._transport = "none";
    this._setStatus(this.endpoints ? "idle" : "idle");
  };

  PoseLink.prototype._closeTransport = function () {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this._es) {
      var es = this._es;
      this._es = null;
      try { es.close(); } catch (err) { /* already closed */ }
    }
  };

  PoseLink.prototype._openSse = function () {
    var self = this;
    this._transport = "sse";
    this._setStatus("connecting", "");
    var es;
    try {
      es = new this.EventSourceImpl(this.endpoints.stream);
    } catch (err) {
      this._es = null;
      this._startPoll();
      return;
    }
    this._es = es;
    es.onmessage = function (ev) {
      if (self._es !== es) return;
      self.consume(ev && ev.data);
    };
    es.onerror = function () {
      if (self._es !== es) return;
      self._closeTransport();
      if (self._stopped) return;
      self._lastError = "sse error";
      self._startPoll();
    };
  };

  PoseLink.prototype._startPoll = function () {
    this._transport = "poll";
    this._setStatus(this._status === "live" ? "live" : "connecting", this._lastError);
    this._schedulePoll(0);
  };

  PoseLink.prototype._schedulePoll = function (delay) {
    var self = this;
    if (this._stopped) return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(function () {
      self._timer = null;
      self._pollOnce();
    }, delay);
    if (this._timer && typeof this._timer.unref === "function") this._timer.unref();
  };

  PoseLink.prototype._pollOnce = function () {
    var self = this;
    if (this._stopped || !this.endpoints) return;
    if (this._inFlight) {
      this._schedulePoll(this.pollMs);
      return;
    }
    if (!this.fetchImpl) {
      this._setStatus("offline", "no fetch in this browser");
      return;
    }
    this._inFlight = true;
    var done = function () {
      self._inFlight = false;
      self._schedulePoll(self.pollMs);
    };
    Promise.resolve().then(function () {
      return self.fetchImpl(self.endpoints.latest, {
        method: "GET",
        mode: "cors",
        cache: "no-store",
        credentials: "omit"
      });
    }).then(function (res) {
      if (res && res.status === 404) {
        if (!self._stopped && self._status !== "live") self._setStatus("waiting", "");
        return;
      }
      if (!res || !res.ok) {
        throw new Error("receiver answered " + (res && res.status !== undefined ? res.status : "nothing"));
      }
      return res.json().then(function (msg) {
        if (self._stopped) return;
        if (!self.handleMessage(msg) && self._status !== "live") {
          self._setStatus("offline", "receiver sent an unknown message");
        }
      });
    }).catch(function (err) {
      if (self._stopped) return;
      self._setStatus("offline", err && err.message ? err.message : String(err));
    }).then(done, done);
  };

  /** Parse one SSE data payload and hand it to handleMessage. */
  PoseLink.prototype.consume = function (text) {
    var msg;
    try {
      msg = JSON.parse(String(text));
    } catch (err) {
      return false;
    }
    return this.handleMessage(msg);
  };

  /**
   * Accept one decoded message. Returns true when it was taken (valid, newer
   * sequence number). Updates the link state and calls onMessage.
   */
  PoseLink.prototype.handleMessage = function (msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;
    if (msg.v !== 1 || msg.type !== "t744.pose") return false;
    if (typeof msg.seq !== "number" || !isFinite(msg.seq)) return false;
    if (!msg.lock || typeof msg.lock !== "object") return false;
    if (msg.seq <= this._seq) return false;
    this._seq = msg.seq;
    this._lastMsg = msg;
    this._lastAt = Date.now();
    this._received++;
    this._lastError = "";
    this._status = "live";
    this._emit();
    this.onMessage(msg);
    return true;
  };

  /** True when no message arrived within limit ms of nowMs. */
  PoseLink.prototype.isStale = function (nowMs, limit) {
    if (!this._lastAt) return true;
    var max = limit > 0 ? limit : this.staleMs;
    return (nowMs - this._lastAt) > max;
  };

  PoseLink.endpoints = endpoints;
  PoseLink.parseSseText = parseSseText;
  PoseLink.createSseParser = createSseParser;

  return PoseLink;
});
