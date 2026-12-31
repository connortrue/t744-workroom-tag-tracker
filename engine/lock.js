/*
 * T-744 step 1: lock gate with a short hold so the indicator does not flicker.
 * Mirrors the GDScript gate rule (3 hits, 2 misses) plus a time hold.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.LockTracker = api.LockTracker;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function LockTracker(options) {
    options = options || {};
    this.minHits = options.minHits || 3;
    this.maxMisses = options.maxMisses || 2;
    this.holdMs = options.holdMs || 700;
    this.toleranceRatio = options.toleranceRatio || 0.025;
    this.sizeToleranceRatio = options.sizeToleranceRatio || 0.25;
    this.reset();
  }

  LockTracker.prototype.reset = function () {
    this.track = null;
    this.lastSeen = 0;
    this.locked = false;
    this.held = false;
  };

  LockTracker.prototype._samePlace = function (tag, frameW, frameH) {
    if (!this.track) return false;
    var a = this.track.tag;
    var b = tag;
    if (a.code !== b.code) return false;
    var tol = Math.max(4, Math.max(frameW, frameH) * this.toleranceRatio);
    var dx = a.centre[0] - b.centre[0];
    var dy = a.centre[1] - b.centre[1];
    if (Math.sqrt(dx * dx + dy * dy) > tol) return false;
    var bigger = Math.max(a.widthPx, b.widthPx, 1);
    return Math.abs(a.widthPx - b.widthPx) / bigger <= this.sizeToleranceRatio;
  };

  /**
   * Update with the accepted tags from one frame.
   * Returns { state, tag, hits, held, locked }.
   * state is "locked", "held", "acquiring", or "searching".
   */
  LockTracker.prototype.update = function (tags, frameW, frameH, now) {
    var best = null;
    if (tags && tags.length > 0) {
      if (this.track) {
        for (var i = 0; i < tags.length; i++) {
          if (this._samePlace(tags[i], frameW, frameH)) { best = tags[i]; break; }
        }
      }
      if (!best) best = tags[0];
    }

    if (best) {
      if (this.track && this._samePlace(best, frameW, frameH)) {
        this.track.hits++;
        this.track.misses = 0;
        this.track.tag = best;
      } else {
        this.track = { hits: 1, misses: 0, tag: best };
        this.locked = false;
      }
      this.lastSeen = now;
      if (this.track.hits >= this.minHits && this.track.tag.code === best.code) {
        this.locked = true;
        this.held = false;
      }
      if (this.locked) {
        return { state: "locked", tag: this.track.tag, hits: this.track.hits, held: false, locked: true };
      }
      return { state: "acquiring", tag: best, hits: this.track.hits, held: false, locked: false };
    }

    // No tag in this frame. A live lock is held for holdMs before it clears.
    if (this.track) this.track.misses++;
    if (this.locked && now - this.lastSeen <= this.holdMs) {
      this.held = true;
      return { state: "held", tag: this.track.tag, hits: this.track.hits, held: true, locked: true };
    }
    this.locked = false;
    this.held = false;
    if (this.track && this.track.misses >= this.maxMisses) this.track = null;
    return { state: "searching", tag: null, hits: 0, held: false, locked: false };
  };

  return { LockTracker: LockTracker };
});
