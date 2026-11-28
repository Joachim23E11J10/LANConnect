"use strict";
// Serveur HTTPS de chaque appareil. Authentification par certificat client (mTLS) :
// seuls les appareils approuvés (empreinte connue) peuvent utiliser les routes protégées.
const https = require("https");
const C = require("./constants");
const { fpOfDer, pemFromDer, ValidationError } = require("./security");

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

function sendJson(res, status, obj, extraHeaders) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length, ...extraHeaders });
  res.end(body);
}

async function readJson(req, limit = C.MAX_JSON_BYTES) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "trop_volumineux", "Requête trop volumineuse");
    chunks.push(c);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch (_) { throw new HttpError(400, "json_invalide", "JSON invalide"); }
}

// Signal qui se déclenche si l'autre appareil coupe la connexion avant notre réponse.
function abortOnClose(res) {
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableFinished) ac.abort(); });
  return ac;
}

function createPeerServer(core) {
  const server = https.createServer({
    key: core.identity.key,
    cert: core.identity.cert,
    requestCert: true,          // on demande le certificat du client...
    rejectUnauthorized: false,  // ...et on décide nous-mêmes (liste des appareils approuvés)
    minVersion: "TLSv1.2",
  }, (req, res) => {
    handle(core, req, res).catch((e) => core.logger.error(e));
  });

  server.requestTimeout = 0;      // les gros fichiers peuvent durer longtemps
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 30000;
  server.on("tlsClientError", () => {});
  server.on("clientError", (err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); else socket.destroy();
  });
  return server;
}

async function handle(core, req, res) {
  try {
    const url = new URL(req.url, "https://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const m = req.method;

    let peerFp = null, peerCertPem = null;
    const cert = req.socket.getPeerCertificate(true);
    if (cert && cert.raw) { peerFp = fpOfDer(cert.raw); peerCertPem = pemFromDer(cert.raw); }

    // ----- Routes publiques -----
    if (m === "GET" && parts.length === 1 && parts[0] === "hello") {
      return sendJson(res, 200, core.helloInfo());
    }
    if (m === "POST" && parts.length === 2 && parts[0] === "pair" && parts[1] === "request") {
      if (!peerFp) throw new HttpError(400, "certificat_requis", "Certificat client requis");
      const body = await readJson(req, 4096);
      const ac = abortOnClose(res);
      const out = await core.pairing.handleIncoming({ fp: peerFp, certPem: peerCertPem }, body, ac.signal);
      return sendJson(res, 200, out);
    }

    // ----- Routes protégées -----
    const peer = peerFp ? core.authenticate(peerFp) : null;
    if (!peer) throw new HttpError(403, "non_approuve", "Appareil non approuvé");

    if (m === "POST" && parts.length === 1 && parts[0] === "message") {
      return sendJson(res, 200, core.messaging.handleIncoming(peer, await readJson(req, 128 * 1024)));
    }
    if (m === "POST" && parts.length === 2 && parts[0] === "message" && parts[1] === "read") {
      return sendJson(res, 200, core.messaging.handleRead(peer, await readJson(req, 128 * 1024)));
    }
    if (m === "POST" && parts.length === 2 && parts[0] === "pair" && parts[1] === "revoke") {
      return sendJson(res, 200, core.pairing.handleRevoke(peer));
    }
    if (m === "POST" && parts.length === 2 && parts[0] === "transfer" && parts[1] === "offer") {
      const body = await readJson(req);
      const ac = abortOnClose(res);
      return sendJson(res, 200, await core.transfers.handleOffer(peer, body, ac.signal));
    }
    if (parts[0] === "transfer" && parts.length >= 3) {
      const id = parts[1];
      if (m === "GET" && parts.length === 3 && parts[2] === "status") {
        return sendJson(res, 200, core.transfers.handleStatus(peer, id));
      }
      if (m === "POST" && parts.length === 3 && parts[2] === "cancel") {
        return sendJson(res, 200, core.transfers.handleCancel(peer, id));
      }
      if (m === "PUT" && parts.length === 4 && parts[2] === "files") {
        return sendJson(res, 200, await core.transfers.handleUpload(peer, id, parts[3], req));
      }
    }
    throw new HttpError(404, "introuvable", "Route inconnue");
  } catch (e) {
    let status = 500, code = "erreur_interne", message = "Erreur interne";
    if (e instanceof HttpError) { status = e.status; code = e.code; message = e.message; }
    else if (e instanceof ValidationError) { status = 400; code = "requete_invalide"; message = e.message; }
    else core.logger.error(e);

    const extra = {};
    if (e && e.extra) Object.assign(extra, e.extra);
    if (!req.complete) {
      // La requête n'a pas été lue en entier (ex. fichier refusé) : on coupe la connexion après la réponse.
      res.setHeader("connection", "close");
      res.on("finish", () => { try { req.destroy(); } catch (_) { /* ignoré */ } });
    }
    sendJson(res, status, { error: code, message, ...extra });
  }
}

function listenWithFallback(server, startPort, tries) {
  return new Promise((resolve, reject) => {
    let i = 0;
    const attempt = () => {
      const port = i < tries ? startPort + i : 0;
      const onError = (err) => {
        server.removeListener("listening", onListening);
        if (err.code === "EADDRINUSE" && port !== 0) { i++; attempt(); } else reject(err);
      };
      const onListening = () => { server.removeListener("error", onError); resolve(server.address().port); };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "0.0.0.0");
    };
    attempt();
  });
}

module.exports = { createPeerServer, listenWithFallback, HttpError };
