"use strict";
// Fonctions de sécurité : noms de fichiers, chemins, empreintes, validation.
const crypto = require("crypto");
const path = require("path");
const C = require("./constants");

// ---------- Empreintes de certificats ----------
const normFp = (s) => String(s || "").replace(/:/g, "").toLowerCase();
const fpOfDer = (der) => crypto.createHash("sha256").update(der).digest("hex");
const fpOfPem = (pem) => normFp(new crypto.X509Certificate(pem).fingerprint256);

function pemFromDer(der) {
  const b64 = der.toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

// Code à 6 chiffres identique sur les deux PC (calculé à partir des deux empreintes).
// Si quelqu'un s'interpose dans la connexion, les deux codes seront différents.
function derivePairingCode(fpA, fpB) {
  const [a, b] = [normFp(fpA), normFp(fpB)].sort();
  const h = crypto.createHash("sha256").update(a + ":" + b).digest("hex");
  const n = parseInt(h.slice(0, 8), 16) % 1000000;
  return String(n).padStart(6, "0");
}

// ---------- Noms de fichiers et chemins ----------
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

// Nettoie UN segment de chemin (un nom de fichier ou de dossier).
function sanitizeSegment(seg) {
  if (typeof seg !== "string") throw new Error("Nom invalide");
  if (seg === "" || seg === "." || seg === "..") throw new Error("Nom interdit");
  let s = seg.replace(/[<>:"|?*\\\x00-\x1f]/g, "_");
  s = s.replace(/[. ]+$/, "");
  if (s === "") s = "_";
  if (WIN_RESERVED.test(s)) s = "_" + s;
  if (s.length > 200) {
    const ext = path.extname(s).slice(0, 20);
    s = s.slice(0, 200 - ext.length) + ext;
  }
  return s;
}

// Nettoie un chemin relatif reçu du réseau ("dossier/sous/fichier.txt").
// Refuse tout ce qui ressemble à une sortie du dossier de réception.
function sanitizeRelPath(rel) {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 1024 || rel.includes("\0")) {
    throw new Error("Chemin invalide");
  }
  if (rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) throw new Error("Chemin absolu interdit");
  return rel.split("/").map(sanitizeSegment);
}

// Assemble root + segments et vérifie que le résultat reste DANS root.
function safeJoin(root, parts) {
  const rootResolved = path.resolve(root);
  const full = path.resolve(rootResolved, ...parts);
  if (full !== rootResolved && !full.startsWith(rootResolved + path.sep)) {
    throw new Error("Chemin hors du dossier de réception");
  }
  return full;
}

function isDangerous(name) {
  return C.DANGEROUS_EXTENSIONS.includes(path.extname(String(name)).toLowerCase());
}

// ---------- Validation ----------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === "string" && UUID_RE.test(v);

class ValidationError extends Error {}

function validateOffer(body) {
  const fail = (m) => { throw new ValidationError(m); };
  if (!body || typeof body !== "object") fail("Requête invalide");
  if (!isUuid(body.id)) fail("Identifiant de transfert invalide");
  if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 255) fail("Nom invalide");
  if (!Array.isArray(body.files) || body.files.length > C.MAX_FILES_PER_TRANSFER) fail("Liste de fichiers invalide");
  const dirsIn = body.dirs === undefined ? [] : body.dirs;
  if (!Array.isArray(dirsIn) || dirsIn.length > C.MAX_FILES_PER_TRANSFER) fail("Liste de dossiers invalide");
  if (body.files.length === 0 && dirsIn.length === 0) fail("Transfert vide");

  let total = 0;
  const files = body.files.map((f, i) => {
    if (!f || f.index !== i) fail("Index de fichier invalide");
    if (!Number.isSafeInteger(f.size) || f.size < 0) fail("Taille invalide");
    let parts;
    try { parts = sanitizeRelPath(f.rel); } catch (e) { fail(e.message); }
    total += f.size;
    return { index: i, rel: parts.join("/"), size: f.size, done: false };
  });
  const dirs = dirsIn.map((d) => {
    try { return sanitizeRelPath(d).join("/"); } catch (e) { fail(e.message); }
  });

  const seen = new Set();
  for (const f of files) {
    const key = f.rel.toLowerCase();
    if (seen.has(key)) fail("Chemins en double");
    seen.add(key);
  }
  if (!Number.isSafeInteger(body.totalSize) || body.totalSize !== total) fail("Taille totale incohérente");

  return {
    id: body.id.toLowerCase(),
    name: body.name.trim(),
    isFolder: !!body.isFolder,
    files, dirs, totalSize: total,
  };
}

function validateMessageBody(body) {
  if (!body || typeof body !== "object") throw new ValidationError("Requête invalide");
  if (!isUuid(body.messageId)) throw new ValidationError("Identifiant de message invalide");
  if (typeof body.content !== "string" || body.content.length === 0 || body.content.length > C.MAX_MESSAGE_LENGTH) {
    throw new ValidationError("Contenu invalide");
  }
  return { id: body.messageId.toLowerCase(), content: body.content, timestamp: String(body.timestamp || "").slice(0, 40) };
}

module.exports = {
  normFp, fpOfDer, fpOfPem, pemFromDer, derivePairingCode,
  sanitizeSegment, sanitizeRelPath, safeJoin, isDangerous,
  isUuid, ValidationError, validateOffer, validateMessageBody,
};
