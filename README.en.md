# Chuanshu · Web

[简体中文](README.md) · English

![Chuanshu preview with a bookshelf, a conversation at a ferry crossing, and a character roster](docs/assets/preview.svg)

[![Download](https://img.shields.io/badge/Download_Web-v0.1.1-176753?style=for-the-badge)](https://github.com/Nokia-fan/chuanshu/releases/latest/download/Chuanshu-Web-v0.1.1.zip)
[![Node.js](https://img.shields.io/badge/Node.js-24.19%2B%20%2824.x%29-34534d?style=for-the-badge)](https://nodejs.org/en/download)
[![MIT](https://img.shields.io/badge/License-MIT-a45f38?style=for-the-badge)](LICENSE)

**Step into a novel at the chapter you want to change.** Play an existing character or enter the story as yourself. Stop a messenger at the ferry, ask about a letter that should have burned years ago, and see what follows.

Chuanshu is a local-first interactive reader with a Chinese-language interface. The illustration above uses a fictional story.

## Download and run

[Download the Web ZIP](https://github.com/Nokia-fan/chuanshu/releases/latest/download/Chuanshu-Web-v0.1.1.zip) · [Releases and checksums](https://github.com/Nokia-fan/chuanshu/releases)

Install [Node.js 24](https://nodejs.org/en/download) first. Use version 24.19.0 or a newer 24.x patch. The same archive works across platforms. It contains no runtime, API keys or books. No npm dependencies are required.

| Platform | After extracting the ZIP |
| --- | --- |
| Windows | Double-click `Start.cmd` and leave the terminal open. |
| macOS or Linux | Open a terminal in the extracted directory and run `node server.mjs`. |

Open [http://127.0.0.1:4177](http://127.0.0.1:4177) on the same computer. Press `Ctrl+C` in the terminal to stop the server.

## Your first story

1. Create a workspace and import text you have permission to use. Reading and local search work offline.
2. Configure a chat model in Settings. A model that supports JSON output is recommended.
3. Choose a starting chapter and your identity, then create a save in the roleplay view.
4. Search the source by name or regular expression. Review generated characters before adding them to the roster, or talk to a passerby.
5. Enter an action. Save a checkpoint before a decision you might want to revisit.

## Features

- **Source navigation** lets you move by paragraph or Unicode code point, across chapters in either direction. A one-turn cue encourages the next reply to follow the current passage.
- **Character memory** keeps prior events separate from identity and appearance. Conditional reactions can activate before the original reveal.
- **Temporary characters and places** can be pinned for later. Move a character between saves with their profile, relationships and memories. The character leaves the original roster.
- **Workspace libraries** let books share templates. Each use creates a fresh character with an independent history.
- **Branching stories** support automatic or manual progression, checkpoints and turn undo.

## Privacy and development

Local data lives under `.local/share/chuanshu-web` in your home directory. Stop the server before backing up the entire directory. Protect its keys. Override the data path with `CHUANSHU_WEB_DATA_DIR` and the port with `CHUANSHU_WEB_PORT`.

The default server is unauthenticated and restricted to loopback. Do not expose it directly to the internet. AI features send relevant text, actions and character context to your configured provider and may incur charges.

Run `npm test` from the source checkout to execute the unit and integration suites. [Report issues](https://github.com/Nokia-fan/chuanshu/issues) without sharing credentials, saves or private texts.

Released under the [MIT License](LICENSE).
