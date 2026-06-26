# Shipping Driftwork Desktop

The app is **functionally complete and builds a working installer today**
(`npm run dist` → `dist/Driftwork Setup <version>.exe`, ~80 MB, plus
`latest.yml` for the auto-updater). Three steps remain to make it a
download-and-forget product — all of them are accounts/certificates, not code.

## 1. Create the releases repo (one-time)

Auto-update and the website's download links both read from a GitHub repo's
Releases. Create one (e.g. `your-org/driftwork-desktop`) and set the owner/repo
in **two** places:

- `electron-builder.yml` → `publish.owner` / `publish.repo`
- `package.json` → `repository.url`

Then point the website's download page at it:
`_drift/app/download/page.tsx` → `const RELEASES = "https://github.com/<owner>/driftwork-desktop/releases/latest"`.

## 2. Code-sign (so installs don't warn)

Unsigned builds install but show "unknown publisher" (Windows SmartScreen) or
are blocked by Gatekeeper (macOS). To sign:

- **Windows**: an OV/EV code-signing certificate. Set `CSC_LINK` (path/base64 to
  the `.pfx`) and `CSC_KEY_PASSWORD` env vars; electron-builder signs
  automatically.
- **macOS**: an Apple Developer ID cert + **notarization**. Set
  `CSC_LINK`/`CSC_KEY_PASSWORD` and `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` /
  `APPLE_TEAM_ID`; add `mac.notarize: true`.

macOS/Linux installers must be **built on (or cross-built for) their own
platform** — a Windows machine produces the `.exe` only. Use a CI matrix (GitHub
Actions `macos-latest` / `windows-latest` / `ubuntu-latest`) to build all three.

## 3. Publish

```bash
export GH_TOKEN=<a token with repo scope>
npm run release        # builds + uploads installers + latest.yml to the GitHub release
```

After the first published release, installed apps auto-update from it (checked on
launch and every 6h; applied on quit, or via the tray's "Restart to update").

## How the click-only loop fits together

1. User downloads + installs once (from `/download`).
2. In a workspace → **Connect a machine** → **Open in Driftwork** emits
   `driftwork://pair?token=…&workspace=…&server=…`.
3. The installed app catches the deep link, prefills the pairing window, and the
   user picks a folder. Done — no terminal.

The deep-link half works the moment the app is installed; only the initial
*download* depends on steps 1–3 above being published.
