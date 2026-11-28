"use strict";
// Transferts de fichiers et de dossiers.
//  - Envoi : HTTPS en flux (streams) → la RAM reste basse même avec de très gros fichiers.
//  - Intégrité : SHA-256 vérifié par le destinataire pour chaque fichier.
//  - Reprise : le destinataire garde un fichier ".lcpart" ; on reprend à l'octet où l'on s'était arrêté.
//  - Sécurité : noms nettoyés, chemins confinés au dossier de réception, jamais d'exécution automatique.
const crypto = require("crypto");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { once } = require("events");
const { Transform } = require("stream");
const C = require("./constants");
const { HttpError } = require("./server");
const { TERMINAL } = require("./store");
const { sanitizeRelPath, safeJoin, isDangerous, validateOffer, ValidationError } = require("./security");

const STATUS_RESUMABLE_IN = ["accepte", "en_cours", "en_pause"];
const TLS_FATAL = new Set(["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE"]);

class TransferError extends Error {
  constructor(finalStatus, message) { super(message); this.finalStatus = finalStatus; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// SHA-256 d'un fichier, lu en flux (option : seulement les premiers octets).
function feedHash(hash, file, endInclusive) {
  return new Promise((resolve, reject) => {
    const opts = endInclusive === undefined ? {} : { start: 0, end: endInclusive };
    const s = fs.createReadStream(file, opts);
    s.on("data", (c) => hash.update(c));
    s.on("error", reject);
    s.on("end", resolve);
  });
}
async function hashFile(file) {
  const h = crypto.createHash("sha256");
  await feedHash(h, file);
  return h.digest("hex");
}

async function exists(p) { try { await fsp.access(p); return true; } catch (_) { return false; } }

// Choisit un nom libre : "photo.jpg" → "photo (1).jpg"
async function uniqueName(root, name, isDir, taken) {
  const parsed = isDir ? { name, ext: "" } : path.parse(name);
  let candidate = name;
  let n = 0;
  while (taken.has(candidate.toLowerCase()) || await exists(path.join(root, candidate))) {
    n++;
    candidate = `${parsed.name} (${n})${parsed.ext}`;
  }
  return candidate;
}

// Parcourt les fichiers/dossiers choisis et prépare la liste à envoyer.
async function buildManifest(paths) {
  const files = [];
  const dirs = [];
  const usedRoots = new Set();
  let hasDir = false;

  const rootName = (p) => {
    let base = path.basename(p) || "racine";
    let name = base, n = 1;
    while (usedRoots.has(name.toLowerCase())) { n++; name = `${base} (${n})`; }
    usedRoots.add(name.toLowerCase());
    return name;
  };

  async function walk(abs, rel) {
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    if (entries.length === 0) dirs.push(rel);
    for (const e of entries) {
      if (e.isSymbolicLink()) continue; // on ignore les liens (évite les boucles)
      const childAbs = path.join(abs, e.name);
      const childRel = rel + "/" + e.name;
      if (e.isDirectory()) await walk(childAbs, childRel);
      else if (e.isFile()) {
        const st = await fsp.stat(childAbs);
        files.push({ abs: childAbs, rel: childRel, size: st.size });
        if (files.length > C.MAX_FILES_PER_TRANSFER) throw new Error(`Trop de fichiers (maximum ${C.MAX_FILES_PER_TRANSFER})`);
      }
    }
  }

  for (const p of paths) {
    const st = await fsp.stat(p);
    const name = rootName(p);
    if (st.isDirectory()) { hasDir = true; await walk(p, name); }
    else if (st.isFile()) files.push({ abs: p, rel: name, size: st.size });
  }
  const label = paths.length === 1 ? path.basename(paths[0]) || "Disque" : `${paths.length} éléments`;
  return { name: label, isFolder: hasDir, files, dirs };
}

class TransferManager {
  constructor(ctx) {
    this.ctx = ctx;
    this.pendingOffers = new Map();   // transferId -> { resolve }
    this.outgoing = new Map();        // transferId -> { ac, req }
    this.running = new Set();         // envois qui occupent un "créneau"
    this.waiters = [];                // envois en file d'attente
    this.incomingActive = new Map();  // transferId -> requête en cours
    this.uploading = new Set();       // "transferId:index"
    this.lastEmit = new Map();
    this.speeds = new Map();
  }

  // ---------- Utilitaires ----------
  view(rec) {
    return {
      id: rec.id, direction: rec.direction, peerId: rec.peerId, peerName: rec.peerName,
      name: rec.name, isFolder: rec.isFolder, fileCount: rec.fileCount, totalSize: rec.totalSize,
      transferred: rec.transferred, status: rec.status, error: rec.error || null,
      startedAt: rec.startedAt, completedAt: rec.completedAt || null,
      speed: rec.speed || 0, eta: rec.eta == null ? null : rec.eta,
      showPath: rec.showPath || null, dangerous: !!rec.dangerous,
    };
  }

  list() { return this.ctx.store.listTransfers().map((r) => this.view(r)); }

  _emit(rec, force) {
    const now = Date.now();
    if (!force && now - (this.lastEmit.get(rec.id) || 0) < 250) return;
    this.lastEmit.set(rec.id, now);
    this.ctx.store.saveTransfer(rec);
    this.ctx.emit("transfer", this.view(rec));
  }

  _progress(rec) {
    let s = this.speeds.get(rec.id);
    const now = Date.now();
    if (!s) { s = { t: now, b: rec.transferred, ema: 0 }; this.speeds.set(rec.id, s); }
    const dt = now - s.t;
    if (dt >= 500) {
      const inst = (rec.transferred - s.b) / (dt / 1000);
      s.ema = s.ema ? s.ema * 0.6 + inst * 0.4 : inst;
      s.t = now; s.b = rec.transferred;
    }
    rec.speed = Math.max(0, Math.round(s.ema));
    rec.eta = rec.speed > 0 ? Math.round((rec.totalSize - rec.transferred) / rec.speed) : null;
    this._emit(rec, false);
  }

  _updateBusy() {
    this.ctx.setBusy(this.running.size > 0 || this.incomingActive.size > 0);
  }

  _finishRecord(rec, status, error) {
    rec.status = status;
    rec.error = error || null;
    if (TERMINAL.includes(status)) { rec.completedAt = new Date().toISOString(); rec.speed = 0; rec.eta = null; }
    this._emit(rec, true);
    this.speeds.delete(rec.id);
  }

  // Au démarrage : les transferts interrompus par une fermeture deviennent "en pause".
  recover() {
    for (const rec of this.ctx.store.listTransfers()) {
      if (rec.status === "en_cours" || rec.status === "accepte" || (rec.direction === "out" && rec.status === "en_attente")) {
        rec.status = "en_pause";
        rec.error = "Interrompu par la fermeture de l'application";
        this.ctx.store.saveTransfer(rec);
      } else if (rec.direction === "in" && rec.status === "en_attente") {
        rec.status = "annule";
        rec.error = "Demande expirée";
        this.ctx.store.saveTransfer(rec);
      }
    }
  }

  // Un appareil réapparaît : on relance automatiquement ses envois en pause.
  onDeviceUp(peerId) {
    for (const rec of this.ctx.store.listTransfers()) {
      if (rec.direction === "out" && rec.peerId === peerId && rec.status === "en_pause" && !this.running.has(rec.id) && rec.localPaths) {
        setTimeout(() => this.resume(rec.id).catch(() => {}), 1500);
      }
    }
  }

  // ---------- Créneaux (limite de transferts simultanés) ----------
  async _acquire(id) {
    const max = this.ctx.settings().maxConcurrentTransfers;
    if (this.running.size >= max) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    this.running.add(id);
  }
  _release(id) {
    this.running.delete(id);
    const max = this.ctx.settings().maxConcurrentTransfers;
    if (this.waiters.length && this.running.size < max) this.waiters.shift()();
  }

  // ======================================================================
  //                              ENVOI
  // ======================================================================
  async send(deviceId, paths) {
    const ctx = this.ctx;
    const trusted = ctx.store.getTrusted(deviceId);
    if (!trusted) throw new Error("Appareil non approuvé : associez-le d'abord.");
    if (!ctx.isOnline(deviceId)) throw new Error("Appareil hors ligne");
    if (!Array.isArray(paths) || paths.length === 0) throw new Error("Rien à envoyer");

    const manifest = await buildManifest(paths);
    if (manifest.files.length === 0 && manifest.dirs.length === 0) throw new Error("Aucun fichier à envoyer");
    const totalSize = manifest.files.reduce((s, f) => s + f.size, 0);

    const rec = {
      id: crypto.randomUUID(), direction: "out", peerId: deviceId,
      peerName: (ctx.discovery.get(deviceId) || trusted).name,
      name: manifest.name, isFolder: manifest.isFolder,
      fileCount: manifest.files.length, totalSize, transferred: 0,
      status: "en_attente", error: null, startedAt: new Date().toISOString(),
      offered: false,
      files: manifest.files.map((f, i) => ({ index: i, rel: f.rel, size: f.size })),
      localPaths: manifest.files.map((f) => f.abs),
      dirs: manifest.dirs,
    };
    this._emit(rec, true);
    this._run(rec).catch((e) => ctx.logger.error(e));
    return this.view(rec);
  }

  async resume(id) {
    const rec = this.ctx.store.getTransfer(id);
    if (!rec || rec.direction !== "out") throw new Error("Transfert introuvable");
    if (rec.status !== "en_pause") throw new Error("Ce transfert ne peut pas être repris");
    if (this.running.has(id)) return this.view(rec);
    if (!rec.localPaths) throw new Error("Transfert non reprenable");
    rec.error = null;
    this._run(rec).catch((e) => this.ctx.logger.error(e));
    return this.view(rec);
  }

  async _run(rec) {
    const ctx = this.ctx;
    await this._acquire(rec.id);
    const ac = new AbortController();
    this.outgoing.set(rec.id, { ac, req: null });
    this._updateBusy();
    try {
      if (rec.status === "annule") return;
      if (!rec.offered) {
        rec.status = "en_attente"; rec.error = null;
        this._emit(rec, true);
        const res = await ctx.peerRequest(rec.peerId, {
          method: "POST", path: "/transfer/offer",
          json: {
            id: rec.id, name: rec.name, isFolder: rec.isFolder, totalSize: rec.totalSize,
            files: rec.files.map((f) => ({ index: f.index, rel: f.rel, size: f.size })), dirs: rec.dirs,
          },
          timeoutMs: C.OFFER_TIMEOUT_MS + 20000, signal: ac.signal,
        });
        if (res.status === 403) throw new TransferError("echoue", "Le destinataire ne vous approuve plus.");
        if (res.status !== 200 || !res.json) throw new Error("Réponse inattendue (" + res.status + ")");
        if (!res.json.accepted) {
          const reasons = {
            refuse: "Refusé par le destinataire", expire: "Pas de réponse du destinataire",
            espace_insuffisant: "Espace disque insuffisant chez le destinataire",
          };
          throw new TransferError(res.json.reason === "refuse" || res.json.reason === "expire" ? "refuse" : "echoue",
            reasons[res.json.reason] || "Transfert non accepté");
        }
        rec.offered = true;
        rec.status = "accepte";
        this._emit(rec, true);
      }
      await this._upload(rec, ac);
    } catch (e) {
      this._onError(rec, e, ac);
    } finally {
      this.outgoing.delete(rec.id);
      this._release(rec.id);
      this._updateBusy();
    }
  }

  _onError(rec, e, ac) {
    if (rec.status === "annule") return; // annulé par l'utilisateur
    if (e instanceof TransferError) {
      this._finishRecord(rec, e.finalStatus, e.message);
      if (e.finalStatus === "refuse" || e.finalStatus === "echoue") {
        this.ctx.notify("transfer", "Transfert non abouti", `${rec.name} → ${rec.peerName} : ${e.message}`);
      }
      return;
    }
    if (ac.signal.aborted) { this._finishRecord(rec, "annule", "Annulé"); return; }
    if (TLS_FATAL.has(e.code)) {
      this._finishRecord(rec, "echoue", "Identité de l'appareil modifiée : refaites l'association.");
      return;
    }
    let msg = "Connexion interrompue — reprise possible";
    if (e.code === "hors_ligne") msg = "Appareil hors ligne — reprise possible";
    else if (e.code === "non_approuve") { this._finishRecord(rec, "echoue", "Appareil non approuvé"); return; }
    else if (!e.code && e.message && !/hang up|reset|socket|timed? ?out|Délai/i.test(e.message)) msg = e.message + " — reprise possible";
    this.ctx.logger.warn(`Transfert ${rec.id} en pause : ${e.code || ""} ${e.message}`);
    this._finishRecord(rec, "en_pause", msg);
  }

  async _remoteStatus(rec, signal) {
    const res = await this.ctx.peerRequest(rec.peerId, { path: `/transfer/${rec.id}/status`, timeoutMs: 15000, signal });
    if (res.status === 404) throw new TransferError("echoue", "Le destinataire ne connaît plus ce transfert");
    if (res.status === 410) throw new TransferError("annule", "Annulé par le destinataire");
    if (res.status === 403) throw new TransferError("echoue", "Le destinataire ne vous approuve plus.");
    if (res.status !== 200 || !res.json) throw new Error("Réponse inattendue (" + res.status + ")");
    return res.json;
  }

  async _upload(rec, ac) {
    rec.status = "en_cours"; rec.error = null;
    this._emit(rec, true);
    let attempts = 0;

    for (;;) {
      const st = await this._remoteStatus(rec, ac.signal);
      if (st.state === "termine") { rec.transferred = rec.totalSize; break; }
      const byIndex = new Map((st.files || []).map((f) => [f.index, f]));

      let transferred = 0;
      for (const f of rec.files) {
        const s = byIndex.get(f.index);
        transferred += s && s.done ? f.size : Math.min(s ? s.received || 0 : 0, f.size);
      }
      rec.transferred = transferred;
      this._emit(rec, true);

      let again = false;
      for (const f of rec.files) {
        const s = byIndex.get(f.index);
        if (s && s.done) continue;
        const out = await this._sendFile(rec, f, s ? s.received || 0 : 0, ac);
        if (out.retry) { again = true; if (out.wait) await sleep(out.wait); break; }
      }
      if (!again) break;
      if (++attempts > 40) throw new Error("Impossible de se synchroniser avec le destinataire");
    }

    rec.transferred = rec.totalSize;
    this._finishRecord(rec, "termine", null);
    this.ctx.notify("transfer", "Envoi terminé", `${rec.name} a été envoyé à ${rec.peerName}.`);
  }

  async _sendFile(rec, f, received, ac) {
    const abs = rec.localPaths[f.index];
    let st;
    try { st = await fsp.stat(abs); } catch (_) { throw new TransferError("echoue", `Fichier introuvable : ${f.rel}`); }
    if (st.size !== f.size) throw new TransferError("echoue", `Fichier modifié pendant le transfert : ${f.rel}`);

    const sha = await hashFile(abs);
    const offset = Math.min(received, f.size);

    const src = fs.createReadStream(abs, { start: offset });
    const counter = new Transform({
      transform: (chunk, _enc, cb) => { rec.transferred += chunk.length; this._progress(rec); cb(null, chunk); },
    });
    src.on("error", (e) => counter.destroy(e));
    counter.on("close", () => src.destroy());
    src.pipe(counter);

    const handle = this.outgoing.get(rec.id);
    if (handle) handle.body = counter;

    const res = await this.ctx.peerRequest(rec.peerId, {
      method: "PUT", path: `/transfer/${rec.id}/files/${f.index}`,
      headers: {
        "x-offset": String(offset), "x-sha256": sha,
        "content-length": String(f.size - offset), "content-type": "application/octet-stream",
      },
      body: counter, timeoutMs: 60000, signal: ac.signal,
    });

    if (res.status === 200) return { ok: true };
    if (res.status === 409) return { retry: true };
    if (res.status === 429) return { retry: true, wait: 1500 };
    if (res.status === 410) throw new TransferError("annule", "Annulé par le destinataire");
    if (res.status === 422) throw new TransferError("echoue", `Échec de la vérification SHA-256 : ${f.rel}`);
    if (res.status === 507) throw new TransferError("echoue", "Espace disque insuffisant chez le destinataire");
    if (res.status === 403) throw new TransferError("echoue", "Le destinataire ne vous approuve plus.");
    throw new Error("Réponse inattendue (" + res.status + ")");
  }

  // Coupe brutalement la connexion en cours (sert aux tests : simule une panne réseau).
  _simulateDrop(id) {
    const h = this.outgoing.get(id);
    if (h && h.body) h.body.destroy(new Error("socket hang up"));
    for (const r of this.incomingActive.values()) { try { r.destroy(); } catch (_) { /* ignoré */ } }
  }

  // ---------- Annulation (côté utilisateur) ----------
  async cancel(id) {
    const ctx = this.ctx;
    const rec = ctx.store.getTransfer(id);
    if (!rec || TERMINAL.includes(rec.status)) return;

    if (rec.direction === "out") {
      const h = this.outgoing.get(id);
      this._finishRecord(rec, "annule", "Annulé");
      if (h) h.ac.abort();
      ctx.peerRequest(rec.peerId, { method: "POST", path: `/transfer/${id}/cancel`, json: {}, timeoutMs: 4000 }).catch(() => {});
    } else {
      this._cancelIncoming(rec, "Annulé");
    }
  }

  _cancelIncoming(rec, reason) {
    const pend = this.pendingOffers.get(rec.id);
    if (pend) { pend.resolve({ accepted: false, reason: "refuse" }); return; }
    const req = this.incomingActive.get(rec.id);
    this._finishRecord(rec, "annule", reason);
    if (req) { try { req.destroy(); } catch (_) { /* ignoré */ } }
    this._cleanParts(rec).catch(() => {});
  }

  async _cleanParts(rec) {
    if (!rec.files || !rec.destRoot) return;
    for (const f of rec.files) {
      if (f.done || !f.finalRel) continue;
      try { await fsp.unlink(safeJoin(rec.destRoot, f.finalRel.split("/")) + C.PART_EXTENSION); } catch (_) { /* ignoré */ }
    }
  }

  // ======================================================================
  //                             RÉCEPTION
  // ======================================================================
  async handleOffer(peer, body, signal) {
    const ctx = this.ctx;
    let offer;
    try { offer = validateOffer(body); } catch (e) {
      if (e instanceof ValidationError) throw new HttpError(400, "offre_invalide", e.message);
      throw e;
    }
    if (ctx.store.getTransfer(offer.id)) throw new HttpError(409, "deja_connu", "Transfert déjà connu");

    const root = ctx.settings().downloadDir;
    try { await fsp.mkdir(root, { recursive: true }); } catch (_) { return { accepted: false, reason: "erreur_dossier" }; }
    try {
      const sf = await fsp.statfs(root);
      if (Number(sf.bavail) * Number(sf.bsize) < offer.totalSize + C.MIN_FREE_SPACE_BYTES) {
        return { accepted: false, reason: "espace_insuffisant" };
      }
    } catch (_) { /* statfs indisponible : on continue */ }

    const rec = {
      id: offer.id, direction: "in", peerId: peer.id, peerName: peer.name,
      name: offer.name, isFolder: offer.isFolder, fileCount: offer.files.length,
      totalSize: offer.totalSize, transferred: 0, status: "en_attente", error: null,
      startedAt: new Date().toISOString(), files: offer.files, dirs: offer.dirs,
      dangerous: offer.files.some((f) => isDangerous(f.rel)),
    };
    this._emit(rec, true);

    let decision;
    if (ctx.settings().autoAcceptTrusted) {
      decision = { accepted: true };
    } else {
      decision = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ accepted: false, reason: "expire" }), C.OFFER_TIMEOUT_MS);
        this.pendingOffers.set(rec.id, { resolve: (d) => { clearTimeout(timer); resolve(d); } });
        if (signal) signal.addEventListener("abort", () => resolve({ accepted: false, reason: "annule" }), { once: true });
        // On prévient l'interface APRÈS avoir enregistré la demande (sinon une réponse immédiate serait perdue).
        ctx.emit("prompt-offer", { ...this.view(rec), id: rec.id });
        ctx.notify("transfer", "Fichiers entrants", `${peer.name} veut envoyer « ${rec.name} » (${rec.fileCount} fichier(s)).`);
      });
      this.pendingOffers.delete(rec.id);
      ctx.emit("prompt-close", { id: rec.id });
    }

    if (!decision.accepted) {
      this._finishRecord(rec, decision.reason === "annule" ? "annule" : "refuse",
        decision.reason === "expire" ? "Demande expirée" : decision.reason === "annule" ? "Annulé par l'expéditeur" : "Refusé");
      return { accepted: false, reason: decision.reason };
    }

    try { await this._prepareAccept(rec); } catch (e) {
      ctx.logger.error(e);
      this._finishRecord(rec, "echoue", "Impossible de préparer le dossier de réception");
      return { accepted: false, reason: "erreur_dossier" };
    }
    rec.status = "accepte";
    this._emit(rec, true);
    if (rec.files.length === 0) this._complete(rec);
    return { accepted: true };
  }

  // Réponse de l'utilisateur à la demande de réception.
  respondOffer(id, accept) {
    const p = this.pendingOffers.get(id);
    if (!p) return false;
    p.resolve(accept ? { accepted: true } : { accepted: false, reason: "refuse" });
    return true;
  }

  // Détermine les noms définitifs (sans écraser de fichier existant) et crée les dossiers vides.
  async _prepareAccept(rec) {
    const root = this.ctx.settings().downloadDir;
    const order = [];
    const seen = new Set();
    for (const rel of [...rec.files.map((f) => f.rel), ...rec.dirs]) {
      const r = rel.split("/")[0];
      if (!seen.has(r)) { seen.add(r); order.push(r); }
    }
    const isDir = (name) => rec.files.some((f) => f.rel.startsWith(name + "/")) || rec.dirs.some((d) => d === name || d.startsWith(name + "/"));
    const map = {};
    const taken = new Set();
    for (const name of order) {
      map[name] = await uniqueName(root, name, isDir(name), taken);
      taken.add(map[name].toLowerCase());
    }
    const remap = (rel) => { const [r, ...rest] = rel.split("/"); return [map[r], ...rest].join("/"); };
    rec.destRoot = root;
    rec.rootMap = map;
    for (const f of rec.files) { f.finalRel = remap(f.rel); f.done = false; }
    rec.dirs = rec.dirs.map(remap);
    rec.showPath = order.length ? safeJoin(root, [map[order[0]]]) : root;
    for (const d of rec.dirs) await fsp.mkdir(safeJoin(root, d.split("/")), { recursive: true });
  }

  _complete(rec) {
    rec.transferred = rec.totalSize;
    this._finishRecord(rec, "termine", null);
    this.ctx.notify("transfer", "Réception terminée", `« ${rec.name} » reçu de ${rec.peerName}.`);
  }

  _ownedIncoming(peer, id) {
    const rec = this.ctx.store.getTransfer(id);
    if (!rec || rec.direction !== "in" || rec.peerId !== peer.id) throw new HttpError(404, "introuvable", "Transfert inconnu");
    return rec;
  }

  handleStatus(peer, id) {
    const rec = this._ownedIncoming(peer, id);
    if (["annule", "refuse", "echoue"].includes(rec.status)) throw new HttpError(410, "annule", "Transfert annulé");
    if (rec.status === "en_attente") throw new HttpError(409, "en_attente", "Transfert pas encore accepté");
    const files = [];
    if (rec.files) {
      for (const f of rec.files) {
        if (f.done) { files.push({ index: f.index, received: f.size, done: true }); continue; }
        let received = 0;
        try { received = fs.statSync(safeJoin(rec.destRoot, f.finalRel.split("/")) + C.PART_EXTENSION).size; } catch (_) { /* pas de partie */ }
        files.push({ index: f.index, received: Math.min(received, f.size), done: false });
      }
    }
    return { state: rec.status, files };
  }

  handleCancel(peer, id) {
    const rec = this._ownedIncoming(peer, id);
    if (!TERMINAL.includes(rec.status)) this._cancelIncoming(rec, "Annulé par l'expéditeur");
    return { ok: true };
  }

  async handleUpload(peer, id, indexStr, req) {
    const ctx = this.ctx;
    const rec = this._ownedIncoming(peer, id);
    if (!STATUS_RESUMABLE_IN.includes(rec.status)) {
      if (rec.status === "termine") return { done: true, transferDone: true };
      throw new HttpError(410, "annule", "Transfert annulé ou non accepté");
    }
    const index = Number(indexStr);
    const f = Number.isInteger(index) && rec.files ? rec.files[index] : null;
    if (!f) throw new HttpError(404, "fichier_inconnu", "Fichier inconnu");
    if (f.done) return { done: true, received: f.size, transferDone: rec.status === "termine" };

    const max = ctx.settings().maxConcurrentTransfers;
    if (!this.incomingActive.has(id) && this.incomingActive.size >= max) throw new HttpError(429, "occupe", "Trop de transferts en cours");
    const key = `${id}:${index}`;
    if (this.uploading.has(key)) throw new HttpError(409, "deja_en_cours", "Ce fichier est déjà en cours de réception");

    const offset = Number(req.headers["x-offset"] || 0);
    const sha = String(req.headers["x-sha256"] || "").toLowerCase();
    if (!Number.isInteger(offset) || offset < 0 || offset > f.size) throw new HttpError(400, "offset_invalide", "Décalage invalide");
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new HttpError(400, "sha_invalide", "Empreinte SHA-256 invalide");
    const expected = f.size - offset;
    if (req.headers["content-length"] !== undefined && Number(req.headers["content-length"]) !== expected) {
      throw new HttpError(400, "taille_invalide", "Taille inattendue");
    }

    const finalPath = safeJoin(rec.destRoot, f.finalRel.split("/"));
    const part = finalPath + C.PART_EXTENSION;
    await fsp.mkdir(path.dirname(finalPath), { recursive: true });

    let current = 0;
    try { current = (await fsp.stat(part)).size; } catch (_) { /* nouveau fichier */ }
    if (offset > 0 && offset !== current) {
      const err = new HttpError(409, "offset_different", "Le décalage ne correspond pas");
      err.extra = { received: current };
      throw err;
    }

    this.uploading.add(key);
    this.incomingActive.set(id, req);
    this._updateBusy();
    const hash = crypto.createHash("sha256");
    let ws = null;
    const baseDone = rec.files.reduce((s, x) => s + (x.done ? x.size : 0), 0);
    try {
      if (offset > 0) await feedHash(hash, part, offset - 1);
      ws = fs.createWriteStream(part, { flags: offset > 0 ? "a" : "w" });
      rec.status = "en_cours"; rec.error = null;
      this._emit(rec, true);

      let written = 0;
      for await (const chunk of req) {
        written += chunk.length;
        if (written > expected) throw new HttpError(413, "trop_de_donnees", "Trop de données reçues");
        hash.update(chunk);
        if (!ws.write(chunk)) await once(ws, "drain");
        rec.transferred = baseDone + offset + written;
        this._progress(rec);
      }
      ws.end();
      await once(ws, "finish");
      if (written !== expected) throw new HttpError(400, "incomplet", "Fichier incomplet");

      if (hash.digest("hex") !== sha) {
        await fsp.unlink(part).catch(() => {});
        this._finishRecord(rec, "echoue", `Échec de la vérification SHA-256 : ${f.rel}`);
        throw new HttpError(422, "integrite", "Vérification SHA-256 échouée");
      }

      // Ne jamais écraser un fichier apparu entre-temps.
      let target = finalPath;
      if (await exists(target)) {
        const parsed = path.parse(finalPath);
        let n = 1;
        while (await exists(path.join(parsed.dir, `${parsed.name} (${n})${parsed.ext}`))) n++;
        target = path.join(parsed.dir, `${parsed.name} (${n})${parsed.ext}`);
        f.finalRel = path.relative(rec.destRoot, target).split(path.sep).join("/");
      }
      await fsp.rename(part, target);
      f.done = true;

      if (rec.files.every((x) => x.done)) this._complete(rec);
      else this._emit(rec, true);
      return { done: true, received: f.size, transferDone: rec.status === "termine" };
    } catch (e) {
      if (ws) ws.destroy();
      const aborted = e && (e.code === "ECONNRESET" || e.code === "ERR_STREAM_PREMATURE_CLOSE" || /aborted/i.test(e.message || ""));
      if (rec.status === "en_cours" && !(e instanceof HttpError && e.status === 422)) {
        if (aborted || e instanceof HttpError) this._finishRecord(rec, "en_pause", "Envoi interrompu — en attente de reprise");
        else this._finishRecord(rec, "en_pause", "Erreur d'écriture");
      }
      if (e && e.code === "ENOSPC") throw new HttpError(507, "espace_insuffisant", "Espace disque insuffisant");
      if (aborted) throw new HttpError(499, "interrompu", "Connexion interrompue");
      throw e;
    } finally {
      this.uploading.delete(key);
      this.incomingActive.delete(id);
      this._updateBusy();
    }
  }
}

module.exports = { TransferManager, buildManifest, TransferError };
