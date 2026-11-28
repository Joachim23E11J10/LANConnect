"use strict";
// Client HTTPS vers un autre appareil.
//  - Appareil approuvé : on "épingle" son certificat (ca) → impossible de se faire passer pour lui.
//  - Premier contact (hello, appairage) : on accepte n'importe quel certificat, on relève son empreinte.
const https = require("https");
const { fpOfDer, pemFromDer } = require("./security");

function createPinnedAgent(identity, certPem) {
  return new https.Agent({
    keepAlive: true,
    maxSockets: 6,
    key: identity.key,
    cert: identity.cert,
    ca: [certPem],
    rejectUnauthorized: true,
    checkServerIdentity: () => undefined, // pas de nom de domaine : le certificat épinglé suffit
    minVersion: "TLSv1.2",
  });
}

function request(opts) {
  const {
    address, port, method = "GET", path = "/", headers = {}, json, body,
    identity, agent, timeoutMs = 15000, signal,
  } = opts;

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };

    let payload = null;
    const h = { ...headers };
    if (json !== undefined) {
      payload = Buffer.from(JSON.stringify(json));
      h["content-type"] = "application/json";
      h["content-length"] = payload.length;
    }

    const reqOpts = { host: address, port, method, path, headers: h, timeout: timeoutMs };
    if (agent) {
      reqOpts.agent = agent;
    } else {
      Object.assign(reqOpts, {
        agent: false, key: identity.key, cert: identity.cert,
        rejectUnauthorized: false, minVersion: "TLSv1.2",
      });
    }

    const req = https.request(reqOpts, (res) => {
      let peerFp = null, peerCertPem = null;
      try {
        const c = res.socket.getPeerCertificate(true);
        if (c && c.raw) { peerFp = fpOfDer(c.raw); peerCertPem = pemFromDer(c.raw); }
      } catch (_) { /* ignoré */ }

      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > 4 * 1024 * 1024) { req.destroy(new Error("Réponse trop volumineuse")); return; }
        chunks.push(c);
      });
      res.on("end", () => {
        let json = null;
        const text = Buffer.concat(chunks).toString("utf8");
        if (text) { try { json = JSON.parse(text); } catch (_) { /* pas du JSON */ } }
        done(resolve, { status: res.statusCode, headers: res.headers, json, peerFp, peerCertPem });
      });
      res.on("error", (e) => done(reject, e));
    });

    req.on("timeout", () => req.destroy(Object.assign(new Error("Délai dépassé"), { code: "ETIMEDOUT" })));
    req.on("error", (e) => {
      if (body && body.destroy) body.destroy();
      done(reject, e);
    });

    if (signal) {
      const onAbort = () => req.destroy(Object.assign(new Error("Annulé"), { code: "ABORT_ERR" }));
      if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
    }

    if (payload) req.end(payload);
    else if (body && typeof body.pipe === "function") {
      body.on("error", (e) => req.destroy(e)); // si la source (fichier) échoue, on coupe la requête
      body.pipe(req);
    }
    else if (Buffer.isBuffer(body)) req.end(body);
    else req.end();
  });
}

module.exports = { request, createPinnedAgent };
