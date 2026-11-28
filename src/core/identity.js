"use strict";
// Identité de l'appareil : identifiant unique + certificat TLS auto-signé (courbe elliptique, rapide à générer).
// L'empreinte (SHA-256) du certificat sert de "preuve d'identité" lors de l'appairage.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const selfsigned = require("selfsigned");
const { fpOfPem } = require("./security");

async function loadOrCreateIdentity(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const idFile = path.join(dir, "identity.json");
  const keyFile = path.join(dir, "tls-key.pem");
  const certFile = path.join(dir, "tls-cert.pem");

  try {
    const meta = JSON.parse(fs.readFileSync(idFile, "utf8"));
    const key = fs.readFileSync(keyFile, "utf8");
    const cert = fs.readFileSync(certFile, "utf8");
    if (meta.deviceId && key && cert) {
      return { deviceId: meta.deviceId, key, cert, fingerprint: fpOfPem(cert) };
    }
  } catch (_) { /* première utilisation : on génère */ }

  const deviceId = crypto.randomUUID();
  const pems = await selfsigned.generate([{ name: "commonName", value: "LANConnect-" + deviceId.slice(0, 8) }], {
    keyType: "ec",
    curve: "P-256",
    algorithm: "sha256",
    // Date de début ancienne : évite les erreurs si l'horloge d'un PC est mal réglée.
    notBeforeDate: new Date("2020-01-01T00:00:00Z"),
    notAfterDate: new Date("2046-01-01T00:00:00Z"),
    extensions: [{ name: "basicConstraints", cA: true }],
  });

  fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
  fs.writeFileSync(certFile, pems.cert);
  fs.writeFileSync(idFile, JSON.stringify({ deviceId, createdAt: new Date().toISOString() }));
  return { deviceId, key: pems.private, cert: pems.cert, fingerprint: fpOfPem(pems.cert) };
}

module.exports = { loadOrCreateIdentity };
