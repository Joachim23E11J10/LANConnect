# LANConnect

Logiciel de partage de fichiers et de messagerie sur réseau local, **sans Internet** (Windows 10/11).

## Installation (développement)

```powershell
npm install
npm start
```

`npm install` télécharge Electron (~100 Mo, une seule fois) et copie Bootstrap dans `src/renderer/vendor/`.

## Tester avec un seul PC

Deux instances indépendantes (données, port et dossier de réception séparés) :

```powershell
npm start          # instance 1
npm run start:2    # instance 2 (dans un 2e terminal)
```

Puis, dans l'instance 1 : **Appareils → Associer** sur l'autre instance, comparez le code à 6 chiffres, acceptez.

## Tester en console (sans interface)

```powershell
node scripts/cli.js --name PC-A --data data/a
node scripts/cli.js --name PC-B --data data/b
```

Commandes : `devices`, `pair 1`, `send 1 C:\chemin\fichier`, `msg 1 bonjour`, `y` / `n`, `transfers`, `quit`.

## Tests automatiques

```powershell
npm test
```

## Créer l'installateur Windows

```powershell
npm run dist
```

Résultat dans `dist/` : `LANConnect-Setup.exe` (installateur, règle de pare-feu pour les réseaux privés)
et `LANConnect-Portable.exe`.

## Organisation

```
src/core/       cœur sans Electron : découverte, serveur HTTPS, appairage, messagerie, transferts, stockage
src/main/       processus principal Electron (fenêtre, IPC validé, notifications, zone de notification)
src/preload/    pont sécurisé (contextIsolation, API limitée)
src/renderer/   interface (HTML + Bootstrap en classes utilitaires, aucun CSS personnalisé)
scripts/        mode console, copie de Bootstrap
tests/          tests automatiques (node:test)
build/          script d'installation (pare-feu)
```

## Fonctionnement

- **Découverte** : annonces UDP (ports 45820-45824), heartbeat 3 s, appareil « hors ligne » après 10 s.
  Ajout manuel par adresse IP possible si le réseau bloque la découverte.
- **Sécurité** : chaque appareil a un certificat TLS auto-signé. L'appairage affiche le même code à 6 chiffres
  sur les deux écrans, puis chaque appareil « épingle » le certificat de l'autre (HTTPS avec certificat client).
  Retirer un appareil révoque immédiatement l'accès.
- **Transferts** : HTTPS en flux (RAM basse), SHA-256 vérifié pour chaque fichier, fichiers `.lcpart`
  pour la reprise après coupure, noms nettoyés, chemins confinés au dossier de réception, jamais d'exécution automatique.
- **Messages** : envoi direct, accusés de réception et de lecture, file d'attente si le destinataire est hors ligne.
- **Données** : fichier JSON dans le dossier utilisateur de l'application (migration SQLite prévue).
