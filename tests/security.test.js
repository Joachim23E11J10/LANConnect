"use strict";
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const S = require("../src/core/security");

test("sanitizeSegment : caractères interdits, noms réservés, points finaux", () => {
  assert.strictEqual(S.sanitizeSegment('a<b>c:d"e|f?g*h'), "a_b_c_d_e_f_g_h");
  assert.strictEqual(S.sanitizeSegment("CON"), "_CON");
  assert.strictEqual(S.sanitizeSegment("nul.txt"), "_nul.txt");
  assert.strictEqual(S.sanitizeSegment("fichier. "), "fichier");
  assert.strictEqual(S.sanitizeSegment("..."), "_");
  assert.throws(() => S.sanitizeSegment(".."));
  assert.throws(() => S.sanitizeSegment("."));
  assert.throws(() => S.sanitizeSegment(""));
});

test("sanitizeRelPath : refuse les chemins qui sortent du dossier", () => {
  assert.deepStrictEqual(S.sanitizeRelPath("dossier/sous/f.txt"), ["dossier", "sous", "f.txt"]);
  assert.throws(() => S.sanitizeRelPath("../evil.txt"));
  assert.throws(() => S.sanitizeRelPath("a/../../evil.txt"));
  assert.throws(() => S.sanitizeRelPath("/etc/passwd"));
  assert.throws(() => S.sanitizeRelPath("C:/Windows/x"));
  assert.throws(() => S.sanitizeRelPath("a//b"));
  assert.throws(() => S.sanitizeRelPath("a\0b"));
});

test("safeJoin : reste dans le dossier racine", () => {
  const root = path.resolve("/tmp/racine");
  assert.ok(S.safeJoin(root, ["a", "b.txt"]).startsWith(root + path.sep));
  assert.throws(() => S.safeJoin(root, ["..", "x"]));
});

test("validateOffer : cohérence des tailles et des index", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  const ok = S.validateOffer({ id, name: "x", isFolder: false, totalSize: 3, files: [{ index: 0, rel: "a.txt", size: 3 }], dirs: [] });
  assert.strictEqual(ok.totalSize, 3);
  assert.throws(() => S.validateOffer({ id, name: "x", totalSize: 4, files: [{ index: 0, rel: "a.txt", size: 3 }] }));
  assert.throws(() => S.validateOffer({ id, name: "x", totalSize: 3, files: [{ index: 1, rel: "a.txt", size: 3 }] }));
  assert.throws(() => S.validateOffer({ id, name: "x", totalSize: 6, files: [{ index: 0, rel: "A.txt", size: 3 }, { index: 1, rel: "a.TXT", size: 3 }] }));
  assert.throws(() => S.validateOffer({ id, name: "x", totalSize: 1, files: [{ index: 0, rel: "../a", size: 1 }] }));
  assert.throws(() => S.validateOffer({ id: "pas-un-uuid", name: "x", totalSize: 0, files: [], dirs: ["d"] }));
});

test("code d'appairage identique des deux côtés", () => {
  assert.strictEqual(S.derivePairingCode("AA:BB", "CC:DD"), S.derivePairingCode("ccdd", "aabb"));
  assert.match(S.derivePairingCode("a", "b"), /^\d{6}$/);
});

test("fichiers dangereux signalés", () => {
  assert.ok(S.isDangerous("setup.EXE"));
  assert.ok(!S.isDangerous("photo.jpg"));
});
