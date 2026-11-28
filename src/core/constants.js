"use strict";
// Constantes partagées par tous les modules du cœur de LANConnect.
const pkg = require("../../package.json");

module.exports = {
  APP_NAME: "LANConnect",
  APP_VERSION: pkg.version,
  PROTOCOL_VERSION: 1,

  // Découverte : ports UDP écoutés (le premier libre est utilisé).
  // Plusieurs instances sur le même PC peuvent ainsi se voir (utile pour tester).
  DISCOVERY_PORTS: [45820, 45821, 45822, 45823, 45824],
  ANNOUNCE_INTERVAL_MS: 3000,
  OFFLINE_AFTER_MS: 10000,
  PURGE_AFTER_MS: 5 * 60 * 1000,

  // Serveur HTTPS (TCP) : on essaie 45821, puis les ports suivants.
  SERVER_PORT_START: 45821,
  SERVER_PORT_TRIES: 10,

  PAIR_TIMEOUT_MS: 120000,
  OFFER_TIMEOUT_MS: 90000,

  MAX_MESSAGE_LENGTH: 8000,
  MAX_JSON_BYTES: 16 * 1024 * 1024,
  MAX_FILES_PER_TRANSFER: 20000,
  MIN_FREE_SPACE_BYTES: 50 * 1024 * 1024,
  PART_EXTENSION: ".lcpart",

  // Extensions signalées comme potentiellement dangereuses à la réception.
  DANGEROUS_EXTENSIONS: [
    ".exe", ".bat", ".cmd", ".com", ".scr", ".msi", ".ps1", ".vbs",
    ".js", ".jar", ".lnk", ".reg", ".dll", ".hta", ".wsf",
  ],
};
