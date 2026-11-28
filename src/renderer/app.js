"use strict";
// Interface LANConnect. Bootstrap (classes utilitaires uniquement, aucun CSS personnalisé).
// Aucun innerHTML : tout le texte venant du réseau (noms d'appareils, messages) est inséré comme texte simple.
(function () {
  const lan = window.lan;

  // ====================================================================== état
  const state = {
    self: null, devices: [], transfers: [], conversations: [], notifications: [], settings: null,
    prompts: [], page: "dashboard", activePeer: null, messages: new Map(),
    startedAt: Date.now(), pairingPending: new Set(),
  };

  const PAGES = [
    { id: "dashboard", label: "Tableau de bord", icon: "🏠" },
    { id: "devices", label: "Appareils", icon: "💻" },
    { id: "transfers", label: "Transferts", icon: "📁" },
    { id: "messages", label: "Messages", icon: "💬" },
    { id: "history", label: "Historique", icon: "🕘" },
    { id: "notifications", label: "Notifications", icon: "🔔" },
    { id: "settings", label: "Paramètres", icon: "⚙️" },
  ];
  const TRANSFER_STATUS = {
    en_attente: ["En attente", "secondary"], accepte: ["Accepté", "info"], en_cours: ["En cours", "primary"],
    en_pause: ["En pause", "warning"], termine: ["Terminé", "success"], refuse: ["Refusé", "danger"],
    annule: ["Annulé", "secondary"], echoue: ["Échoué", "danger"],
  };
  const DEVICE_STATE = {
    en_ligne: ["En ligne", "success"], occupe: ["Occupé", "warning"],
    hors_ligne: ["Hors ligne", "secondary"], non_approuve: ["Non approuvé", "info"],
  };
  const MSG_STATUS = { pending: "⏳ en attente", delivered: "✓ reçu", read: "✓✓ lu", failed: "⚠ échec" };

  // ====================================================================== utilitaires
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === "value") el.value = v;
      else if (k === "checked") el.checked = !!v;
      else if (k === "disabled") el.disabled = !!v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c);
    }
    return el;
  }

  const fmtBytes = (n) => {
    n = Number(n) || 0;
    const u = ["o", "Ko", "Mo", "Go", "To"];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    const v = i === 0 ? String(Math.round(n)) : n.toFixed(n >= 100 ? 0 : 1).replace(".", ",");
    return v + " " + u[i];
  };
  const fmtEta = (s) => {
    if (s === null || s === undefined) return "";
    if (s < 60) return s + " s";
    if (s < 3600) return Math.floor(s / 60) + " min " + (s % 60) + " s";
    return Math.floor(s / 3600) + " h " + Math.floor((s % 3600) / 60) + " min";
  };
  const fmtDate = (iso) => { try { return new Date(iso).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }); } catch (_) { return ""; } };
  const fmtTime = (iso) => { try { return new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }); } catch (_) { return ""; } };
  const fmtCode = (c) => String(c || "").replace(/^(\d{3})(\d{3})$/, "$1 $2");
  const shortFp = (fp) => String(fp || "").slice(0, 32).match(/.{1,4}/g)?.join(" ") || "";

  const badge = (label, color) => h("span", { class: "badge text-bg-" + color }, label);
  const emptyState = (text) => h("div", { class: "text-center text-body-secondary py-5" }, text);

  function peerName(id) {
    const d = state.devices.find((x) => x.id === id);
    return d ? d.name : "Appareil inconnu";
  }

  function toast(text, kind) {
    const el = h("div", { class: "alert alert-" + (kind || "primary") + " shadow mb-0 py-2" }, text);
    document.getElementById("toasts").append(el);
    setTimeout(() => el.remove(), 4500);
  }

  async function act(fn, okMsg) {
    try { const r = await fn(); if (okMsg) toast(okMsg, "success"); return r; }
    catch (e) { toast(e.message || String(e), "danger"); return undefined; }
  }

  function linkify(text, outgoing) {
    const out = [];
    text.split("\n").forEach((line, li) => {
      if (li > 0) out.push(h("br"));
      let last = 0;
      for (const m of line.matchAll(/https?:\/\/[^\s<>"']+/g)) {
        if (m.index > last) out.push(line.slice(last, m.index));
        const url = m[0];
        out.push(h("a", {
          href: "#", class: outgoing ? "link-light" : "link-primary",
          onclick: (e) => { e.preventDefault(); act(() => lan.openExternal(url)); },
        }, url));
        last = m.index + url.length;
      }
      if (last < line.length) out.push(line.slice(last));
    });
    return out;
  }

  function networkHint() {
    if (state.devices.length > 0 || Date.now() - state.startedAt < 12000) return [];
    return [h("div", { class: "alert alert-warning mb-4" },
      h("div", { class: "fw-semibold mb-2" }, "Aucun appareil détecté"),
      h("ul", { class: "mb-2 ps-3" },
        h("li", {}, "LANConnect doit être lancé sur l'autre ordinateur, sur le même réseau."),
        h("li", {}, "Le pare-feu Windows doit autoriser LANConnect sur les réseaux privés."),
        h("li", {}, "Certains Wi-Fi (box, partage de connexion, Wi-Fi invité) isolent les appareils entre eux."),
      ),
      h("div", {}, "Vous pouvez aussi ajouter un appareil avec son adresse IP dans la page « Appareils »."),
    )];
  }

  // ====================================================================== pages
  // Chaque page renvoie { el, update }. update() est rappelé à chaque changement de données.

  function statCard(value, label, color) {
    return h("div", { class: "col-12 col-md-4" },
      h("div", { class: "card h-100" }, h("div", { class: "card-body" },
        h("div", { class: "display-5 fw-bold text-" + color }, String(value)),
        h("div", { class: "text-body-secondary" }, label))));
  }

  function dashboardPage() {
    const banner = h("div");
    const stats = h("div", { class: "row g-3 mb-4" });
    const list = h("div", { class: "list-group" });
    const el = h("div", {},
      h("h2", { class: "h4 mb-4" }, "Tableau de bord"), banner, stats,
      h("h3", { class: "h5 mb-3" }, "Appareils disponibles"), list);

    function update() {
      const online = state.devices.filter((d) => d.state === "en_ligne" || d.state === "occupe").length;
      const done = state.transfers.filter((t) => t.status === "termine").length;
      const unread = state.conversations.reduce((s, c) => s + c.unread, 0);
      stats.replaceChildren(statCard(online, "Appareils en ligne", "primary"), statCard(done, "Transferts effectués", "success"), statCard(unread, "Messages non lus", "warning"));
      banner.replaceChildren(...networkHint());
      list.replaceChildren(...(state.devices.length ? state.devices.map((d) => {
        const [label, color] = DEVICE_STATE[d.state];
        return h("button", { class: "list-group-item list-group-item-action d-flex justify-content-between align-items-center", onclick: () => go("devices") },
          h("span", {}, h("span", { class: "fw-semibold" }, d.name), d.address ? h("span", { class: "text-body-secondary ms-2" }, d.address) : null),
          badge(label, color));
      }) : [emptyState("Aucun appareil pour le moment.")]));
    }
    return { el, update };
  }

  function deviceCard(d) {
    const [label, color] = DEVICE_STATE[d.state];
    const online = d.state !== "hors_ligne"; // visible sur le réseau (approuvé ou non)
    const canSend = d.trusted && online;
    const pending = state.pairingPending.has(d.id);

    const buttons = [];
    if (!d.trusted && online) {
      buttons.push(h("button", {
        class: "btn btn-primary btn-sm", disabled: pending,
        onclick: async () => {
          state.pairingPending.add(d.id); refresh();
          await act(() => lan.pairDevice(d.id));
          state.pairingPending.delete(d.id); refresh();
        },
      }, pending ? "En attente…" : "Associer"));
    }
    if (d.trusted) {
      buttons.push(
        h("button", { class: "btn btn-outline-primary btn-sm", disabled: !canSend, onclick: () => act(() => lan.pickAndSend(d.id, "files"), "Envoi démarré") }, "Envoyer des fichiers"),
        h("button", { class: "btn btn-outline-primary btn-sm", disabled: !canSend, onclick: () => act(() => lan.pickAndSend(d.id, "folder"), "Envoi démarré") }, "Envoyer un dossier"),
        h("button", { class: "btn btn-outline-secondary btn-sm", onclick: () => { state.activePeer = d.id; go("messages"); } }, "Message"),
        h("button", {
          class: "btn btn-outline-danger btn-sm",
          onclick: async () => { if (confirm("Retirer « " + d.name + " » de vos appareils de confiance ?")) await act(() => lan.unpairDevice(d.id), "Appareil retiré"); },
        }, "Retirer"),
      );
    }

    const card = h("div", { class: "card" }, h("div", { class: "card-body d-flex flex-wrap justify-content-between align-items-center gap-3" },
      h("div", {},
        h("div", { class: "fw-semibold fs-5" }, d.name),
        h("div", { class: "text-body-secondary small" }, d.address ? d.address + ":" + d.port : "Adresse inconnue"),
        canSend ? h("div", { class: "text-body-secondary small" }, "Glissez des fichiers ici pour les envoyer") : null),
      h("div", { class: "d-flex flex-wrap align-items-center gap-2" }, badge(label, color), buttons)));

    if (canSend) {
      const on = () => card.classList.add("border-primary", "border-2");
      const off = () => card.classList.remove("border-primary", "border-2");
      card.addEventListener("dragover", (e) => { e.preventDefault(); on(); });
      card.addEventListener("dragleave", off);
      card.addEventListener("drop", async (e) => {
        e.preventDefault(); off();
        const paths = Array.from(e.dataTransfer.files).map((f) => lan.pathForFile(f)).filter(Boolean);
        if (paths.length) await act(() => lan.sendPaths(d.id, paths), "Envoi démarré");
      });
    }
    return card;
  }

  function devicesPage() {
    const banner = h("div");
    const list = h("div", { class: "d-flex flex-column gap-3" });
    const ip = h("input", { class: "form-control", placeholder: "Adresse IP (ex. 192.168.1.20)", maxlength: "15" });
    const port = h("input", { class: "form-control", placeholder: "Port (45821)", type: "number" });
    const add = h("button", {
      class: "btn btn-outline-secondary",
      onclick: async () => {
        const r = await act(() => lan.addManualDevice(ip.value.trim(), port.value ? Number(port.value) : undefined), "Appareil ajouté");
        if (r) { ip.value = ""; port.value = ""; refreshDevices(); }
      },
    }, "Ajouter");

    const el = h("div", {},
      h("h2", { class: "h4 mb-4" }, "Appareils"), banner, list,
      h("div", { class: "card mt-4" }, h("div", { class: "card-body" },
        h("h3", { class: "h6" }, "Ajouter un appareil par son adresse IP"),
        h("p", { class: "text-body-secondary small" }, "À utiliser seulement si la détection automatique ne fonctionne pas (pare-feu, Wi-Fi isolé)."),
        h("div", { class: "input-group" }, ip, port, add))));

    function update() {
      banner.replaceChildren(...networkHint());
      list.replaceChildren(...(state.devices.length ? state.devices.map(deviceCard) : [emptyState("Aucun appareil détecté. Lancez LANConnect sur un autre ordinateur du même réseau.")]));
    }
    return { el, update };
  }

  function transferCard(t) {
    const [label, color] = TRANSFER_STATUS[t.status] || [t.status, "secondary"];
    const out = t.direction === "out";
    const active = ["en_attente", "accepte", "en_cours", "en_pause"].includes(t.status);
    const pct = t.totalSize > 0 ? Math.min(100, Math.floor((t.transferred / t.totalSize) * 100)) : (t.status === "termine" ? 100 : 0);

    const bar = h("div", { class: "progress-bar" + (t.status === "en_cours" ? " progress-bar-striped progress-bar-animated" : "") + (t.status === "en_pause" ? " bg-warning" : "") });
    bar.style.width = pct + "%";

    const buttons = [];
    if (t.status === "en_pause" && out) buttons.push(h("button", { class: "btn btn-outline-primary btn-sm", onclick: () => act(() => lan.resumeTransfer(t.id)) }, "Reprendre"));
    if (active) buttons.push(h("button", { class: "btn btn-outline-danger btn-sm", onclick: () => act(() => lan.cancelTransfer(t.id)) }, "Annuler"));
    if (!out && t.status === "termine") buttons.push(h("button", { class: "btn btn-outline-secondary btn-sm", onclick: () => act(() => lan.revealTransfer(t.id)) }, "Ouvrir le dossier"));

    const details = [fmtBytes(t.transferred) + " / " + fmtBytes(t.totalSize)];
    if (t.status === "en_cours" && t.speed) details.push(fmtBytes(t.speed) + "/s");
    if (t.status === "en_cours" && t.eta !== null) details.push("reste " + fmtEta(t.eta));
    if (t.fileCount > 1) details.push(t.fileCount + " fichiers");

    return h("div", { class: "card" }, h("div", { class: "card-body" },
      h("div", { class: "d-flex justify-content-between align-items-start gap-3" },
        h("div", {},
          h("div", { class: "fw-semibold text-break" }, (out ? "⬆️ " : "⬇️ ") + t.name),
          h("div", { class: "text-body-secondary small" }, (out ? "vers " : "depuis ") + t.peerName + " · " + fmtDate(t.startedAt))),
        badge(label, color)),
      active ? h("div", { class: "progress my-3" }, bar) : null,
      h("div", { class: "text-body-secondary small mt-2" }, details.join(" · ")),
      t.error ? h("div", { class: "text-" + (t.status === "en_pause" ? "warning" : "danger") + " small mt-1" }, t.error) : null,
      t.dangerous && !out ? h("div", { class: "text-danger small mt-1" }, "⚠ Contient des fichiers exécutables : n'ouvrez que si vous faites confiance à l'expéditeur.") : null,
      buttons.length ? h("div", { class: "d-flex gap-2 mt-3" }, buttons) : null));
  }

  function transfersPage() {
    const list = h("div", { class: "d-flex flex-column gap-3" });
    const el = h("div", {}, h("h2", { class: "h4 mb-4" }, "Transferts"), list);
    function update() {
      const items = [...state.transfers].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
      list.replaceChildren(...(items.length ? items.map(transferCard)
        : [emptyState("Aucun transfert. Choisissez un appareil dans « Appareils » pour envoyer des fichiers.")]));
    }
    return { el, update };
  }

  function messagesPage() {
    const convList = h("div", { class: "list-group list-group-flush overflow-auto flex-grow-1" });
    const header = h("div", { class: "border-bottom p-3 fw-semibold" }, "Messages");
    const thread = h("div", { class: "flex-grow-1 overflow-auto p-3 d-flex flex-column gap-2" });
    const hint = h("div", { class: "small text-body-secondary px-3 pt-2" });
    const input = h("textarea", { class: "form-control", rows: "1", placeholder: "Écrire un message…", maxlength: "8000" });
    const sendBtn = h("button", { class: "btn btn-primary", onclick: send }, "Envoyer");

    input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });

    async function send() {
      const text = input.value.trim();
      if (!text || !state.activePeer) return;
      input.value = "";
      const m = await act(() => lan.sendMessage(state.activePeer, text));
      if (m) { pushMessage(m); update(); }
      else input.value = text;
    }

    async function select(peerId) {
      state.activePeer = peerId;
      await loadThread(peerId);
      update();
      act(() => lan.markRead(peerId));
      reloadConversations();
      input.focus();
    }

    const el = h("div", { class: "row g-0 h-100 border rounded overflow-hidden" },
      h("div", { class: "col-4 border-end d-flex flex-column h-100" }, h("div", { class: "border-bottom p-3 fw-semibold" }, "Conversations"), convList),
      h("div", { class: "col-8 d-flex flex-column h-100" }, header, thread, hint,
        h("div", { class: "p-3" }, h("div", { class: "input-group" }, input, sendBtn))));

    function conversationEntries() {
      const peers = new Map();
      for (const d of state.devices) if (d.trusted) peers.set(d.id, { id: d.id, name: d.name, state: d.state });
      for (const c of state.conversations) if (!peers.has(c.peerId)) peers.set(c.peerId, { id: c.peerId, name: peerName(c.peerId), state: "hors_ligne" });
      return [...peers.values()].map((p) => ({ ...p, conv: state.conversations.find((c) => c.peerId === p.id) }))
        .sort((a, b) => String(b.conv ? b.conv.last.at : "").localeCompare(String(a.conv ? a.conv.last.at : "")) || a.name.localeCompare(b.name));
    }

    function update() {
      const entries = conversationEntries();
      if (!state.activePeer && entries.length) { select(entries[0].id); return; }

      convList.replaceChildren(...(entries.length ? entries.map((p) => {
        const online = p.state === "en_ligne" || p.state === "occupe";
        return h("button", {
          class: "list-group-item list-group-item-action" + (p.id === state.activePeer ? " active" : ""),
          onclick: () => select(p.id),
        },
          h("div", { class: "d-flex justify-content-between align-items-center" },
            h("span", { class: "fw-semibold text-truncate" }, (online ? "🟢 " : "⚪ ") + p.name),
            p.conv && p.conv.unread ? h("span", { class: "badge text-bg-danger" }, String(p.conv.unread)) : null),
          p.conv ? h("div", { class: "small text-truncate " + (p.id === state.activePeer ? "" : "text-body-secondary") }, (p.conv.last.direction === "out" ? "Vous : " : "") + p.conv.last.content) : null);
      }) : [emptyState("Associez d'abord un appareil (page « Appareils »).")]));

      const peer = entries.find((p) => p.id === state.activePeer);
      header.textContent = peer ? peer.name : "Messages";
      input.disabled = !peer; sendBtn.disabled = !peer;
      const offline = peer && !(peer.state === "en_ligne" || peer.state === "occupe");
      hint.textContent = offline ? "Appareil hors ligne : le message sera envoyé dès son retour." : "";

      const msgs = (state.messages.get(state.activePeer) || []);
      const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
      thread.replaceChildren(...(msgs.length ? msgs.map(bubble) : [emptyState(peer ? "Aucun message. Dites bonjour !" : "")]));
      if (nearBottom || msgs.length < 3) thread.scrollTop = thread.scrollHeight;
    }

    function bubble(m) {
      const out = m.direction === "out";
      return h("div", { class: "d-flex " + (out ? "justify-content-end" : "justify-content-start") },
        h("div", { class: "w-75 d-flex flex-column " + (out ? "align-items-end" : "align-items-start") },
          h("div", { class: "px-3 py-2 rounded-3 text-break " + (out ? "bg-primary text-white" : "bg-body-secondary") }, ...linkify(m.content, out)),
          h("small", { class: "text-body-secondary" }, fmtTime(m.at) + (out ? " · " + (MSG_STATUS[m.status] || "") : ""))));
    }

    return { el, update };
  }

  function historyPage() {
    let filter = "all";
    let data = { transfers: [], messages: [] };
    const body = h("tbody");
    const filters = h("div", { class: "btn-group mb-3" });

    function buildFilters() {
      filters.replaceChildren(...[["all", "Tout"], ["transfers", "Transferts"], ["messages", "Messages"]].map(([id, label]) =>
        h("button", { class: "btn btn-sm " + (filter === id ? "btn-primary" : "btn-outline-primary"), onclick: () => { filter = id; buildFilters(); render(); } }, label)));
    }

    function render() {
      const rows = [];
      if (filter !== "messages") for (const t of data.transfers) {
        const [label, color] = TRANSFER_STATUS[t.status] || [t.status, "secondary"];
        rows.push({ at: t.startedAt, cells: [t.direction === "out" ? "⬆️ Envoi" : "⬇️ Réception", t.peerName, t.name + " (" + fmtBytes(t.totalSize) + ")", badge(label, color)] });
      }
      if (filter !== "transfers") for (const m of data.messages) {
        const st = m.direction === "out" ? (MSG_STATUS[m.status] || "") : "Reçu";
        rows.push({ at: m.at, cells: [m.direction === "out" ? "💬 Message envoyé" : "💬 Message reçu", peerName(m.peerId), m.content.length > 90 ? m.content.slice(0, 90) + "…" : m.content, st] });
      }
      rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
      body.replaceChildren(...(rows.length ? rows.map((r) => h("tr", {}, ...r.cells.map((c) => h("td", { class: "text-break" }, c)), h("td", { class: "text-nowrap" }, fmtDate(r.at))))
        : [h("tr", {}, h("td", { colspan: "5", class: "text-center text-body-secondary py-4" }, "Aucun échange pour le moment."))]));
    }

    async function load() {
      const d = await act(() => lan.getHistory());
      if (d) { data = d; render(); }
    }

    const el = h("div", {}, h("h2", { class: "h4 mb-4" }, "Historique"), filters,
      h("div", { class: "table-responsive" }, h("table", { class: "table table-sm align-middle" },
        h("thead", {}, h("tr", {}, ...["Type", "Appareil", "Détail", "État", "Date"].map((c) => h("th", {}, c)))), body)));
    buildFilters();
    return { el, update: load };
  }

  function notificationsPage() {
    const list = h("div", { class: "list-group" });
    const el = h("div", {},
      h("div", { class: "d-flex justify-content-between align-items-center mb-4" },
        h("h2", { class: "h4 mb-0" }, "Notifications"),
        h("button", { class: "btn btn-outline-secondary btn-sm", onclick: async () => { await act(() => lan.markNotificationsRead()); state.notifications.forEach((n) => { n.read = true; }); refresh(); } }, "Tout marquer comme lu")),
      list);
    function update() {
      list.replaceChildren(...(state.notifications.length ? state.notifications.map((n) =>
        h("div", { class: "list-group-item" + (n.read ? "" : " list-group-item-primary") },
          h("div", { class: "d-flex justify-content-between" }, h("span", { class: "fw-semibold" }, n.title), h("small", { class: "text-body-secondary" }, fmtDate(n.at))),
          h("div", { class: "text-break" }, n.body))) : [emptyState("Aucune notification.")]));
    }
    return { el, update };
  }

  function settingsPage() {
    const s = state.settings || {};
    const name = h("input", { class: "form-control", value: s.deviceName || "", maxlength: "40" });
    const dir = h("input", { class: "form-control", value: s.downloadDir || "", readonly: true });
    const max = h("select", { class: "form-select" }, ...[1, 2, 3, 4, 5, 6, 8, 10].map((n) => h("option", { value: String(n), selected: n === s.maxConcurrentTransfers }, String(n))));
    const auto = h("input", { class: "form-check-input", type: "checkbox", role: "switch", id: "set-auto", checked: s.autoAcceptTrusted });
    const tray = h("input", { class: "form-check-input", type: "checkbox", role: "switch", id: "set-tray", checked: s.minimizeToTray });
    const startup = h("input", { class: "form-check-input", type: "checkbox", role: "switch", id: "set-startup", checked: s.launchAtStartup });
    const info = h("div", { class: "text-body-secondary small" }, "Chargement…");

    const sw = (input, id, label, help) => h("div", { class: "form-check form-switch mb-3" }, input,
      h("label", { class: "form-check-label", for: id }, label), help ? h("div", { class: "form-text" }, help) : null);

    const el = h("div", { class: "col-12 col-xl-8 p-0" },
      h("h2", { class: "h4 mb-4" }, "Paramètres"),
      h("div", { class: "card mb-4" }, h("div", { class: "card-body" },
        h("div", { class: "mb-3" }, h("label", { class: "form-label fw-semibold" }, "Nom de cet appareil"), name,
          h("div", { class: "form-text" }, "Les autres ordinateurs voient ce nom.")),
        h("div", { class: "mb-3" }, h("label", { class: "form-label fw-semibold" }, "Dossier de réception"),
          h("div", { class: "input-group" }, dir, h("button", { class: "btn btn-outline-secondary", onclick: async () => { const p = await act(() => lan.pickDownloadDir()); if (p) dir.value = p; } }, "Changer")),
          h("div", { class: "form-text" }, "Les fichiers reçus ne sont jamais exécutés automatiquement.")),
        h("div", { class: "mb-3" }, h("label", { class: "form-label fw-semibold" }, "Transferts simultanés"), max),
        sw(auto, "set-auto", "Accepter automatiquement les fichiers des appareils de confiance", "Par défaut, chaque réception demande votre accord."),
        sw(tray, "set-tray", "Réduire dans la zone de notification à la fermeture"),
        sw(startup, "set-startup", "Lancer LANConnect au démarrage de Windows"),
        h("button", {
          class: "btn btn-primary",
          onclick: async () => {
            const r = await act(() => lan.updateSettings({
              deviceName: name.value, downloadDir: dir.value, maxConcurrentTransfers: Number(max.value),
              autoAcceptTrusted: auto.checked, minimizeToTray: tray.checked, launchAtStartup: startup.checked,
            }), "Paramètres enregistrés");
            if (r) { state.settings = r; refresh(); }
          },
        }, "Enregistrer"))),
      h("div", { class: "card mb-4" }, h("div", { class: "card-body" }, h("h3", { class: "h6" }, "Cet appareil"), info)),
      h("div", { class: "card" }, h("div", { class: "card-body" },
        h("h3", { class: "h6" }, "Si les appareils ne se voient pas"),
        h("ul", { class: "small mb-0 ps-3" },
          h("li", {}, "Pare-feu Windows : à la première ouverture, cochez « Réseaux privés ». Sinon : Pare-feu Windows → Autoriser une application → LANConnect."),
          h("li", {}, "Réseau « public » : passez-le en « privé » dans les paramètres Wi-Fi de Windows."),
          h("li", {}, "Isolation des clients : désactivez-la dans la box ou le routeur (souvent appelée « AP isolation » ou « Wi-Fi invité »)."),
          h("li", {}, "Partage de connexion Windows : les appareils connectés doivent pouvoir communiquer entre eux."),
          h("li", {}, "Dernier recours : page « Appareils » → ajouter par adresse IP.")))));

    (async () => {
      const d = await act(() => lan.getDiagnostics());
      if (!d) return;
      info.replaceChildren(
        h("div", {}, "Identifiant : " + d.self.id),
        h("div", {}, "Empreinte du certificat : " + shortFp(d.self.fingerprint)),
        h("div", {}, "Adresses : " + (d.self.addresses.map((a) => a.address).join(", ") || "aucune")),
        h("div", {}, "Port du serveur : " + d.self.port + " · Port de découverte : " + (d.self.discoveryPort || "aucun")),
        h("div", { class: "text-break" }, "Journal : " + d.logFile));
    })();
    return { el, update: null };
  }

  const PAGE_BUILDERS = {
    dashboard: dashboardPage, devices: devicesPage, transfers: transfersPage, messages: messagesPage,
    history: historyPage, notifications: notificationsPage, settings: settingsPage,
  };
  let current = null;

  function go(pageId) {
    state.page = pageId;
    current = PAGE_BUILDERS[pageId]();
    const main = document.getElementById("main");
    main.replaceChildren(current.el);
    main.classList.toggle("p-4", pageId !== "messages");
    main.classList.toggle("p-3", pageId === "messages");
    if (pageId === "notifications") act(() => lan.markNotificationsRead()).then(() => state.notifications.forEach((n) => { n.read = true; }));
    if (pageId === "messages" && state.activePeer) {
      loadThread(state.activePeer).then(() => { current.update(); act(() => lan.markRead(state.activePeer)); reloadConversations(); });
    }
    refresh();
  }

  // ====================================================================== barre latérale et fenêtres
  function renderSidebar() {
    const unreadMsgs = state.conversations.reduce((s, c) => s + c.unread, 0);
    const unreadNotifs = state.notifications.filter((n) => !n.read).length;
    const activeTransfers = state.transfers.filter((t) => ["en_cours", "accepte", "en_attente"].includes(t.status)).length;
    const counts = { messages: unreadMsgs, notifications: unreadNotifs, transfers: activeTransfers };
    const sb = document.getElementById("sidebar");
    sb.replaceChildren(
      h("div", { class: "mb-4" },
        h("div", { class: "fs-4 fw-bold" }, "LANConnect"),
        h("div", { class: "text-body-secondary small text-truncate" }, state.self ? state.self.name : "")),
      h("div", { class: "nav nav-pills flex-column gap-1 flex-grow-1" }, ...PAGES.map((p) =>
        h("button", { class: "nav-link text-start d-flex justify-content-between align-items-center" + (state.page === p.id ? " active" : ""), onclick: () => go(p.id) },
          h("span", {}, p.icon + " " + p.label),
          counts[p.id] ? h("span", { class: "badge text-bg-danger" }, String(counts[p.id])) : null))),
      h("div", { class: "text-body-secondary small mt-3" },
        state.self && state.self.addresses && state.self.addresses[0] ? "Mon adresse : " + state.self.addresses[0].address : "Pas de réseau détecté"));
  }

  function renderPrompts() {
    const box = document.getElementById("prompts");
    if (!state.prompts.length) { box.classList.add("d-none"); box.classList.remove("d-flex"); box.replaceChildren(); return; }
    box.classList.remove("d-none"); box.classList.add("d-flex");
    box.replaceChildren(h("div", { class: "container" }, h("div", { class: "row justify-content-center" },
      h("div", { class: "col-12 col-md-10 col-lg-6 d-flex flex-column gap-3" }, ...state.prompts.map(promptCard)))));
  }

  function promptCard(p) {
    const actions = (labelNo, labelYes, onNo, onYes) => h("div", { class: "d-flex justify-content-end gap-2" },
      h("button", { class: "btn btn-outline-secondary", onclick: onNo }, labelNo),
      h("button", { class: "btn btn-success", onclick: onYes }, labelYes));

    if (p.kind === "pairing") {
      return h("div", { class: "card shadow" }, h("div", { class: "card-body d-flex flex-column gap-3" },
        h("h3", { class: "h5 mb-0" }, "Demande d'association"),
        h("div", {}, h("strong", {}, p.name), " souhaite s'associer à cet appareil."),
        h("div", { class: "display-5 fw-bold font-monospace text-center" }, fmtCode(p.code)),
        h("div", { class: "text-body-secondary small" }, "Vérifiez que ce code est identique sur l'autre ordinateur avant d'accepter."),
        p.fingerprintChanged ? h("div", { class: "alert alert-warning mb-0" }, "Cet appareil était déjà associé, mais son identité a changé (réinstallation ?). N'acceptez que si vous le reconnaissez.") : null,
        actions("Refuser", "Accepter", () => answerPairing(p, false), () => answerPairing(p, true))));
    }
    if (p.kind === "offer") {
      return h("div", { class: "card shadow" }, h("div", { class: "card-body d-flex flex-column gap-3" },
        h("h3", { class: "h5 mb-0" }, "Fichiers entrants"),
        h("div", {}, h("strong", {}, p.peerName), " veut vous envoyer « ", h("span", { class: "text-break" }, p.name), " »."),
        h("div", { class: "text-body-secondary" }, p.fileCount + " fichier(s) · " + fmtBytes(p.totalSize)),
        p.dangerous ? h("div", { class: "alert alert-danger mb-0" }, "Ce transfert contient des fichiers exécutables (.exe, .bat…). N'acceptez que si vous faites confiance à l'expéditeur.") : null,
        h("div", { class: "text-body-secondary small text-break" }, "Enregistrement dans : " + ((state.settings && state.settings.downloadDir) || "")),
        actions("Refuser", "Accepter", () => answerOffer(p, false), () => answerOffer(p, true))));
    }
    return h("div", { class: "card shadow" }, h("div", { class: "card-body d-flex flex-column gap-3" },
      h("h3", { class: "h5 mb-0" }, "Association en cours"),
      h("div", {}, "En attente de la réponse de ", h("strong", {}, p.name), "…"),
      h("div", { class: "display-5 fw-bold font-monospace text-center" }, fmtCode(p.code)),
      h("div", { class: "text-body-secondary small" }, "Sur l'autre ordinateur, vérifiez que ce même code s'affiche, puis acceptez."),
      h("div", { class: "d-flex justify-content-end" }, h("button", { class: "btn btn-outline-secondary", onclick: () => removePrompt(p.key) }, "Masquer"))));
  }

  async function answerPairing(p, accept) { removePrompt(p.key); await act(() => lan.respondPairing(p.requestId, accept), accept ? "Appareil associé" : null); }
  async function answerOffer(p, accept) { removePrompt(p.key); await act(() => lan.respondOffer(p.id, accept)); }
  function removePrompt(key) { state.prompts = state.prompts.filter((x) => x.key !== key); refresh(); }

  // ====================================================================== données
  async function loadThread(peerId) {
    const list = await act(() => lan.listMessages(peerId));
    if (list) state.messages.set(peerId, list);
  }
  async function reloadConversations() {
    const c = await act(() => lan.listConversations());
    if (c) { state.conversations = c; refresh(); }
  }
  function pushMessage(m) {
    const arr = state.messages.get(m.peerId);
    if (!arr) return;
    const i = arr.findIndex((x) => x.id === m.id);
    if (i >= 0) arr[i] = m; else arr.push(m);
  }
  async function refreshDevices() {
    const d = await act(() => lan.listDevices());
    if (d) { state.devices = d; refresh(); }
  }

  let queued = false;
  function refresh() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      renderSidebar();
      renderPrompts();
      if (current && current.update) current.update();
    });
  }

  function onEvent({ type, payload }) {
    switch (type) {
      case "devices": state.devices = payload; break;
      case "transfer": {
        const i = state.transfers.findIndex((t) => t.id === payload.id);
        if (i >= 0) state.transfers[i] = payload; else state.transfers.unshift(payload);
        break;
      }
      case "message":
        pushMessage(payload);
        if (payload.direction === "in" && state.page === "messages" && state.activePeer === payload.peerId) act(() => lan.markRead(payload.peerId));
        reloadConversations();
        break;
      case "message-update": pushMessage(payload); break;
      case "conversations": state.conversations = payload; break;
      case "prompt-pairing":
        state.prompts.push({ kind: "pairing", key: "p-" + payload.requestId, ...payload });
        break;
      case "prompt-offer":
        state.prompts.push({ kind: "offer", key: "o-" + payload.id, ...payload });
        break;
      case "prompt-close":
        state.prompts = state.prompts.filter((x) => x.key !== "p-" + payload.id && x.key !== "o-" + payload.id);
        break;
      case "pairing-outgoing":
        state.prompts = state.prompts.filter((x) => x.key !== "w-" + payload.deviceId);
        state.prompts.push({ kind: "wait", key: "w-" + payload.deviceId, ...payload });
        break;
      case "pairing-result":
        state.prompts = state.prompts.filter((x) => x.key !== "w-" + payload.deviceId);
        state.pairingPending.delete(payload.deviceId);
        toast(payload.accepted ? payload.name + " est maintenant un appareil de confiance." : payload.name + " a refusé l'association.", payload.accepted ? "success" : "warning");
        break;
      case "notification":
        state.notifications.unshift(payload);
        if (payload.kind !== "message" || state.page !== "messages") toast(payload.title + " — " + payload.body, "info");
        break;
      case "settings": state.settings = payload; break;
      default: break;
    }
    refresh();
  }

  // ====================================================================== démarrage
  async function start() {
    const dark = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => document.documentElement.setAttribute("data-bs-theme", dark.matches ? "dark" : "light");
    applyTheme();
    if (dark.addEventListener) dark.addEventListener("change", applyTheme);

    // Empêche le navigateur d'ouvrir un fichier déposé en dehors d'une zone prévue.
    window.addEventListener("dragover", (e) => e.preventDefault());
    window.addEventListener("drop", (e) => e.preventDefault());

    try {
      const [self, devices, transfers, convs, notifs, settings] = await Promise.all([
        lan.getSelf(), lan.listDevices(), lan.listTransfers(), lan.listConversations(), lan.listNotifications(), lan.getSettings(),
      ]);
      Object.assign(state, { self, devices, transfers, conversations: convs, notifications: notifs, settings });
    } catch (e) {
      toast("Chargement impossible : " + e.message, "danger");
    }
    lan.onEvent(onEvent);
    go("dashboard");
    setInterval(() => { if (state.page === "devices" || state.page === "dashboard" || state.page === "messages") refreshDevices(); }, 5000);
    setTimeout(refresh, 13000); // affiche l'aide réseau si aucun appareil n'est apparu
  }

  start();
})();
