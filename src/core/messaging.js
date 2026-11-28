"use strict";
// Messagerie instantanée : envoi direct d'un appareil à l'autre (HTTPS authentifié).
// Livraison garantie : identifiant unique, accusé de réception, file d'attente si le destinataire est hors ligne.
const crypto = require("crypto");
const C = require("./constants");
const { validateMessageBody, isUuid } = require("./security");

class Messaging {
  constructor(ctx) {
    this.ctx = ctx;
    this.inFlight = new Set();
    this.timer = null;
  }

  start() {
    this.timer = setInterval(() => this.flushAll(), 8000);
    if (this.timer.unref) this.timer.unref();
  }
  stop() { clearInterval(this.timer); }

  // ----- Envoi -----
  async send(peerId, text) {
    const ctx = this.ctx;
    if (!ctx.store.getTrusted(peerId)) throw new Error("Appareil non approuvé : associez-le d'abord.");
    const content = String(text || "").trim();
    if (!content) throw new Error("Message vide");
    if (content.length > C.MAX_MESSAGE_LENGTH) throw new Error(`Message trop long (maximum ${C.MAX_MESSAGE_LENGTH} caractères)`);

    const now = new Date().toISOString();
    const msg = {
      id: crypto.randomUUID(), peerId, direction: "out", content,
      timestamp: now, at: now, status: "pending", error: null,
    };
    ctx.store.addMessage(msg);
    ctx.emit("message", msg);
    this.deliver(msg).catch((e) => ctx.logger.error(e));
    return msg;
  }

  async deliver(msg) {
    if (msg.status !== "pending" || this.inFlight.has(msg.id)) return;
    const ctx = this.ctx;
    if (!ctx.isOnline(msg.peerId)) return;
    this.inFlight.add(msg.id);
    try {
      const res = await ctx.peerRequest(msg.peerId, {
        method: "POST", path: "/message",
        json: { messageId: msg.id, content: msg.content, timestamp: msg.timestamp },
        timeoutMs: 8000,
      });
      if (res.status === 200) {
        ctx.store.updateMessage(msg.id, { status: "delivered" });
      } else if (res.status === 403) {
        ctx.store.updateMessage(msg.id, { status: "failed", error: "Le destinataire ne vous approuve plus." });
      }
      ctx.emit("message-update", ctx.store.getMessage(msg.id));
    } catch (_) {
      // Hors ligne ou erreur réseau : le message reste en attente et sera renvoyé.
    } finally {
      this.inFlight.delete(msg.id);
    }
  }

  async flush(peerId) {
    for (const m of this.ctx.store.allMessages()) {
      if (m.peerId === peerId && m.direction === "out" && m.status === "pending") await this.deliver(m);
      if (m.peerId === peerId && m.direction === "in" && m.readAckPending) await this.sendReadAck(peerId);
    }
  }

  async flushAll() {
    const peers = new Set();
    for (const m of this.ctx.store.allMessages()) {
      if ((m.direction === "out" && m.status === "pending") || (m.direction === "in" && m.readAckPending)) peers.add(m.peerId);
    }
    for (const p of peers) await this.flush(p);
  }

  // ----- Réception -----
  handleIncoming(peer, body) {
    const v = validateMessageBody(body);
    if (this.ctx.store.getMessage(v.id)) return { ok: true, duplicate: true };
    const now = new Date().toISOString();
    const msg = {
      id: v.id, peerId: peer.id, direction: "in", content: v.content,
      timestamp: v.timestamp, at: now, status: "unread", readAckPending: false,
    };
    this.ctx.store.addMessage(msg);
    this.ctx.emit("message", msg);
    this.ctx.notify("message", peer.name, v.content.length > 140 ? v.content.slice(0, 140) + "…" : v.content, { peerId: peer.id }, true);
    return { ok: true };
  }

  // ----- Accusés de lecture -----
  markRead(peerId) {
    let changed = false;
    for (const m of this.ctx.store.allMessages()) {
      if (m.peerId === peerId && m.direction === "in" && m.status === "unread") {
        m.status = "read";
        m.readAckPending = true;
        changed = true;
      }
    }
    if (changed) {
      this.ctx.store.save();
      this.ctx.emit("conversations", this.conversations());
      this.sendReadAck(peerId).catch(() => {});
    }
    return changed;
  }

  async sendReadAck(peerId) {
    const ids = this.ctx.store.allMessages()
      .filter((m) => m.peerId === peerId && m.direction === "in" && m.readAckPending).map((m) => m.id);
    if (!ids.length || !this.ctx.isOnline(peerId)) return;
    try {
      const res = await this.ctx.peerRequest(peerId, { method: "POST", path: "/message/read", json: { ids }, timeoutMs: 8000 });
      if (res.status === 200 || res.status === 403) {
        for (const id of ids) this.ctx.store.updateMessage(id, { readAckPending: false });
      }
    } catch (_) { /* réessaiera */ }
  }

  handleRead(peer, body) {
    const ids = body && Array.isArray(body.ids) ? body.ids.filter(isUuid).slice(0, 500) : [];
    for (const id of ids) {
      const m = this.ctx.store.getMessage(id.toLowerCase());
      if (m && m.direction === "out" && m.peerId === peer.id && m.status !== "read") {
        this.ctx.store.updateMessage(m.id, { status: "read" });
        this.ctx.emit("message-update", m);
      }
    }
    return { ok: true };
  }

  // ----- Lecture -----
  list(peerId) { return this.ctx.store.listMessages(peerId); }

  conversations() {
    const map = new Map();
    for (const m of this.ctx.store.allMessages()) {
      let c = map.get(m.peerId);
      if (!c) { c = { peerId: m.peerId, last: null, unread: 0 }; map.set(m.peerId, c); }
      if (!c.last || m.at > c.last.at) c.last = m;
      if (m.direction === "in" && m.status === "unread") c.unread++;
    }
    return [...map.values()];
  }
}

module.exports = { Messaging };
