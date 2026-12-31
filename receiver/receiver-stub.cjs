#!/usr/bin/env node
/*
 * T-744 step 2: pose stream receiver stub.
 *
 * Plain Node, no packages, no network calls out. It is the smallest receiver
 * the engine can copy: one HTTPS/HTTP endpoint that takes one JSON pose
 * message per POST and keeps the newest one in memory.
 *
 * Run:
 *   node receiver/receiver-stub.cjs --port 8086 --host 0.0.0.0
 *
 * Routes:
 *   OPTIONS *            CORS preflight (204)
 *   POST /t744/pose      one pose message (JSON), answers {"ok":true,"seq":N}
 *   GET  /t744/stream    Server-Sent Events: newest message at connect, then
 *                        one "data: <message>" per accepted message
 *   GET  /t744/latest    newest message as JSON (404 before the first one)
 *   GET  /health         {"ok":true,"received":N,"poses":N,"rejected":N,...}
 *
 * The receiver enforces the lock gate again: a "locked" message must carry
 * pose numbers, and any other state must have "pose": null.
 *
 * From the GitHub Pages page (HTTPS, no sign-in) the receiver URL must be
 * https:// because browsers block http:// LAN targets from an HTTPS page.
 * Put a free TLS front in front of this port, for example Tailscale Funnel
 * (see receiver/README.md).
 */
"use strict";

const http = require("http");

const MAX_BODY_BYTES = 4096;
const MAX_HISTORY = 50;
const SSE_HEARTBEAT_MS = 15000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Max-Age": "600"
};

function finite(v) {
  return typeof v === "number" && isFinite(v);
}

function isObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Check one message. Returns "" when the message is good, or a plain reason.
 * Exported so the engine can reuse the same rules.
 */
function validateMessage(msg) {
  if (!isObject(msg)) return "message must be a JSON object";
  if (msg.v !== 1) return "unsupported version: expected v 1";
  if (msg.type !== "t744.pose") return "unsupported type: expected t744.pose";
  if (!finite(msg.seq) || !finite(msg.t_ms)) return "seq and t_ms must be numbers";
  if (!isObject(msg.lock)) return "lock object is missing";
  const state = msg.lock.state;
  if (typeof state !== "string" || state === "") return "lock.state is missing";
  if (!finite(msg.confidence) || msg.confidence < 0 || msg.confidence > 1) return "confidence must be 0..1";

  if (msg.lock.locked === true) {
    if (state !== "locked" || msg.lock.steady !== true) return "locked flag needs state locked and steady true";
    if (!msg.tag || typeof msg.tag.code !== "string" || msg.tag.code === "") return "locked message has no tag code";
    const p = msg.pose;
    if (!isObject(p)) return "locked message has no pose numbers";
    if (!p.position_m || !finite(p.position_m.x) || !finite(p.position_m.y) || !finite(p.position_m.z)) {
      return "pose.position_m must hold three numbers";
    }
    if (!p.orientation_deg || !finite(p.orientation_deg.yaw) || !finite(p.orientation_deg.pitch) || !finite(p.orientation_deg.roll)) {
      return "pose.orientation_deg must hold yaw, pitch and roll numbers";
    }
    if (!Array.isArray(p.rotation) || p.rotation.length !== 9 || !p.rotation.every(finite)) {
      return "pose.rotation must hold nine numbers";
    }
    if (!finite(p.distance_m) || p.distance_m <= 0) return "pose.distance_m must be a positive number";
    return "";
  }

  // Not locked: pose numbers must not go out.
  if (msg.pose !== null && msg.pose !== undefined) return "pose must be null unless the lock is locked and steady";
  return "";
}

