# Chuanshu · Web

[简体中文](README.md) · English · [v0.2.1](https://github.com/Nokia-fan/chuanshu/releases/tag/v0.2.1)

![Chuanshu running on a laptop and a phone at a moonlit ferry crossing](docs/assets/storefront.jpg)

**Step inside a novel at the chapter you want to change.** Read and search locally, then connect a chat model to play a character or enter as yourself. The interface is in Chinese.

**[Download for Windows x64](https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Web-v0.2.1-windows-x64.zip)** · **[Cross-platform ZIP](https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Web-v0.2.1.zip)** · [Checksums](https://github.com/Nokia-fan/chuanshu/releases/tag/v0.2.1)

## A letter from tomorrow

The last ferry is about to leave. By the light of a lantern, you recognize the handwriting on the envelope. It's yours. The postmark is dated tomorrow.

**[Open it on shore](docs/ashore.md)**　·　**[Board the ferry](docs/aboard.md)**

Pick a scene to see the result on GitHub, or [download two sample texts](https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Demo-v0.2.1.zip) and [write your own third choice](docs/try.md). These Chinese examples use real interface captures, fictional characters and simulated replies. Viewing them makes no model calls.

**New in v0.2.1**　Turning thinking off overrides stored effort and budgets for character generation and the assistant. For compatible DeepSeek relays, select **DeepSeek · 关闭时走 Responses** in connection settings. The app keeps the same endpoint origin and model and switches to Responses only when thinking is off. Reported usage stays visible. Leave the context limit blank in Advanced settings to detect it automatically, or enter a value such as `8192` or `8K`.

## One story across books

A messenger hands you a letter with a broken seal. Someone at the port in a different book might recognize it. Switch books under **原文** in the side panel and keep playing in the same save, with your cast, relationships and conversation intact.

- **Search across books.** Select or exclude chapters, or run a regular expression across several books in the workspace. Preview the passages and check source coverage.
- **Save an excerpt.** Select up to 500 characters in the reader, choose 摘录 (Alt + X when the text has focus), then 保存选段. Choose 回到原文 to return to the exact passage. If the chapter split changes, the quote stays readable but the old position may be unavailable. Excerpts are plain text in this browser, scoped to the workspace and book. Clearing site data removes them.
- **Revise a character.** Fill gaps or describe which existing details to change. Review the result before applying it.
- **Control the pace.** Set the amount of source text sent to the model separately from what you scroll through. Use a fixed step or let the model choose how many Unicode code points to advance.
- **Change your mind.** Undo an edit or a turn and restore it before making another change.

[Browse the illustrated guide](docs/guide.md) · [Desktop](docs/assets/screens/story.png) · [Tablet](docs/assets/screens/tablet.png) · [Phone](docs/assets/screens/cast.png)

## Download and run

| Package | Getting started |
| --- | --- |
| [Windows x64](https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Web-v0.2.1-windows-x64.zip) | Includes Node.js. Extract the entire ZIP and double-click `Start.cmd`. Keep the terminal open. The default browser opens once the server is ready. |
| [Windows, macOS or Linux](https://github.com/Nokia-fan/chuanshu/releases/download/v0.2.1/Chuanshu-Web-v0.2.1.zip) | Install [Node.js 24](https://nodejs.org/en/download) version 24.19.0 or a newer 24.x patch. Extract the ZIP and run `node server.mjs` in that directory. |

Both packages start with an empty library on a fresh install. No npm install is required. Supply your own model connection for AI features.

**Upgrading** · Stop the old server and back up your data directory. Extract the new version into a fresh folder. Keep the same data path, including your previous `CHUANSHU_WEB_DATA_DIR` setting if you used one.

Open [http://127.0.0.1:4177](http://127.0.0.1:4177) on the same computer. Press `Ctrl+C` in the terminal to stop the server.

## Your first story

1. Create a workspace and import text you have permission to use. Reading and local search work offline.
2. Configure a chat model in Settings. A model that supports JSON output is recommended.
3. Choose a starting chapter, location and player identity, then create a save in the roleplay view.
4. Search the source by name or regular expression. Review generated characters before adding them to the roster, or talk to a passerby.
5. Enter an action. Save a checkpoint before a decision you might want to revisit.

## Features

- **Source navigation** lets you move by paragraph or Unicode code point, across chapters in either direction. A one-turn cue encourages the next reply to follow the current passage.
- **Character memory** keeps prior events separate from identity and appearance. Conditional reactions can activate before the original reveal.
- **Temporary characters and places** can be pinned for later. Move a character between saves with their profile, relationships and memories. The character leaves the original roster.
- **Workspace libraries** let books share templates. Each use creates a fresh character with an independent history.
- **Story settings** let you describe your current situation, lock fields, attach a writing prompt and choose a reasoning level where supported.
- **Source integration** combines selected chapters with the passages around search matches. Preview a new chapter split from the library before applying it.
- **Checkpoints** let you return to a chosen moment and explore a different branch.

## Privacy and development

Local data lives under `.local/share/chuanshu-web` in your home directory. Stop the server before backing up the entire directory. Protect its keys. Override the data path with `CHUANSHU_WEB_DATA_DIR` and the port with `CHUANSHU_WEB_PORT`.

The default server is unauthenticated and restricted to loopback. Do not expose it directly to the internet. AI features send relevant text, actions and character context to your configured provider and may incur charges.

Run `npm test` from the source checkout to execute the unit and integration suites. [Report issues](https://github.com/Nokia-fan/chuanshu/issues) without sharing credentials, saves or private texts.

Released under the [MIT License](LICENSE). The bundled Windows runtime includes Node.js and third-party notices in `runtime/LICENSE`.
