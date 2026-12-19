# Security

## What this app touches

OrbSniper launches your installed Discord with a remote debugging port on localhost and injects quest logic into it. It also writes one flag to Discord's own `settings.json` to allow that.

It does **not** read, store or transmit your Discord token. Every API call is made by Discord itself from your own session.

Network activity: one request to `discord.com` during the pre-flight check to confirm you're online, plus whatever your Discord client does normally. Nothing is sent anywhere else — no telemetry, no analytics, no update pings.

## What the debugging port means for you

This is the part that deserves plain language, because "we never read your token" is true but not the whole story.

While Discord runs with a debugging port open, **any program running under your Windows account can connect to that port** and drive your Discord client with full access — including reading your token. OrbSniper does not do this, but the door it opens is not OrbSniper-specific. The port only listens on `127.0.0.1`, so nothing outside your machine can reach it, and a normal desktop with no malware on it is not at risk. On a shared or already-compromised machine, it is a real exposure.

Two practical consequences:

- **The port stays open until Discord is restarted.** Closing OrbSniper does not close it. If you want it shut immediately, close Discord and open it again normally.
- **The `DANGEROUS_ENABLE_DEVTOOLS_ONLY_ENABLE_IF_YOU_KNOW_WHAT_YOURE_DOING` flag stays in Discord's settings** after OrbSniper is gone. It is written only for the Discord branch being started (stable, PTB or Canary). The original file is backed up next to it as `settings.json.orbsniper.bak`, and a settings file that cannot be parsed is left untouched instead of being overwritten. To undo the flag, set it to `false` or delete the line.

The portable `OrbSniper.exe` unpacks itself once into `%LOCALAPPDATA%\OrbSniper\runtime\<version>-<hash>` and starts from there afterwards. The folder name carries the hash of the build, so a new exe never runs old files, and folders of older builds are deleted. Removing the whole `runtime` folder is safe: the next launch simply unpacks again.

The port is no longer hardcoded to `9222`: if that one is busy, the app picks a free port in the `9222–9260` range instead of failing.

## Reporting a vulnerability

Found something that could harm users? Please **don't** open a public issue.

Message the author privately on Telegram: [@synaps_ss](https://t.me/synaps_ss)

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get an answer as fast as the author can manage.

## Verifying what you downloaded

Every release lists the SHA-256 of the `.exe` on its page. Check it before running:

```powershell
Get-FileHash .\OrbSniper.exe -Algorithm SHA256
```

If the hash doesn't match the one on the release page, don't run the file — and tell the author.

## Dependencies

What ships inside the `.exe` is Electron 44 and one library, `ws`. `npm audit --omit=dev` reports no known vulnerabilities in it as of 1.7.0.

The build tools (`electron-builder` and what it pulls in) still carry a few moderate advisories that have no fix upstream yet. They run only on the machine that builds the release and are not part of the `.exe`. CI fails on anything rated high or critical.

## Supported versions

Only the latest release gets fixes.

| Version | Supported |
|---|---|
| 1.7.x | yes |
| older | no |
