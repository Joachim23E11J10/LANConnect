"use strict";
// Découverte des appareils par annonces UDP (broadcast).
// Chaque PC annonce régulièrement : "je suis LANConnect, voici mon nom et mon port".
// Les annonces ne contiennent AUCUNE donnée confidentielle ni jeton.
const dgram = require("dgram");
const os = require("os");
const { EventEmitter } = require("events");
const C = require("./constants");

// Adresses de diffusion de chaque carte réseau (ex. 192.168.1.255).
function broadcastAddresses() {
  const out = new Set(["255.255.255.255", "127.0.0.1"]);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family !== "IPv4" && a.family !== 4) || a.internal) continue;
      const ip = a.address.split(".").map(Number);
      const mask = a.netmask.split(".").map(Number);
      if (ip.length !== 4 || mask.length !== 4) continue;
      out.add(ip.map((o, i) => o | (~mask[i] & 255)).join("."));
    }
  }
  return [...out];
}

function localAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === "IPv4" || a.family === 4) && !a.internal) out.push({ name, address: a.address });
    }
  }
  return out;
}

class Discovery extends EventEmitter {
  constructor({ getSelf, logger, ports, announceMs, offlineMs }) {
    super();
    this.getSelf = getSelf;
    this.logger = logger;
    this.ports = ports || C.DISCOVERY_PORTS;
    this.announceMs = announceMs || C.ANNOUNCE_INTERVAL_MS;
    this.offlineMs = offlineMs || C.OFFLINE_AFTER_MS;
    this.devices = new Map();
    this.socket = null;
    this.port = null;
    this.timers = [];
  }

  async start() {
    for (const port of this.ports) {
      try { await this._bind(port); break; } catch (e) {
        if (e.code !== "EADDRINUSE" && e.code !== "EACCES") throw e;
      }
    }
    if (!this.socket) {
      this.logger.warn("Aucun port de découverte libre : on peut annoncer mais pas écouter.");
      await this._bind(0);
    }
    this.timers.push(setInterval(() => this.announce(), this.announceMs));
    this.timers.push(setInterval(() => this._sweep(), 1000));
    this.announce();
  }

  _bind(port) {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: false });
      socket.once("error", (err) => { try { socket.close(); } catch (_) { /* ignoré */ } reject(err); });
      socket.bind(port, "0.0.0.0", () => {
        socket.removeAllListeners("error");
        socket.on("error", (e) => this.logger.warn("Erreur UDP : " + e.message));
        try { socket.setBroadcast(true); } catch (_) { /* ignoré */ }
        socket.on("message", (msg, rinfo) => this._onMessage(msg, rinfo));
        this.socket = socket;
        this.port = socket.address().port;
        this.logger.info("Découverte UDP active sur le port " + this.port);
        resolve();
      });
    });
  }

  announce() {
    if (!this.socket) return;
    const s = this.getSelf();
    const buf = Buffer.from(JSON.stringify({
      app: "lanconnect", v: C.PROTOCOL_VERSION,
      id: s.id, name: s.name, port: s.port, status: s.status, version: s.version,
    }));
    for (const target of broadcastAddresses()) {
      for (const port of this.ports) {
        try { this.socket.send(buf, port, target, () => {}); } catch (_) { /* ignoré */ }
      }
    }
  }

  _onMessage(msg, rinfo) {
    if (msg.length > 2048) return;
    let o;
    try { o = JSON.parse(msg.toString("utf8")); } catch (_) { return; }
    if (!o || o.app !== "lanconnect" || typeof o.id !== "string" || o.id.length > 64) return;
    if (o.id === this.getSelf().id) return;
    if (typeof o.name !== "string" || !o.name.trim() || o.name.length > 64) return;
    if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) return;
    const status = o.status === "busy" ? "busy" : "online";
    this.observe({
      id: o.id, name: o.name.trim(), address: rinfo.address, port: o.port,
      status, version: typeof o.version === "string" ? o.version.slice(0, 20) : "",
    });
  }

  // Enregistre qu'un appareil a été vu à l'instant (annonce UDP ou ajout manuel).
  observe(d) {
    const prev = this.devices.get(d.id);
    const dev = { ...prev, ...d, lastSeen: Date.now(), online: true };
    this.devices.set(d.id, dev);
    if (!prev || !prev.online) this.emit("device-up", dev);
    else if (prev.name !== dev.name || prev.port !== dev.port || prev.status !== dev.status) this.emit("device-update", dev);
  }

  _sweep() {
    const now = Date.now();
    for (const [id, d] of this.devices) {
      if (d.online && now - d.lastSeen > this.offlineMs) {
        d.online = false;
        this.emit("device-down", d);
      } else if (!d.online && now - d.lastSeen > C.PURGE_AFTER_MS) {
        this.devices.delete(id);
      }
    }
  }

  get(id) { return this.devices.get(id) || null; }
  list() { return [...this.devices.values()]; }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    if (this.socket) { try { this.socket.close(); } catch (_) { /* ignoré */ } this.socket = null; }
  }
}

module.exports = { Discovery, broadcastAddresses, localAddresses };
