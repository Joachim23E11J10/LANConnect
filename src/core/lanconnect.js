"use strict";
// Cœur de LANConnect : assemble la découverte, le serveur, l'appairage, la messagerie et les transferts.
// Ce module ne dépend PAS d'Electron : il peut être lancé en console (scripts/cli.js) et testé seul.
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

const C = require("./constants");
const { createLogger } = require("./logger");
const { Store } = require("./store");
const { loadOrCreateIdentity } = require("./identity");
const { Discovery, localAddresses } = require("./discovery");
const { createPeerServer, listenWithFallback } = require("./server");
const { request, createPinnedAgent } = require("./peer-client");
const { Pairing } = require("./pairing");
const { Messaging } = require("./messaging");
const { TransferManager } = require("./transfer-manager");

class LanConnect extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir        dossier des données (identité, base JSON, logs)
   * @param {string} opts.downloadDir    dossier de réception par défaut
   * @param {string} [opts.deviceName]   nom affiché aux autres appareils
   * @param {object} [opts.discovery]    options de découverte (tests)
   * @param {boolean} [opts.consoleLog]  afficher les logs dans la console
   */
  constructor(opts) {
    super();
    this.opts = opts;
    this.dataDir = opts.dataDir;
    this.busy = false;
    this.agents = new Map();
    this.timers = [];
    this.started = false;
  }

  // ------------------------------------------------------------------ démarrage
  async start() {
    this.logger = createLogger(path.join(this.dataDir, "logs"), { toConsole: !!this.opts.consoleLog });
    this.store = new Store(this.dataDir, this.logger);
    this.identity = await loadOrCreateIdentity(this.dataDir);

    this.pairing = new Pairing(this);
    this.messaging = new Messaging(this);
    this.transfers = new TransferManager(this);

    this.server = createPeerServer(this);
    this.port = await listenWithFallback(this.server, C.SERVER_PORT_START, C.SERVER_PORT_TRIES);
    this.logger.info(`Serveur HTTPS sur le port ${this.port} (appareil ${this.identity.deviceId})`);

    this.discovery = new Discovery({
      getSelf: () => this.getSelf(), logger: this.logger, ...(this.opts.discovery || {}),
    });
    this.discovery.on("device-up", (d) => this._onDeviceUp(d));
    this.discovery.on("device-update", () => this.emitDevices());
    this.discovery.on("device-down", () => this.emitDevices());
    await this.discovery.start();

    this.transfers.recover();
    this.messaging.start();
    this.timers.push(setInterval(() => this._pollManualPeers(), 5000));
    this._pollManualPeers();
    this.started = true;
    return this;
  }

  async stop() {
    this.started = false;
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.messaging && this.messaging.stop();
    this.discovery && this.discovery.stop();
    for (const a of this.agents.values()) a.destroy();
    this.agents.clear();
    if (this.server) {
      await new Promise((resolve) => {
        this.server.close(() => resolve());
        if (this.server.closeAllConnections) this.server.closeAllConnections();
      });
    }
    this.store && this.store.flush();
  }

  // ------------------------------------------------------------------ paramètres
  defaultSettings() {
    return {
      deviceName: this.opts.deviceName || os.hostname(),
      downloadDir: this.opts.downloadDir || path.join(os.homedir(), "Downloads", "LANConnect"),
      maxConcurrentTransfers: 3,
      autoAcceptTrusted: false,
      minimizeToTray: false,
      launchAtStartup: false,
    };
  }

  settings() { return { ...this.defaultSettings(), ...this.store.getSettings() }; }

  updateSettings(patch) {
    const cur = this.settings();
    const next = { ...this.store.getSettings() };
    const p = patch || {};

    if ("deviceName" in p) {
      const n = String(p.deviceName).trim();
      if (!n || n.length > 40) throw new Error("Le nom doit contenir entre 1 et 40 caractères.");
      next.deviceName = n;
    }
    if ("downloadDir" in p) {
      const d = String(p.downloadDir);
      if (!path.isAbsolute(d)) throw new Error("Le dossier de réception doit être un chemin complet.");
      fs.mkdirSync(d, { recursive: true });
      fs.accessSync(d, fs.constants.W_OK);
      next.downloadDir = d;
    }
    if ("maxConcurrentTransfers" in p) {
      const n = Number(p.maxConcurrentTransfers);
      if (!Number.isInteger(n) || n < 1 || n > 10) throw new Error("Le nombre de transferts simultanés doit être entre 1 et 10.");
      next.maxConcurrentTransfers = n;
    }
    for (const k of ["autoAcceptTrusted", "minimizeToTray", "launchAtStartup"]) {
      if (k in p) next[k] = !!p[k];
    }
    this.store.setSettings(next);
    const merged = this.settings();
    if (merged.deviceName !== cur.deviceName && this.discovery) this.discovery.announce();
    this.emit("event", { type: "settings", payload: merged });
    return merged;
  }

  // ------------------------------------------------------------------ identité
  getSelf() {
    return {
      id: this.identity.deviceId,
      name: this.settings().deviceName,
      port: this.port,
      status: this.busy ? "busy" : "online",
      version: C.APP_VERSION,
      fingerprint: this.identity.fingerprint,
      addresses: localAddresses(),
      discoveryPort: this.discovery ? this.discovery.port : null,
    };
  }

  helloInfo() {
    const s = this.getSelf();
    return { app: "lanconnect", id: s.id, name: s.name, version: s.version, protocol: C.PROTOCOL_VERSION, status: s.status };
  }

  setBusy(b) {
    if (this.busy !== b) { this.busy = b; if (this.discovery) this.discovery.announce(); }
  }

  // ------------------------------------------------------------------ événements

  // Les autres modules appellent ctx.emit(type, payload) : on le transforme en événement "event".
  emit(type, payload) {
    if (type === "event") return super.emit("event", payload);
    return super.emit("event", { type, payload });
  }

  emitDevices() {
    if (this._devTimer) return;
    this._devTimer = setTimeout(() => {
      this._devTimer = null;
      this.emit("devices", this.listDevices());
    }, 100);
  }

  notify(kind, title, body, meta) {
    const n = { id: crypto.randomUUID(), kind, title, body, meta: meta || null, at: new Date().toISOString(), read: false };
    this.store.addNotification(n);
    this.emit("notification", n);
    return n;
  }

  // ------------------------------------------------------------------ appareils
  listDevices() {
    const ids = new Set([...this.discovery.list().map((d) => d.id), ...this.store.listTrusted().map((t) => t.id)]);
    const out = [];
    for (const id of ids) {
      const trusted = this.store.getTrusted(id);
      const d = this.discovery.get(id);
      const online = !!(d && d.online);
      if (!online && !trusted) continue;
      let state = "hors_ligne";
      if (online) state = !trusted ? "non_approuve" : d.status === "busy" ? "occupe" : "en_ligne";
      out.push({
        id, name: (d && d.name) || trusted.name,
        address: d ? d.address : null, port: d ? d.port : null,
        trusted: !!trusted, state, version: d ? d.version : "",
        lastSeen: d ? d.lastSeen : null,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  isOnline(id) { const d = this.discovery.get(id); return !!(d && d.online); }

  authenticate(fp) { return this.store.findTrustedByFingerprint(fp); }

  _onDeviceUp(d) {
    this.logger.info(`Appareil détecté : ${d.name} (${d.address}:${d.port})`);
    this.emitDevices();
    const t = this.store.getTrusted(d.id);
    if (t) {
      if (t.name !== d.name) { t.name = d.name; this.store.save(); }
      this.messaging.flush(d.id).catch(() => {});
      this.transfers.onDeviceUp(d.id);
    }
  }

  // Ajout manuel par adresse IP (secours si la découverte automatique est bloquée).
  async addManualDevice(address, port) {
    const ip = String(address || "").trim();
    const p = Number(port) || C.SERVER_PORT_START;
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || ip.split(".").some((n) => Number(n) > 255)) throw new Error("Adresse IP invalide");
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error("Port invalide");
    const info = await this._hello(ip, p);
    if (!info) throw new Error("Aucun appareil LANConnect ne répond à cette adresse. Vérifiez le pare-feu et le réseau.");
    if (info.id === this.identity.deviceId) throw new Error("C'est cet appareil.");
    this.store.addManualPeer(ip, p);
    this.discovery.observe(info);
    return info;
  }

  async _hello(address, port) {
    try {
      const res = await request({ address, port, path: "/hello", identity: this.identity, timeoutMs: 4000 });
      const j = res.json;
      if (res.status === 200 && j && j.app === "lanconnect" && typeof j.id === "string" && typeof j.name === "string") {
        return { id: j.id, name: j.name.slice(0, 64), address, port, status: j.status === "busy" ? "busy" : "online", version: String(j.version || "") };
      }
    } catch (_) { /* injoignable */ }
    return null;
  }

  async _pollManualPeers() {
    for (const p of this.store.getManualPeers()) {
      const info = await this._hello(p.address, p.port);
      if (info && info.id !== this.identity.deviceId) this.discovery.observe(info);
    }
  }

  // ------------------------------------------------------------------ requêtes vers un appareil approuvé
  agentFor(trusted) {
    let a = this.agents.get(trusted.id);
    if (!a) { a = createPinnedAgent(this.identity, trusted.certPem); this.agents.set(trusted.id, a); }
    return a;
  }

  invalidateAgent(id) {
    const a = this.agents.get(id);
    if (a) { a.destroy(); this.agents.delete(id); }
  }

  async peerRequest(deviceId, opts) {
    const trusted = this.store.getTrusted(deviceId);
    if (!trusted) throw Object.assign(new Error("Appareil non approuvé"), { code: "non_approuve" });
    const d = this.discovery.get(deviceId);
    if (!d || !d.online) throw Object.assign(new Error("Appareil hors ligne"), { code: "hors_ligne" });
    return request({ address: d.address, port: d.port, identity: this.identity, agent: this.agentFor(trusted), ...opts });
  }

  // ------------------------------------------------------------------ API publique (utilisée par l'interface)
  pair(deviceId) { return this.pairing.request(deviceId); }
  respondPairing(requestId, accept) { return this.pairing.respond(requestId, accept); }
  unpair(deviceId) { return this.pairing.unpair(deviceId); }

  sendFiles(deviceId, paths) { return this.transfers.send(deviceId, paths); }
  respondOffer(id, accept) { return this.transfers.respondOffer(id, accept); }
  cancelTransfer(id) { return this.transfers.cancel(id); }
  resumeTransfer(id) { return this.transfers.resume(id); }
  listTransfers() { return this.transfers.list(); }

  sendMessage(peerId, text) { return this.messaging.send(peerId, text); }
  listMessages(peerId) { return this.messaging.list(peerId); }
  markRead(peerId) { return this.messaging.markRead(peerId); }
  listConversations() { return this.messaging.conversations(); }

  listNotifications() { return this.store.listNotifications(); }
  markNotificationsRead() { this.store.markNotificationsRead(); return true; }
}

module.exports = { LanConnect };