function createReceiver(options) {
  options = options || {};
  const quiet = !!options.quiet;
  const stats = { received: 0, poses: 0, rejected: 0, lastError: "" };
  let latestMessage = null;
  let lastPoseMessage = null;
  const history = [];
  const streamClients = new Set();

  const heartbeat = setInterval(() => {
    for (const client of streamClients) {
      try {
        client.write(": ping\n\n");
      } catch (err) {
        streamClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  if (heartbeat.unref) heartbeat.unref();

  function broadcast(msg) {
    if (streamClients.size === 0) return;
    const frame = "data: " + JSON.stringify(msg) + "\n\n";
    for (const client of streamClients) {
      try {
        client.write(frame);
      } catch (err) {
        streamClients.delete(client);
      }
    }
  }

  function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, Object.assign({
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
      "Cache-Control": "no-store"
    }, CORS_HEADERS));
    res.end(text);
  }

  function handle(req, res) {
    const url = (req.url || "/").split("?")[0];

    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (req.method === "GET" && url === "/t744/stream") {
      res.writeHead(200, Object.assign({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
      }, CORS_HEADERS));
      res.write("retry: 1000\n\n");
      if (latestMessage) res.write("data: " + JSON.stringify(latestMessage) + "\n\n");
      streamClients.add(res);
      const drop = () => { streamClients.delete(res); };
      req.on("close", drop);
      res.on("error", drop);
      return;
    }

    if (req.method === "GET" && url === "/t744/latest") {
      if (!latestMessage) return sendJson(res, 404, { ok: false, error: "no message yet" });
      return sendJson(res, 200, latestMessage);
    }

    if (req.method === "GET" && url === "/health") {
      return sendJson(res, 200, {
        ok: true,
        received: stats.received,
        poses: stats.poses,
        rejected: stats.rejected,
        streams: streamClients.size,
        last_error: stats.lastError,
        last_pose_seq: lastPoseMessage ? lastPoseMessage.seq : null,
        latest_seq: latestMessage ? latestMessage.seq : null
      });
    }

    if (req.method !== "POST" || url !== "/t744/pose") {
      return sendJson(res, 404, { ok: false, error: "not found" });
    }

    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooBig = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooBig) {
        stats.rejected++;
        stats.lastError = "message larger than " + MAX_BODY_BYTES + " bytes";
        return sendJson(res, 413, { ok: false, error: "message larger than " + MAX_BODY_BYTES + " bytes" });
      }
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch (err) {
        stats.rejected++;
        stats.lastError = "broken JSON";
        return sendJson(res, 400, { ok: false, error: "broken JSON" });
      }
      const problem = validateMessage(msg);
      if (problem !== "") {
        stats.rejected++;
        stats.lastError = problem;
        return sendJson(res, 422, { ok: false, error: problem });
      }
      stats.received++;
      latestMessage = msg;
      if (msg.lock.locked === true && msg.pose) {
        stats.poses++;
        lastPoseMessage = msg;
      }
      history.push(msg);
      if (history.length > MAX_HISTORY) history.shift();
      broadcast(msg);
      if (!quiet) {
        if (msg.pose) {
          const pos = msg.pose.position_m;
          console.log(
            "pose  seq=" + msg.seq + " code=" + msg.tag.code +
            " x=" + pos.x.toFixed(3) + " y=" + pos.y.toFixed(3) + " z=" + pos.z.toFixed(3) + " m" +
            " dist=" + msg.pose.distance_m.toFixed(3) + " m" +
            " yaw=" + msg.pose.orientation_deg.yaw.toFixed(1) +
            " pitch=" + msg.pose.orientation_deg.pitch.toFixed(1) +
            " roll=" + msg.pose.orientation_deg.roll.toFixed(1) +
            " conf=" + msg.confidence.toFixed(2)
          );
        } else {
          console.log((msg.lock.state || "?") + "  seq=" + msg.seq + " code=" + (msg.tag ? msg.tag.code : "-") + " (no pose)");
        }
      }
      return sendJson(res, 200, { ok: true, seq: msg.seq });
    });
    req.on("error", () => {
      stats.rejected++;
      stats.lastError = "request error";
    });
  }

  const server = http.createServer(handle);

  return {
    server: server,
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          const addr = server.address();
          resolve(addr && typeof addr === "object" ? addr.port : port);
        });
      });
    },
    close() {
      clearInterval(heartbeat);
      for (const client of streamClients) {
        try { client.end(); } catch (err) { /* already gone */ }
      }
      streamClients.clear();
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (server.closeIdleConnections) server.closeIdleConnections();
      });
    },
    latest() {
      return latestMessage;
    },
    lastPose() {
      return lastPoseMessage;
    },
    history() {
      return history.slice();
    },
    stats() {
      return Object.assign({}, stats);
    }
  };
}

function parseArgs(argv) {
  const out = { port: 8086, host: "0.0.0.0" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port" && argv[i + 1]) out.port = parseInt(argv[i + 1], 10);
    else if (argv[i] === "--host" && argv[i + 1]) out.host = argv[i + 1];
  }
  if (!(out.port >= 0 && out.port <= 65535)) out.port = 8086;
  return out;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const receiver = createReceiver({ quiet: false });
  receiver.listen(args.port, args.host).then((port) => {
    console.log("T-744 pose receiver listening on http://" + args.host + ":" + port + "/t744/pose");
    console.log("Open https://connortrue.github.io/t744-workroom-tag-tracker/ on the phone and enter the https receiver URL.");
  }).catch((err) => {
    console.log("cannot listen on " + args.host + ":" + args.port + ": " + (err && err.message ? err.message : String(err)));
    process.exit(1);
  });
}

module.exports = { createReceiver: createReceiver, validateMessage: validateMessage, MAX_BODY_BYTES: MAX_BODY_BYTES };
