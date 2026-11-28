"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { request } = require("../src/core/peer-client");
const H = require("./helpers");

let A, B;
const events = [];

test.before(async () => {
  A = await H.createCore("PC-ALPHA");
  B = await H.createCore("PC-BETA");
  A.on("event", (e) => events.push(["A", e.type]));
});
test.after(async () => { await A.stop(); await B.stop(); });

test("1. découverte mutuelle sans saisir d'IP", async () => {
  await H.waitFor(() => A.isOnline(B.identity.deviceId) && B.isOnline(A.identity.deviceId), 10000, "découverte");
  const devA = A.listDevices().find((d) => d.id === B.identity.deviceId);
  assert.strictEqual(devA.name, "PC-BETA");
  assert.strictEqual(devA.state, "non_approuve");
});

test("2. appareil non approuvé : accès refusé aux routes protégées", async () => {
  const d = A.discovery.get(B.identity.deviceId);
  const res = await request({ address: d.address, port: d.port, identity: A.identity, method: "POST", path: "/message", json: { messageId: crypto.randomUUID(), content: "salut" } });
  assert.strictEqual(res.status, 403);
  assert.strictEqual(B.listMessages(A.identity.deviceId).length, 0);
  const res2 = await request({ address: d.address, port: d.port, identity: A.identity, path: "/transfer/x/status" });
  assert.strictEqual(res2.status, 403);
});

test("3. appairage refusé puis accepté, codes identiques", async () => {
  const refuser = (e) => { if (e.type === "prompt-pairing") B.respondPairing(e.payload.requestId, false); };
  B.on("event", refuser);
  const r1 = await A.pair(B.identity.deviceId);
  assert.strictEqual(r1.accepted, false);
  assert.strictEqual(A.store.getTrusted(B.identity.deviceId), null);
  B.removeAllListeners("event");

  let codeA = null, codeB = null;
  A.on("event", (e) => { if (e.type === "pairing-outgoing") codeA = e.payload.code; });
  B.on("event", (e) => { if (e.type === "prompt-pairing") { codeB = e.payload.code; B.respondPairing(e.payload.requestId, true); } });
  const r2 = await A.pair(B.identity.deviceId);
  assert.strictEqual(r2.accepted, true);
  assert.ok(codeA && codeA === codeB, "les codes doivent être identiques");
  assert.ok(A.store.getTrusted(B.identity.deviceId));
  assert.ok(B.store.getTrusted(A.identity.deviceId));
  B.removeAllListeners("event");
  H.autoRespond(B);
  H.autoRespond(A);
});

test("4. message instantané + accusé de réception + lu", async () => {
  const m = await A.sendMessage(B.identity.deviceId, "Bonjour !");
  await H.waitFor(() => A.store.getMessage(m.id).status === "delivered", 5000, "livraison");
  const inB = B.listMessages(A.identity.deviceId);
  assert.strictEqual(inB.length, 1);
  assert.strictEqual(inB[0].content, "Bonjour !");
  assert.strictEqual(B.listConversations()[0].unread, 1);
  B.markRead(A.identity.deviceId);
  await H.waitFor(() => A.store.getMessage(m.id).status === "read", 5000, "accusé de lecture");
  assert.strictEqual(B.listConversations()[0].unread, 0);
});

test("5. envoi d'un dossier : arborescence, dossier vide, fichier vide, SHA-256", async () => {
  const src = path.join(A.base, "projet");
  fs.mkdirSync(path.join(src, "sous", "profond"), { recursive: true });
  fs.mkdirSync(path.join(src, "vide"));
  fs.writeFileSync(path.join(src, "a.txt"), "bonjour");
  fs.writeFileSync(path.join(src, "zero.bin"), "");
  fs.writeFileSync(path.join(src, "sous", "b.bin"), crypto.randomBytes(300000));
  fs.writeFileSync(path.join(src, "sous", "profond", "c: *?.txt"), "caractères spéciaux"); // nom invalide sous Windows

  const v = await A.sendFiles(B.identity.deviceId, [src]);
  await H.waitFor(() => A.store.getTransfer(v.id).status === "termine", 10000, "envoi terminé");
  await H.waitFor(() => B.store.getTransfer(v.id).status === "termine", 5000, "réception terminée");

  const dest = path.join(B.base, "recus", "projet");
  assert.deepStrictEqual(H.walk(dest), ["a.txt", "sous/", "sous/b.bin", "sous/profond/", "sous/profond/c_ __.txt".replace("c_ __", "c_ __"), "vide/", "zero.bin"].sort());
  assert.strictEqual(H.sha256(path.join(dest, "sous", "b.bin")), H.sha256(path.join(src, "sous", "b.bin")));
  assert.strictEqual(fs.statSync(path.join(dest, "zero.bin")).size, 0);
  assert.ok(!fs.readdirSync(path.join(dest, "sous")).some((n) => n.endsWith(".lcpart")));

  // Un second envoi du même dossier ne doit rien écraser.
  const v2 = await A.sendFiles(B.identity.deviceId, [src]);
  await H.waitFor(() => A.store.getTransfer(v2.id).status === "termine", 10000, "second envoi");
  assert.ok(fs.existsSync(path.join(B.base, "recus", "projet (1)", "a.txt")));
});

