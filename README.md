# Rares Ledger (rs3pt)

Track the value of your RuneScape 3 rares over time. Live at **https://dannyg.dev/rs3pt/**.

Prices come from the RuneScape Grand Exchange via the RuneScape Wiki search and the Weird Gloop exchange API.

## Dropbox sync

Your ledger is stored in your own Dropbox, so it stays the same on your phone and PC. There is no backend.

- **Sign in** with the "Sign in with Dropbox" button. It's a full-page redirect (no popups) using OAuth PKCE with offline access, so the device stays signed in.
- **Dropbox is the source of truth.** Signed out, the app shows this device's saved copy read-only. Adding, editing, removing and importing need sign-in.
- **Pulls** on open, when the tab regains focus, when coming back online, and before edits.
- **Writes** use the file's last-known rev. If another device saved first, the app pulls that version, re-applies your edit on top and retries once.
- **Optimistic UI:** changes show instantly with a spinner, then save in the background. If the save fails, the change is undone and a toast offers Retry.
- **First connect:** if this device has a different ledger than Dropbox, Dropbox wins and the device copy is backed up to `/rs3pt-backups/` (and to `rs3pt-local-backup` in the browser).
- **Import JSON** (in the Export menu) accepts the app's own Export JSON. Buys already in the ledger are skipped, so importing twice is harmless.
- Live market prices and column/sort preferences are per device; only holdings sync.

Files live in the Dropbox app folder: `rs3pt-data.json` and `rs3pt-backups/`. The Dropbox app is shared with personal-vault; this app never reads or writes the vault's files, and its browser storage keys all start with `rs3pt-`.

## Setup

- Dropbox app: add `https://dannyg.dev/rs3pt/` (and `http://localhost:5173/rs3pt/` for local dev) under **OAuth 2 → Redirect URIs**.
- GitHub: Settings → Pages → Source **GitHub Actions**; Settings → Secrets and variables → Actions → **Variables** → `DROPBOX_APP_KEY` (a variable, not a secret: the key is public and ships in the bundle).

## Development

```sh
npm ci
cp .env.example .env.local   # put the Dropbox app key in it
npm run dev                  # http://localhost:5173/rs3pt/
npm test                     # sync tests against a fake Dropbox
npm run build
```

Pushing to `main` runs the tests, builds and deploys to GitHub Pages.
