"use strict";
// LANConnect en mode console (sans Electron) : pratique pour tester le réseau.
// Exemple, dans deux terminaux :
//   node scripts/cli.js --name PC-A --data data/a
//   node scripts/cli.js --name PC-B --data data/b
const path = require("path");
const readline = require("readline");
const { LanConnect } = require("../src/core/lanconnect");

function arg(name, def) {
  const i = process.argv.indexOf("--" + name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

(async () => {
  const dataDir = path.resolve(arg("data", "data/cli"));
  const core = new LanConnect({
    dataDir, downloadDir: path.resolve(arg("downloads", path.join(dataDir, "recus"))),
    deviceName: arg("name", "PC-CLI"), consoleLog: false,
  });
  await core.start();
  const me = core.getSelf();
  console.log(`LANConnect console — ${me.name} (port ${me.port}). Tapez "help".`);

  const pending = []; // demandes en attente de réponse (y / n)
  core.on("event", ({ type, payload: p }) => {
    if (type === "prompt-pairing") { pending.push({ kind: "pairing", id: p.requestId }); console.log(`\n[?] ${p.name} demande une association. Code : ${p.code}. Accepter ? (y/n)`); }
    else if (type === "prompt-offer") { pending.push({ kind: "offer", id: p.id }); console.log(`\n[?] ${p.peerName} veut envoyer « ${p.name} » (${p.fileCount} fichier(s), ${p.totalSize} octets). Accepter ? (y/n)`); }
    else if (type === "prompt-close") { const i = pending.findIndex((x) => x.id === p.id); if (i >= 0) pending.splice(i, 1); }
    else if (type === "pairing-outgoing") console.log(`\n[…] Association avec ${p.name} — code ${p.code}. Vérifiez qu'il est identique sur l'autre PC.`);
    else if (type === "pairing-result") console.log(`\n[✓] Association ${p.accepted ? "acceptée" : "refusée"} par ${p.name}.`);
    else if (type === "message" && p.direction === "in") console.log(`\n[💬] ${core.listDevices().find((d) => d.id === p.peerId)?.name || p.peerId} : ${p.content}`);
    else if (type === "transfer" && ["termine", "refuse", "echoue", "annule", "en_pause"].includes(p.status)) console.log(`\n[📁] ${p.direction === "out" ? "Envoi" : "Réception"} « ${p.name} » : ${p.status}${p.error ? " — " + p.error : ""}`);
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
  rl.prompt();
  rl.on("line", async (line) => {
    const [cmd, ...rest] = line.trim().split(/\s+/);
    const devs = core.listDevices();
    const dev = (n) => { const d = devs[Number(n) - 1]; if (!d) throw new Error("Numéro d'appareil invalide (tapez devices)"); return d; };
    try {
      switch (cmd) {
        case "help": console.log("devices | pair <n> | send <n> <chemin> | msg <n> <texte> | transfers | y | n | quit"); break;
        case "devices": devs.forEach((d, i) => console.log(`${i + 1}. ${d.name}  ${d.address || "-"}:${d.port || "-"}  [${d.state}]`)); if (!devs.length) console.log("Aucun appareil."); break;
        case "pair": console.log(await core.pair(dev(rest[0]).id)); break;
        case "send": console.log("Envoi lancé :", (await core.sendFiles(dev(rest[0]).id, [path.resolve(rest.slice(1).join(" "))])).id); break;
        case "msg": await core.sendMessage(dev(rest[0]).id, rest.slice(1).join(" ")); break;
        case "transfers": core.listTransfers().forEach((t) => console.log(`${t.direction === "out" ? "⬆" : "⬇"} ${t.name}  ${t.transferred}/${t.totalSize}  ${t.status}`)); break;
        case "y": case "n": { const p = pending.shift(); if (!p) console.log("Rien en attente."); else if (p.kind === "pairing") core.respondPairing(p.id, cmd === "y"); else core.respondOffer(p.id, cmd === "y"); break; }
        case "quit": case "exit": await core.stop(); process.exit(0); break;
        case "": break;
        default: console.log("Commande inconnue. Tapez help.");
      }
    } catch (e) { console.log("Erreur :", e.message); }
    rl.prompt();
  });
})();
