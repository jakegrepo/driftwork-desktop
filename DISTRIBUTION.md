# Shipping Driftwork Desktop

Live at **https://github.com/jakegrepo/driftwork-desktop** (public), and **v0.1.0
is published** with a working Windows installer:
<https://github.com/jakegrepo/driftwork-desktop/releases/latest>

The website's `/download` page and the in-app auto-updater both point here, so
downloads and updates work today (Windows; see below for macOS/Linux).

## Cutting a release (all platforms)

`npm run release` locally builds + publishes for the **current OS only**. For all
three, push a version tag — CI (`.github/workflows/release.yml`) builds Windows,
macOS, and Linux and uploads them to the same release:

```bash
npm version patch        # bumps package.json + creates a git tag
git push --follow-tags   # CI builds + publishes all 3 platforms
```

Or trigger the **Release** workflow manually from the Actions tab (it builds the
current `package.json` version).

## Code-signing (so installs don't warn)

Unsigned builds install but warn (Windows SmartScreen "unknown publisher"; macOS
Gatekeeper blocks until right-click → Open). Add these as **repo secrets**
(Settings → Secrets and variables → Actions) and CI signs automatically:

- **Windows**: `CSC_LINK` (base64 of an OV/EV `.pfx`) + `CSC_KEY_PASSWORD`
- **macOS**: `CSC_LINK` (base64 `.p12`) + `CSC_KEY_PASSWORD`, plus `APPLE_ID` +
  `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` (notarization), and set
  `mac.notarize: true` in `electron-builder.yml`.

## How the click-only loop fits together

1. User downloads + installs once (from the site's `/download` page).
2. Workspace → **Connect a machine** → **Open in Driftwork** emits
   `driftwork://pair?token=…&workspace=…&server=…`.
3. The installed app catches the deep link, prefills pairing, the user picks a
   folder. Done — no terminal.
