"use strict";
// Journal simple : un fichier lanconnect.log (rotation à 1 Mo) + la console.
const fs = require("fs");
const path = require("path");

function createLogger(dir, { toConsole = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "lanconnect.log");
  try {
    if (fs.statSync(file).size > 1_000_000) fs.renameSync(file, file + ".1");
  } catch (_) { /* pas de fichier : rien à faire */ }

  function write(level, message) {
    const text = message instanceof Error ? message.stack || message.message : String(message);
    const line = `${new Date().toISOString()} [${level}] ${text}\n`;
    try { fs.appendFileSync(file, line); } catch (_) { /* ignoré */ }
    if (toConsole) (level === "error" ? console.error : console.log)(line.trimEnd());
  }

  return {
    file,
    info: (m) => write("info", m),
    warn: (m) => write("warn", m),
    error: (m) => write("error", m),
  };
}

module.exports = { createLogger };
