"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { LanConnect } = require("../src/core/lanconnect");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 10000, label = "condition") {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error("Délai dépassé : " + label);
    await sleep(50);
  }
}

async function createCore(name, dir) {
  const base = dir || fs.mkdtempSync(path.join(os.tmpdir(), "lanconnect-" + name + "-"));
  const core = new LanConnect({
    dataDir: path.join(base, "data"),
    downloadDir: path.join(base, "recus"),
    deviceName: name,
    discovery: { announceMs: 300, offlineMs: 2500 },
    consoleLog: false,
  });
  await core.start();
  core.base = base;
  return core;
}

// Répond automatiquement aux demandes (appairage / réception) comme le ferait l'utilisateur.
function autoRespond(core, { pairing = true, offer = true } = {}) {
  const codes = [];
  core.on("event", (e) => {
    if (e.type === "prompt-pairing") { codes.push(e.payload.code); core.respondPairing(e.payload.requestId, pairing); }
    if (e.type === "prompt-offer") core.respondOffer(e.payload.id, offer);
  });
  return codes;
}

async function pairBoth(a, b) {
  await waitFor(() => a.isOnline(b.identity.deviceId) && b.isOnline(a.identity.deviceId), 10000, "découverte mutuelle");
  return a.pair(b.identity.deviceId);
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { out.push(path.relative(base, p).split(path.sep).join("/") + "/"); walk(p, base, out); }
    else out.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return out.sort();
}

module.exports = { sleep, waitFor, createCore, autoRespond, pairBoth, sha256, walk };
