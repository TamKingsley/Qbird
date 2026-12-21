# Qbird

[![Source](https://img.shields.io/badge/source-CNB-blue)](https://cnb.cool/TamKingsley/Qbird) [![Release](https://img.shields.io/github/v/release/TamKingsley/Qbird?include_prereleases&label=release&color=orange)](https://github.com/TamKingsley/Qbird/releases) [![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-blue)](https://github.com/TamKingsley/Qbird/releases) [![Rust](https://img.shields.io/badge/Rust-stable-informational?logo=rust&logoColor=white)](https://www.rust-lang.org) [![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org) [![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=white)](https://tauri.app) [![License](https://img.shields.io/github/license/TamKingsley/Qbird)](LICENSE)

**A local-first messenger for direct communication over a local network.**

English · [简体中文](README_CN.md)

Qbird is a Windows desktop app for discovering nearby Qbird users and communicating directly between devices. It has no hosted relay or account service; chat history and identity data are stored locally.

> **Windows x64 preview.** Qbird has not received an independent security audit. The local SQLite database is not encrypted, and App Lock only hides the interface. Do not use this preview for sensitive information or production communication. LAN discovery advertises the nickname and username configured in the app.

> **Repository move.** Qbird was first open-sourced on [GitHub](https://github.com/TamKingsley/Qbird) and is currently developed primarily on [CNB](https://cnb.cool/TamKingsley/Qbird), with GitHub kept as a mirror. Both repositories are watched, and issues and PRs are handled on either — but CNB is preferred. Mirroring is best-effort, so check each repository for its current state.

## Preview

![Qbird group chat with conversation list, message bubbles, attachments and composer](docs/screenshots/feature-chat-en.png)

_The screenshots show the current build with an isolated local profile and no personal data._

## Highlights

A quick map of what Qbird does across its core areas.

| Area                    | What you get                                                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Direct & group chat** | LAN discovery, verified identities, direct/group/self chats with local history, replies and @ mentions.                 |
| **Files & media**       | Local file and image transfer with retry/resume, configurable receive folders and storage quotas.                       |
| **Shared directories**  | Experimental QRoost: share a local folder with friends/groups, with per-object view/read-write permissions and quotas.  |
| **Records & privacy**   | Full-history search, encrypted password-protected export/backup, app lock and tray controls.                            |
| **Notes & reminders**   | Local notes with rich text and inline images, conversation links, reminders and identity-bound encrypted export/import. |
| **Tasks**               | A local task board with statuses, subtasks, due dates, source message references and table/calendar/heatmap views.      |
| **Extensibility**       | A tabbed workspace with built-in previews plus locally installed, sandboxed preview plugins; AI bots are planned.       |

## What makes Qbird different

Most chat tools assume a server somewhere. Qbird is built around a few deliberate choices you can see in everyday use.

### Private by design: direct, encrypted transport

Devices on the same LAN discover each other and talk directly — no account, no hosted relay, no cloud copy of your conversations. Device-to-device traffic is encrypted with TLS, and certificates are pinned to the fingerprint stored with each contact, so an unknown device fails closed instead of being trusted automatically. Encryption protects data **in transit**; the local SQLite database is not encrypted (see the preview notice above).

![First-run setup on an isolated local profile](docs/screenshots/user-archive-onboarding-en.png)

### Migrate the whole "you", not just the chat log

A password-protected `.quser` archive carries the identity private key, attachments and personalisation alongside the chat snapshot. Import it on a new machine and your Qbird ID and fingerprint stay the same, so contacts keep recognising you without re-verification. A regular backup deliberately leaves the private key out; the user archive is the one that moves your identity.

![Importing a user archive on a new machine](docs/screenshots/user-archive-import-en.png)

### Plugins extend the core instead of inflating it

The core stays small. Formats such as docx and xlsx are rendered by locally installed plugins inside a sandboxed iframe — no network, no write-back, no access to chat records, identity keys or the database. Installation asks you to confirm the local source, three independent switches (global, plugin, file type) keep control in your hands, and previews inherit your light/dark theme.

![Confirming a plugin's local source before installation](docs/screenshots/plugin-install-notice-en.png)

![A spreadsheet rendered by a preview plugin](docs/screenshots/plugin-preview-sheet-en.png)

### Share a directory, not just a file

Chat file transfer is a one-off "here is a file". QRoost (青巢) turns a local folder into a persistent, permissioned share: pick a directory, authorize selected friends or groups, and give each one view or read-write access with its own storage quota (groups share a single pool). Authorized peers browse, download and write back over the same authenticated P2P link — no server, no cloud copy. If the owner changed a file after you read it, the conflicting write is rejected rather than silently merged.

QRoost is experimental and off by default; enable it under Settings → Experimental Features.

![QRoost shared directories with per-object permissions, storage quotas and a direct P2P link](docs/screenshots/feature-qroost-en.svg)

### Notes and reminders stay local, with context attached

The notes center splits notes from reminders in one window. Write rich text, paste or drop images inline, and link notes or reminders to a friend or group: search the conversation, select several messages, preview them inside the note and jump back to the original message. Notes and reminders have their own encrypted export and import bound to your identity, so text, layout and images move together. Chat backups remain separate.

![English notes center with inline images and a linked conversation](docs/screenshots/feature-notes-en.png)

### Tasks keep the work next to the conversation

The task center tracks status, owners, due dates, subtasks and references back to the messages they came from. It offers board, table, calendar and heatmap views, and keeps every change local with an activity trail.

![English task board with table and calendar views](docs/screenshots/feature-task-board-en.png)

### Conversation tools that work offline

Quote a message to keep a reply in context, in both direct and group chats. Select several messages and forward them one by one or as a single merged card with the original senders and attachment labels preserved — all peer-to-peer, with no server to lose them.

### Deliberate small details

- Voice messages travel through the existing attachment channel, so older clients still receive them without a protocol or database change.
- Recalled messages show the same centred system notice to both sides, never an empty bubble that looks like a real message.
- Update checks touch the network only when you press the button — offline and intranet environments make zero automatic requests. The About page supports both CNB and GitHub releases: auto mode prefers the source for your language and falls back to the other, or you can pin one source.

## Features

- LAN discovery, contact requests, identity fingerprints, and direct chats; add peers by a known address when needed.
- Direct, group, and self chats with local history, message search, replies and group mentions.
- Local file and image transfers, retry/resume support, configurable receive folders, and attachment storage quotas.
- A conversation file manager that collects every file from one chat or all chats, with search, filters, preview, open/save-as and local-record deletion.
- Experimental QRoost (青巢) shared directories with per-friend/group view/read-write permissions and storage quotas; authorized peers browse, download and write back over the authenticated P2P connection.
- Chat notifications, tray controls, and a minimize-to-tray option that keeps the app running in the background.
- Encrypted, password-protected chat backups and current-conversation history import/export. Backups do not include identity private keys or attachment files. A separate password-protected user archive carries the identity key and attachments for machine migration.
- A local notes center with rich text, inline images, conversation links, reminders, and identity-bound encrypted notes/reminders export and import.
- A local task center with statuses, subtasks, due dates, source message references, and board/table/calendar/heatmap views.
- A tabbed workspace with built-in previews for images, PDF, text/log, CSV, JSON, Markdown, script-disabled HTML, and web links. Additional local preview plugins are experimental and read-only; see [plugin notes](docs/PLUGIN.md).
- Simplified Chinese, Traditional Chinese, and English options for the app frame and selected surfaces. Chat screens and some backend messages are not fully translated yet.

Qbird is built with Tauri, Rust, TypeScript, Vite, and SQLite. Peer communication does not use a hosted relay. See [known limitations](docs/PLUGIN.md) for the preview-plugin boundary.

## Vision

Qbird stays deliberately small: the core keeps only what a trustworthy local network messenger needs — identity, discovery, chat, basic file exchange and local data. Everything else is meant to grow through **plugins** rather than by bloating the core.

- **Local-first, no relay.** Your data stays on your machine; there is no account server and no hosted message relay.
- **Plugin ecosystem.** Richer sidebar file previews, AI bots and agent conversations are planned as optional plugins behind a stable, permission-bounded interface. The plugin marketplace is not part of the current scope.
- **Cross-platform.** Windows ships first, with Linux and macOS planned; the architecture is designed for portability and light resource use from the start.
- **Security as a direction, not a claim.** Privacy and safety guide the design, but this preview has not passed an independent security audit and is not presented as production-grade.

## Architecture

Qbird is a Tauri app: a Rust backend owns networking, storage and identity, while a TypeScript frontend renders the UI and talks to the backend through Tauri IPC commands.

```text
+-------------------------------------------------------------+
|  Frontend (TypeScript / Vite)                               |
|  main.ts · chat/group/direct · capture · records · plugins  |
|            |  invoke() / events (Tauri IPC)                 |
|  Backend (Rust)                                             |
|  lib.rs · app_state · listener · discovery · protocol       |
|  storage.rs (SQLite) · backup.rs · identity.rs · files      |
+-------------------------------------------------------------+
```

### Installed data layout

All user data is local. The app stores everything under the per-user data directory `%APPDATA%\im.qbird.desktop\`:

```text
%APPDATA%\im.qbird.desktop\        # app_data_dir (identifier: im.qbird.desktop)
├── qbird.sqlite3                  # chat history, contacts, conversations (NOT encrypted)
├── identity.bin                   # device identity key, protected via Windows DPAPI
├── logs\
│   └── qbird.log                  # rotating app log (+ panic hook)
├── attachments\
│   └── in\
│       ├── direct\                # received files for direct chats
│       └── group\                 # received files for group chats
└── pre-restore-<ts>.db            # transient snapshot created before an overwrite restore
```

> The SQLite database and identity file live only on this machine; there is no hosted relay or account server. Backups are password-encrypted but do not include `identity.bin`.

## Run from source

**Supported build platform:** Windows 10/11 x64. Requirements: Visual Studio 2022 C++ Build Tools with a Windows SDK, Rust (`stable-x86_64-pc-windows-msvc`), Node.js 22+, pnpm 11.22.0, and the WebView2 Runtime.

CNB is currently the primary repository and GitHub is kept as a mirror, so clone from either. CNB is usually faster from mainland China. See the repository-move note above for the current mirroring status.

```bash
# CNB (primary)
git clone https://cnb.cool/TamKingsley/Qbird.git
# or GitHub (mirror)
# git clone https://github.com/TamKingsley/Qbird.git

cd Qbird
pnpm install --frozen-lockfile
pnpm tauri dev
```

Prebuilt Windows installers and portable ZIPs are published on both [CNB Releases](https://cnb.cool/TamKingsley/Qbird/-/releases) and [GitHub Releases](https://github.com/TamKingsley/Qbird/releases); pick whichever mirror is faster for you. Each release also ships `SHA256SUMS` — verify the downloaded file hash, and the in-app About → Check for updates → View details dialog shows the SHA-256 of each file.

## Contributing

Focused pull requests and issue reports are welcome on [CNB](https://cnb.cool/TamKingsley/Qbird) or [GitHub](https://github.com/TamKingsley/Qbird). Both are watched, but CNB is preferred. Please discuss identity, cryptography, or protocol changes in an issue first.

## License

[Apache License 2.0](LICENSE). Third-party dependencies retain their respective licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) or About → Third-party notices in the app.

## Development assistance

Qbird is an open-source, non-commercial project. Its development is assisted by **MuseWork** and **Lingxi** (WPS AI agents).
