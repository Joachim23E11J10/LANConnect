"use strict";
// Stockage local dans un fichier JSON (écriture atomique).
// Pour plus tard : ce module pourra être remplacé par SQLite sans toucher au reste.
const fs = require("fs");
const path = require("path");

const SCHEMA = 1;
const TERMINAL = ["termine", "refuse", "annule", "echoue"];

class Store {
  constructor(dir, logger) {
    this.dir = dir;
    this.logger = logger;
    this.file = path.join(dir, "lanconnect-data.json");
    this.timer = null;
    fs.mkdirSync(dir, { recursive: true });
    this.data = this._load();
    this.messageIndex = new Map(this.data.messages.map((m) => [m.id, m]));
  }

  _empty() {
    return { schema: SCHEMA, settings: {}, trusted: {}, manualPeers: [], transfers: {}, messages: [], notifications: [] };
  }

  _load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return { ...this._empty(), ...d };
    } catch (e) {
      if (e.code !== "ENOENT") {
        this.logger && this.logger.error("Base locale illisible, sauvegarde puis réinitialisation : " + e.message);
        try { fs.renameSync(this.file, this.file + ".corrompu-" + Date.now()); } catch (_) { /* ignoré */ }
      }
      return this._empty();
    }
  }

  // Écriture différée (regroupe les modifications rapprochées).
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 1000);
    if (this.timer.unref) this.timer.unref();
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const tmp = this.file + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.logger && this.logger.error("Écriture de la base impossible : " + e.message);
    }
  }

  // ----- Paramètres -----
  getSettings() { return this.data.settings; }
  setSettings(s) { this.data.settings = s; this.save(); }

  // ----- Appareils approuvés -----
  getTrusted(id) { return this.data.trusted[id] || null; }
  listTrusted() { return Object.values(this.data.trusted); }
  findTrustedByFingerprint(fp) {
    return Object.values(this.data.trusted).find((t) => t.fingerprint === fp) || null;
  }
  setTrusted(id, rec) { this.data.trusted[id] = rec; this.save(); }
  removeTrusted(id) { delete this.data.trusted[id]; this.save(); }

  // ----- Appareils ajoutés à la main (par adresse IP) -----
  getManualPeers() { return this.data.manualPeers; }
  addManualPeer(address, port) {
    if (!this.data.manualPeers.some((p) => p.address === address && p.port === port)) {
      this.data.manualPeers.push({ address, port });
      this.save();
    }
  }
  removeManualPeer(address, port) {
    this.data.manualPeers = this.data.manualPeers.filter((p) => !(p.address === address && p.port === port));
    this.save();
  }

  // ----- Transferts -----
  getTransfer(id) { return this.data.transfers[id] || null; }
  listTransfers() {
    return Object.values(this.data.transfers).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }
  saveTransfer(rec) {
    // Une fois terminé, on garde juste l'historique (pas le détail des fichiers).
    if (TERMINAL.includes(rec.status)) {
      delete rec.files; delete rec.localPaths; delete rec.dirs; delete rec.rootMap;
    }
    this.data.transfers[rec.id] = rec;
    this.save();
  }

  // ----- Messages -----
  addMessage(m) { this.data.messages.push(m); this.messageIndex.set(m.id, m); this.save(); }
  getMessage(id) { return this.messageIndex.get(id) || null; }
  updateMessage(id, patch) {
    const m = this.messageIndex.get(id);
    if (m) { Object.assign(m, patch); this.save(); }
    return m || null;
  }
  listMessages(peerId) {
    return this.data.messages.filter((m) => m.peerId === peerId).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  }
  allMessages() { return this.data.messages; }

  // ----- Notifications -----
  addNotification(n) {
    this.data.notifications.unshift(n);
    if (this.data.notifications.length > 200) this.data.notifications.length = 200;
    this.save();
  }
  listNotifications() { return this.data.notifications; }
  markNotificationsRead() { this.data.notifications.forEach((n) => { n.read = true; }); this.save(); }
}

module.exports = { Store, TERMINAL };
