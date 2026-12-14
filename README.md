<p align="center">
  <img src="docs/icon.svg" width="96" alt="Chorus" />
</p>

<h1 align="center">Chorus</h1>

<p align="center">
  <b>Signal, WhatsApp, Telegram and email in one calm, self-hosted inbox.</b><br />
  End-to-end on your own server · encrypted at rest · installable as an app on your phone
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#security">Security</a> ·
  <a href="#connecting-your-messengers">Messengers</a> ·
  <a href="README.de.md">Deutsch</a>
</p>

<p align="center">
  <img src="docs/screenshots/desktop.png" alt="Chorus on the desktop" width="900" />
</p>

<p align="center">
  <img src="docs/screenshots/mobile-list.png" alt="Chat list on the phone" width="260" />
  &nbsp;
  <img src="docs/screenshots/mobile-chat-dark.png" alt="A chat in dark mode" width="260" />
  &nbsp;
  <img src="docs/screenshots/mobile-settings.png" alt="iOS-style settings" width="260" />
</p>

> **Built with Claude.** Chorus is developed together with [Claude](https://claude.ai), Anthropic's AI model, through Claude Code. A human decides what gets built and tests it every day; Claude writes most of the code.

---

## Why Chorus?

Most of us juggle three messengers and an inbox. Chorus puts every chat into one inbox that runs on **your** hardware: a Raspberry Pi, a NAS, a small VPS or a Proxmox container. You open it in any browser or install it on your phone's home screen like a native app. Your messages never pass through a third-party service.

The interface is deliberately quiet and iOS-like: soft colours, smooth motion and nothing that blinks for attention. It speaks **English and German** (automatic by device language, switchable under Settings → Language).

## Features

### Messaging
- **One inbox** for Signal, WhatsApp, Telegram and **email** (optional, switch on under Settings → Labor; IMAP/SMTP: each sender becomes a contact, each subject a chat), filterable by messenger (combine several) or "unread"
- Replies, reactions, editing, deleting, forwarding (also across messengers), read receipts, pinned and muted chats, drafts per chat
- **@-mentions** in groups: type @ to pick a member; Signal, WhatsApp and Telegram receive a real mention that notifies the person
- **Swipe gestures** on the phone: left to delete, right to archive, far right for read/unread. Long-press for multi-select
- **Archive** that stays quiet: archived chats don't count towards the badge and don't notify
- **Contact profiles** with your own alias, picture and notes; number, status and members come from the messenger
- **Merge contacts** across messengers: the same person on Signal and WhatsApp becomes one chat with a shared history; pick which messenger you reply through (or let Chorus use the one they last wrote on)
- **Send later**: hold the send button and pick a time; scheduled messages wait in the chat until they go out
- **Reminders** on any message ("remind me tomorrow morning"), with a notification that jumps right back to it
- Failed messages show why they failed, with **Resend** and **Delete**
- **Search across all messengers**: messages, transcripts and file names, with a jump to the hit in the chat
- **Gallery** of all photos, videos, files, links and voice messages, per chat or across all chats

### Media
- Send photos, videos, voice messages and files (drag & drop or paste on the desktop)
- Several photos in a row appear as a **mosaic**; the full-screen viewer swipes through the album, double-tap zooms
- **Image editor** before sending: crop with fixed ratios, rotate, flip, pen, highlighter, arrows, shapes, text, pixelate, select and move, undo/redo
- **Video editor**: trim with a thumbnail timeline and crop to 1:1, 4:3, 16:9 or 9:16 (cut on the server with ffmpeg)
- In-app **file preview** (PDF, text) with share/save
- Voice messages at 1.5×/2× with a mini player that keeps playing while you switch chats
- **Save to Immich or Nextcloud** (optional): photos and videos go to Immich with one tap, files to Nextcloud with a folder browser; attach photos from your Immich library (recent, albums, smart search) or files from Nextcloud. The server uploads the original, credentials stay encrypted on the server

### AI assistant (optional, per chat, opt-in)
Bring your own key for **Claude** ([Anthropic](https://console.anthropic.com)), **ChatGPT** ([OpenAI](https://platform.openai.com)), **Mistral** ([Mistral AI](https://console.mistral.ai)) or **OpenRouter** ([openrouter.ai](https://openrouter.ai)), or point Chorus at any **OpenAI-compatible** service such as Ollama or LM Studio, even locally without a key. Voice features use [ElevenLabs](https://elevenlabs.io).
- **Summarise** a chat: what it's about, what's agreed, what's still open
- **Reply suggestions** as chips above the input field, and on request with a direction ("politely decline")
- **Write for me**: type or dictate "tell her I'm at the gym and will call later" and send it as text or as a voice message **in your own (cloned) voice**. Everything the AI wrote can be marked with 🤖
- **Transcribe** voice messages
- **Live translation** per chat: foreign messages get a translation into your language under the bubble, and what you write goes out in theirs (switchable per chat or per message)
- **Ask your chats**: "When did Lisa want to come over?" gets an answer with the messages it is based on
- **Autobot**: the AI answers on your behalf up to a limit you set; in groups you choose what it answers, from whom, under which condition and in which style

Nothing is sent to an AI provider unless you allow AI for that chat. You can revoke it at any time.

### Everyday comfort
- Installable **PWA** with Web Push notifications, light and dark mode
- **Appearance**: bubble colours per messenger or one colour everywhere (palette or any custom colour), **chat backgrounds** (presets or your own photo), optional iMessage-style send animation
- **Multiple profiles** for family and friends, each with its own password, 2FA, messengers and AI keys. Each profile is encrypted separately, so even the admin can't read other people's chats
- **Export** of your history as HTML or ZIP, automatic saving of media
- Admin area: server health, recent warnings, reconnect messengers, restart

## Garmin watch app

A companion app for Garmin watches (Venu 3 / 3S) lives in its own repository: **[chorus-messenger/chorus-garmin](https://github.com/chorus-messenger/chorus-garmin)**. It shows your chats, transcribed voice messages and lets you reply with AI suggestions or quick replies. Pair it under **Settings → Garmin watch**.

## Security

Chorus is built around a **vault**:

- When you set a password, **your browser** derives a key from it (PBKDF2). The server never sees the password.
- The database is encrypted with **SQLCipher**, files and attachments with **AES-256-GCM**, messenger sessions live encrypted inside the vault. signal-cli works only in RAM (`/dev/shm`).
- After a server restart everything stays locked until you open the app again. Signal and WhatsApp deliver what arrived in the meantime.
- Optional **comfort mode** keeps a key on the server so messages keep flowing after a restart. That is convenient but less strict, so protect the host and its backups.
- **Recovery code** at setup, **TOTP two-factor login** with "trust this device for 30 days", login throttling that can't be abused to lock you out
- Attachments from other people are never executed as web pages on your Chorus origin; strict security headers on every response

If Chorus is reachable from the internet, put it behind a reverse proxy with HTTPS and HSTS. Never expose port 8080 directly.

## Quick start

You need a server with Docker.

```bash
git clone https://github.com/chorus-messenger/chorus-web.git && cd chorus-web
docker compose up -d
```

Chorus now runs on **`http://<your-server>:8080`**. The first person to open it becomes the admin and sets the password.

Point your reverse proxy (nginx, Caddy, Traefik, Nginx Proxy Manager…) at that port. Browsers only allow the microphone, app installation and notifications over **HTTPS**. If you don't have a proxy, there is a bundled Caddy with a self-signed certificate:

```bash
docker compose --profile https up -d   # https://<your-server>:8443
```

**Try it without real accounts:**

```bash
docker compose build && docker run --rm -p 8080:8080 -e DEMO=1 chorus-chorus
```

**Without Docker** (Debian/Ubuntu, e.g. an LXC container): `bash deploy/install-ohne-docker.sh` installs Node.js, signal-cli, ffmpeg and Caddy and sets up a service. Run it again to update.

**Remote access:** the easiest way is [Tailscale](https://tailscale.com). Install it on the server and on your phone, and no ports need to be opened.

## Connecting your messengers

| | How | Notes |
| --- | --- | --- |
| **Signal** | Scan a QR code (Signal → Settings → Linked devices → +) | Runs as a linked device via [signal-cli](https://github.com/AsamK/signal-cli). Signal doesn't transfer old history, so you see everything from the moment of linking. |
| **WhatsApp** | Scan a QR code or enter a pairing code | Uses the unofficial [Baileys](https://github.com/WhiskeySockets/Baileys) library. **Unofficial clients violate WhatsApp's terms of service and accounts can be banned.** Bans are rare for normal personal use and mostly hit accounts that send bulk or automated messages or are brand new, but they can't be ruled out. Chorus shows this warning and asks for confirmation before linking. Use at your own risk and open WhatsApp on your phone at least every 14 days. |
| **Email** | Switch on under Settings → Labor, then enter address and (app) password; IMAP/SMTP servers are detected for common providers | Gmail, iCloud and Yahoo need an app password. Newsletters are hidden by default. |
| **Telegram** | Create an app at [my.telegram.org/apps](https://my.telegram.org/apps), enter `api_id` and `api_hash`, then log in by QR code or phone number | Uses [GramJS](https://github.com/gram-js/gramjs). |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port inside the container |
| `DATA_DIR` | `/data` | Vault, database and files |
| `MAX_UPLOAD_MB` | `100` | Maximum upload size |
| `DEMO` | – | `1` = demo chats to play with |
| `TRUST_PROXY` | private networks | Which reverse proxies may set `X-Forwarded-For` |

Updates: `docker compose pull && docker compose up -d`.

**Automatic updates** (Docker setup cloned with git, systemd): `bash deploy/auto-update-einrichten.sh` installs a timer that checks GitHub every minute, waits for the CI image of the new commit, swaps it in and rolls back automatically if the container doesn't become healthy. `data/` and `.env` are never touched. Log: `journalctl -u chorus-update`.

## Architecture

```
Browser / PWA (React 19, Vite)  ──HTTPS/WebSocket──▶  Chorus server (Node 22, Fastify, TypeScript)
                                                        ├─ Signal    → signal-cli (JSON-RPC)
                                                        ├─ WhatsApp  → Baileys
                                                        ├─ Telegram  → GramJS
                                                        ├─ Vault     → SQLCipher + AES-GCM files
                                                        ├─ Email     → IMAP/SMTP (ImapFlow, Nodemailer)
                                                        └─ AI        → Anthropic or OpenAI-compatible API, ElevenLabs (optional)
```

## Development

```bash
cd server && npm install && DEMO=1 PORT=8099 npm run dev
cd web && npm install && npm run dev        # http://localhost:5173
cd server && npm test
```

Translations live in `web/src/locales/` (the German source text is the key). To add a language, copy `en.json`, translate the values and register it in `web/src/i18n.ts`.

The README screenshots use sample data: `node docs/screenshots/capture.cjs http://localhost:8099` (needs Playwright).

## License

Chorus is free software under the [GNU Affero General Public License v3.0](LICENSE). You may use, study, change and share it. If you run a modified version as a service for others, you must offer them its source code.

## Disclaimer

Chorus is an independent hobby project and is not affiliated with Signal, WhatsApp/Meta or Telegram. Their names are used only to describe compatibility.
