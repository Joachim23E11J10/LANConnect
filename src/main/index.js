"use strict";
// Processus principal Electron : crée la fenêtre, lance le cœur LANConnect et relie l'interface par IPC sécurisé.
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, Tray, Menu, nativeImage, session } = require("electron");
const os = require("os");
const path = require("path");
const { LanConnect } = require("../core/lanconnect");

// Lancer une 2e instance sur le même PC (pour tester) : npm run start:2
const instanceArg = process.argv.find((a) => a.startsWith("--instance="));
const instance = instanceArg ? instanceArg.split("=")[1].replace(/[^0-9A-Za-z_-]/g, "").slice(0, 8) : null;
if (instance) app.setPath("userData", app.getPath("userData") + "-" + instance);

if (!instance && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let core = null;
let win = null;
let tray = null;
let quitting = false;
let stopped = false;

const ICON = path.join(__dirname, "..", "..", "assets", "icon.png");

// ---------- Fenêtre ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 720, minWidth: 900, minHeight: 600,
    show: false, title: "LANConnect", icon: ICON,
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true,   // l'interface ne peut pas toucher à Node.js
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.once("ready-to-show", () => win.show());
  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));

  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  win.on("close", (e) => {
    if (!quitting && core && core.settings().minimizeToTray) { e.preventDefault(); win.hide(); }
  });
  win.on("closed", () => { win = null; });
}

function showWindow() {
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  try {
    const img = nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip("LANConnect");
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Ouvrir LANConnect", click: showWindow },
      { type: "separator" },
      { label: "Quitter", click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on("click", showWindow);
  } catch (e) {
    core && core.logger.warn("Icône de zone de notification indisponible : " + e.message);
  }
}

// ---------- IPC (toutes les entrées venant de l'interface sont validées) ----------
const str = (v, max = 500) => {
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new Error("Paramètre invalide");
  return v;
};
const bool = (v) => !!v;

function handle(name, fn) {
  ipcMain.handle("lan:" + name, async (event, ...args) => {
    const url = event.senderFrame ? event.senderFrame.url : "";
    if (!url.startsWith("file://")) throw new Error("Origine refusée");
    return fn(...args);
  });
}

function registerIpc() {
  handle("self:get", () => core.getSelf());
  handle("devices:list", () => core.listDevices());
  handle("devices:addManual", (ip, port) => core.addManualDevice(str(ip, 20), port));
  handle("devices:pair", (id) => core.pair(str(id, 64)));
  handle("devices:unpair", (id) => core.unpair(str(id, 64)));
  handle("pairing:respond", (rid, accept) => core.respondPairing(str(rid, 64), bool(accept)));

  handle("transfers:list", () => core.listTransfers());
  handle("transfers:pick", async (deviceId, kind) => {
    str(deviceId, 64);
    const props = kind === "folder" ? ["openDirectory"] : ["openFile", "multiSelections"];
    const r = await dialog.showOpenDialog(win, { title: kind === "folder" ? "Choisir un dossier à envoyer" : "Choisir des fichiers à envoyer", properties: props });
    if (r.canceled || !r.filePaths.length) return null;
    return core.sendFiles(deviceId, r.filePaths);
  });
  handle("transfers:sendPaths", (deviceId, paths) => {
    str(deviceId, 64);
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > 500) throw new Error("Paramètre invalide");
    const clean = paths.map((p) => str(p, 4096)).filter((p) => path.isAbsolute(p));
    return core.sendFiles(deviceId, clean);
  });
  handle("transfers:respond", (id, accept) => core.respondOffer(str(id, 64), bool(accept)));
  handle("transfers:cancel", (id) => core.cancelTransfer(str(id, 64)));
  handle("transfers:resume", (id) => core.resumeTransfer(str(id, 64)));
  handle("transfers:reveal", (id) => {
    const rec = core.store.getTransfer(str(id, 64));
    if (rec && rec.direction === "in" && rec.showPath) shell.showItemInFolder(rec.showPath);
    else shell.openPath(core.settings().downloadDir);
    return true;
  });

  handle("messages:list", (peerId) => core.listMessages(str(peerId, 64)));
  handle("messages:send", (peerId, text) => core.sendMessage(str(peerId, 64), str(text, 9000)));
  handle("messages:markRead", (peerId) => core.markRead(str(peerId, 64)));
  handle("messages:conversations", () => core.listConversations());

  handle("notifications:list", () => core.listNotifications());
  handle("notifications:markRead", () => core.markNotificationsRead());

  handle("settings:get", () => core.settings());
  handle("settings:update", (patch) => {
    const s = core.updateSettings(patch && typeof patch === "object" ? patch : {});
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!s.launchAtStartup });
    return s;
  });
  handle("settings:pickDownloadDir", async () => {
    const r = await dialog.showOpenDialog(win, { title: "Dossier de réception", properties: ["openDirectory", "createDirectory"] });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });

  handle("app:openExternal", (url) => {
    const u = new URL(str(url, 2048));
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Lien refusé");
    return shell.openExternal(u.toString());
  });
  handle("diagnostics:get", () => ({ self: core.getSelf(), logFile: core.logger.file, version: app.getVersion(), platform: process.platform }));
  handle("history:get", () => ({
    transfers: core.listTransfers(),
    messages: core.store.allMessages().slice(-500),
  }));
}

// ---------- Événements du cœur → interface + notifications Windows ----------
function forwardEvents() {
  core.on("event", ({ type, payload }) => {
    if (win && !win.isDestroyed()) win.webContents.send("lan:event", { type, payload });

    if (type === "notification" && Notification.isSupported() && (!win || !win.isVisible() || !win.isFocused())) {
      const n = new Notification({ title: payload.title, body: payload.body, icon: ICON });
      n.on("click", showWindow);
      n.show();
      if (win && !win.isDestroyed()) win.flashFrame(true);
    }
  });
}

// ---------- Démarrage ----------
app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  const suffix = instance ? "-" + instance : "";
  core = new LanConnect({
    dataDir: path.join(app.getPath("userData"), "lanconnect"),
    downloadDir: path.join(app.getPath("downloads"), "LANConnect" + suffix),
    deviceName: os.hostname() + (instance ? ` (${instance})` : ""),
    consoleLog: !app.isPackaged,
  });
  try {
    await core.start();
  } catch (e) {
    dialog.showErrorBox("LANConnect ne peut pas démarrer", String(e && e.message ? e.message : e));
    app.exit(1);
    return;
  }
  registerIpc();
  forwardEvents();
  createWindow();
  createTray();
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!core.settings().launchAtStartup });
});

app.on("second-instance", showWindow);
app.on("activate", showWindow);
app.on("window-all-closed", () => { if (!quitting) { quitting = true; app.quit(); } });

app.on("before-quit", (e) => {
  quitting = true;
  if (!stopped && core) {
    e.preventDefault();
    stopped = true;
    core.stop().catch(() => {}).finally(() => app.quit());
  }
});
