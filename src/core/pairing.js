"use strict";
// Appairage : deux appareils se font confiance mutuellement après validation humaine.
// Les deux écrans affichent le MÊME code à 6 chiffres : si quelqu'un s'interpose, les codes diffèrent.
const crypto = require("crypto");
const C = require("./constants");
const { request } = require("./peer-client");
const { derivePairingCode } = require("./security");
const { HttpError } = require("./server");

class Pairing {
  constructor(ctx) {
    this.ctx = ctx;
    this.incoming = new Map(); // requestId -> { deviceId, name, fp, resolve, timer, ... }
  }

  isTrustedFingerprint(fp) { return !!this.ctx.store.findTrustedByFingerprint(fp); }

  // ----- Côté initiateur : "je veux m'associer à cet appareil" -----
  async request(deviceId) {
    const ctx = this.ctx;
    const dev = ctx.discovery.get(deviceId);
    if (!dev || !dev.online) throw new Error("Appareil hors ligne");
    if (ctx.store.getTrusted(deviceId)) return { accepted: true, already: true };

    const base = { address: dev.address, port: dev.port, identity: ctx.identity };
    const hello = await request({ ...base, path: "/hello", timeoutMs: 8000 });
    if (hello.status !== 200 || !hello.peerFp || !hello.json || hello.json.id !== deviceId) {
      throw new Error("Réponse inattendue de l'appareil");
    }
    const code = derivePairingCode(ctx.identity.fingerprint, hello.peerFp);
    ctx.emit("pairing-outgoing", { deviceId, name: dev.name, code });

    const res = await request({
      ...base, method: "POST", path: "/pair/request",
      json: { id: ctx.identity.deviceId, name: ctx.settings().deviceName },
      timeoutMs: C.PAIR_TIMEOUT_MS + 15000,
    });
    if (res.peerFp !== hello.peerFp) throw new Error("L'empreinte de l'appareil a changé pendant l'appairage. Opération annulée.");
    if (res.status !== 200 || !res.json) throw new Error("Appairage impossible (code " + res.status + ")");

    if (!res.json.accepted || res.json.id !== deviceId) {
      ctx.emit("pairing-result", { deviceId, name: dev.name, accepted: false });
      return { accepted: false };
    }
    ctx.store.setTrusted(deviceId, {
      id: deviceId, name: dev.name, fingerprint: hello.peerFp, certPem: hello.peerCertPem,
      since: new Date().toISOString(),
    });
    ctx.invalidateAgent(deviceId);
    ctx.emit("pairing-result", { deviceId, name: dev.name, accepted: true });
    ctx.notify("pairing", "Appareil associé", `${dev.name} est maintenant un appareil de confiance.`);
    ctx.emitDevices();
    return { accepted: true };
  }

  // ----- Côté destinataire : quelqu'un demande à s'associer à nous -----
  handleIncoming(peer, body, signal) {
    const ctx = this.ctx;
    if (!body || typeof body.id !== "string" || body.id.length > 64 || typeof body.name !== "string" ||
        !body.name.trim() || body.name.length > 64) {
      throw new HttpError(400, "requete_invalide", "Requête invalide");
    }
    const me = { id: ctx.identity.deviceId, name: ctx.settings().deviceName };
    const known = ctx.store.getTrusted(body.id);

    // Déjà approuvé avec le même certificat : on confirme directement.
    if (known && known.fingerprint === peer.fp) {
      return Promise.resolve({ accepted: true, ...me });
    }

    // Une seule demande en attente par appareil : la plus récente remplace l'ancienne.
    for (const [rid, r] of this.incoming) {
      if (r.fp === peer.fp) this._finish(rid, false);
    }

    const requestId = crypto.randomUUID();
    const code = derivePairingCode(ctx.identity.fingerprint, peer.fp);
    const fingerprintChanged = !!known; // même identifiant, autre certificat (réinstallation ?)

    return new Promise((resolve) => {
      const timer = setTimeout(() => this._finish(requestId, false), C.PAIR_TIMEOUT_MS);
      this.incoming.set(requestId, {
        requestId, deviceId: body.id, name: body.name.trim(), fp: peer.fp, certPem: peer.certPem,
        timer, resolve: (accepted) => resolve({ accepted, ...me }),
      });
      if (signal) signal.addEventListener("abort", () => this._finish(requestId, false), { once: true });
      ctx.emit("prompt-pairing", { requestId, deviceId: body.id, name: body.name.trim(), code, fingerprintChanged });
      ctx.notify("pairing", "Demande d'association", `${body.name.trim()} souhaite s'associer à cet appareil.`);
    });
  }

  // Réponse de l'utilisateur (bouton Accepter / Refuser).
  respond(requestId, accept) {
    const r = this.incoming.get(requestId);
    if (!r) return false;
    if (accept) {
      this.ctx.store.setTrusted(r.deviceId, {
        id: r.deviceId, name: r.name, fingerprint: r.fp, certPem: r.certPem, since: new Date().toISOString(),
      });
      this.ctx.invalidateAgent(r.deviceId);
    }
    this._finish(requestId, !!accept);
    this.ctx.emitDevices();
    return true;
  }

  _finish(requestId, accepted) {
    const r = this.incoming.get(requestId);
    if (!r) return;
    clearTimeout(r.timer);
    this.incoming.delete(requestId);
    this.ctx.emit("prompt-close", { id: requestId });
    r.resolve(accepted);
  }

  // ----- Retrait d'un appareil de confiance -----
  async unpair(deviceId) {
    const ctx = this.ctx;
    const t = ctx.store.getTrusted(deviceId);
    if (!t) return;
    try { await ctx.peerRequest(deviceId, { method: "POST", path: "/pair/revoke", json: {}, timeoutMs: 4000 }); }
    catch (_) { /* appareil hors ligne : il garde sa confiance, mais nous le refuserons */ }
    ctx.store.removeTrusted(deviceId);
    ctx.invalidateAgent(deviceId);
    ctx.emitDevices();
  }

  // L'autre appareil nous retire de ses appareils de confiance.
  handleRevoke(peer) {
    this.ctx.store.removeTrusted(peer.id);
    this.ctx.invalidateAgent(peer.id);
    this.ctx.notify("pairing", "Association retirée", `${peer.name} a retiré cet appareil de ses appareils de confiance.`);
    this.ctx.emitDevices();
    return { ok: true };
  }
}

module.exports = { Pairing };
