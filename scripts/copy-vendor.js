"use strict";
// Copie le CSS de Bootstrap dans src/renderer/vendor (exécuté automatiquement après `npm install`).
const fs = require("fs");
const path = require("path");

const src = path.join(__dirname, "..", "node_modules", "bootstrap", "dist", "css", "bootstrap.min.css");
const destDir = path.join(__dirname, "..", "src", "renderer", "vendor");

if (!fs.existsSync(src)) {
  console.log("[copy-vendor] Bootstrap introuvable : exécutez `npm install` pour l'installer.");
  process.exit(0);
}
fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(src, path.join(destDir, "bootstrap.min.css"));
console.log("[copy-vendor] bootstrap.min.css copié.");
