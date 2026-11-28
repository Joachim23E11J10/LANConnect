"use strict";
// Pont sécurisé entre l'interface (renderer) et le processus principal.
// L'interface n'a accès QU'À cette liste de fonctions, jamais à Node.js.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

async function call(name, ...args) {
  try {
    return await ipcRenderer.invoke("lan:" + name, ...args);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
    throw new Error(msg);
  }
}

contextBridge.exposeInMainWorld("lan", {
  getSelf: () => call("self:get"),

  listDevices: () => call("devices:list"),
  addManualDevice: (ip, port) => call("devices:addManual", ip, port),
  pairDevice: (id) => call("devices:pair", id),
  unpairDevice: (id) => call("devices:unpair", id),
  respondPairing: (requestId, accept) => call("pairing:respond", requestId, accept),

  listTransfers: () => call("transfers:list"),
  pickAndSend: (deviceId, kind) => call("transfers:pick", deviceId, kind),
  sendPaths: (deviceId, paths) => call("transfers:sendPaths", deviceId, paths),
  respondOffer: (id, accept) => call("transfers:respond", id, accept),
  cancelTransfer: (id) => call("transfers:cancel", id),
  resumeTransfer: (id) => call("transfers:resume", id),
  revealTransfer: (id) => call("transfers:reveal", id),

  listMessages: (peerId) => call("messages:list", peerId),
  sendMessage: (peerId, text) => call("messages:send", peerId, text),
  markRead: (peerId) => call("messages:markRead", peerId),
  listConversations: () => call("messages:conversations"),

  listNotifications: () => call("notifications:list"),
  markNotificationsRead: () => call("notifications:markRead"),

  getSettings: () => call("settings:get"),
  updateSettings: (patch) => call("settings:update", patch),
  pickDownloadDir: () => call("settings:pickDownloadDir"),

  openExternal: (url) => call("app:openExternal", url),
  getDiagnostics: () => call("diagnostics:get"),
  getHistory: () => call("history:get"),

  // Glisser-déposer : récupère le chemin réel d'un fichier déposé.
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch (_) { return file && file.path ? file.path : ""; }
  },

  onEvent: (cb) => {
    const listener = (_e, msg) => cb(msg);
    ipcRenderer.on("lan:event", listener);
    return () => ipcRenderer.removeListener("lan:event", listener);
  },
});