test("6. refus de réception : aucun fichier enregistré", async () => {
  B.removeAllListeners("event");
  B.on("event", (e) => { if (e.type === "prompt-offer") B.respondOffer(e.payload.id, false); });
  const f = path.join(A.base, "secret.txt");
  fs.writeFileSync(f, "ne pas enregistrer");
  const v = await A.sendFiles(B.identity.deviceId, [f]);
  await H.waitFor(() => A.store.getTransfer(v.id).status === "refuse", 5000, "refus");
  assert.ok(!fs.existsSync(path.join(B.base, "recus", "secret.txt")));
  assert.strictEqual(B.store.getTransfer(v.id).status, "refuse");
  B.removeAllListeners("event");
  H.autoRespond(B);
});

test("7. chemin malveillant (../) rejeté, rien écrit hors du dossier", async () => {
  const d = A.discovery.get(B.identity.deviceId);
  const res = await A.peerRequest(B.identity.deviceId, {
    method: "POST", path: "/transfer/offer",
    json: { id: crypto.randomUUID(), name: "x", isFolder: false, totalSize: 4, files: [{ index: 0, rel: "../../evil.txt", size: 4 }], dirs: [] },
  });
  assert.strictEqual(res.status, 400);
  assert.ok(!fs.existsSync(path.join(B.base, "evil.txt")));
  assert.ok(d);
});

test("8. gros fichier : reprise après coupure, RAM stable, SHA-256 identique", async () => {
  const big = path.join(A.base, "gros.bin");
  const fd = fs.openSync(big, "w");
  const chunk = crypto.randomBytes(1024 * 1024);
  for (let i = 0; i < 60; i++) fs.writeSync(fd, chunk);
  fs.closeSync(fd); // 60 Mo

  const rss0 = process.memoryUsage().rss;
  const v = await A.sendFiles(B.identity.deviceId, [big]);

  await H.waitFor(() => { const r = A.store.getTransfer(v.id); return r.transferred > 8 * 1024 * 1024; }, 10000, "début du transfert");
  A.transfers._simulateDrop(v.id); // coupure réseau simulée
  await H.waitFor(() => A.store.getTransfer(v.id).status === "en_pause", 10000, "mise en pause");

  const part = path.join(B.base, "recus", "gros.bin.lcpart");
  const partial = fs.statSync(part).size;
  assert.ok(partial > 0 && partial < 60 * 1024 * 1024, "un fichier partiel doit exister : " + partial);

  // La reprise automatique peut déjà être en cours (réapparition de l'appareil) : on laisse faire.
  try { await A.resumeTransfer(v.id); } catch (_) { /* déjà relancé */ }
  await H.waitFor(() => A.store.getTransfer(v.id).status === "termine", 30000, "reprise terminée");
  await H.waitFor(() => B.store.getTransfer(v.id).status === "termine", 10000, "réception terminée");
  assert.strictEqual(H.sha256(path.join(B.base, "recus", "gros.bin")), H.sha256(big));
  assert.ok(!fs.existsSync(part));
  const grown = (process.memoryUsage().rss - rss0) / 1024 / 1024;
  assert.ok(grown < 150, "RAM : +" + grown.toFixed(0) + " Mo (deux appareils dans le même processus)");
});

test("9. empreinte modifiée : connexion refusée (anti-usurpation)", async () => {
  const t = A.store.getTrusted(B.identity.deviceId);
  const real = t.certPem;
  const fake = await require("selfsigned").generate([{ name: "commonName", value: "intrus" }], { keyType: "ec", algorithm: "sha256", extensions: [{ name: "basicConstraints", cA: true }] });
  t.certPem = fake.cert;
  A.invalidateAgent(B.identity.deviceId);
  await assert.rejects(() => A.peerRequest(B.identity.deviceId, { method: "POST", path: "/message", json: {} }));
  t.certPem = real;
  A.invalidateAgent(B.identity.deviceId);
  const ok = await A.peerRequest(B.identity.deviceId, { method: "POST", path: "/message/read", json: { ids: [] } });
  assert.strictEqual(ok.status, 200);
});

test("10. retrait d'un appareil de confiance : l'autre le sait et refuse", async () => {
  await A.unpair(B.identity.deviceId);
  assert.strictEqual(A.store.getTrusted(B.identity.deviceId), null);
  assert.strictEqual(B.store.getTrusted(A.identity.deviceId), null);
  const d = A.discovery.get(B.identity.deviceId);
  const res = await request({ address: d.address, port: d.port, identity: A.identity, method: "POST", path: "/message", json: { messageId: crypto.randomUUID(), content: "x" } });
  assert.strictEqual(res.status, 403);
});
