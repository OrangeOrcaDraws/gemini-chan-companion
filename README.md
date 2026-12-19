# Gemini-chan Companion

<p align="center">
  <img src="characters/gemini-chan/memes/meme_face_wave.png" width="108" alt="Gemini-chan waving">
  <img src="characters/gemini-chan/memes/meme_face_think.png" width="108" alt="Thinking">
  <img src="characters/gemini-chan/memes/meme_face_joy.png" width="108" alt="Laughing">
  <img src="characters/gemini-chan/memes/meme_face_cool.png" width="108" alt="Wearing sunglasses">
  <img src="characters/gemini-chan/memes/meme_face_facepalm.png" width="108" alt="Facepalm">
</p>

Chat with Gemini-chan in **Telegram or Discord**. She keeps a notebook on your computer, can pick up a conversation later, and sometimes texts first. Each installation pairs with one person on one platform.

- **Memory you can edit.** Read her diary, correct a detail, or see what she kept after a night of “Dreaming.”
- **She can text first.** Ask her to remind you about something, or let her bring up an unfinished conversation on her own.
- **Photos, GIFs, stickers and videos.** Send them in a private chat, with or without a caption. [See how media works](#sharing-media).
- **48 reactions.** 18 stickers, 24 everyday expressions and 6 meme scenes. Most conversations work just fine with words.
- **Two engines.** Use your signed-in Antigravity CLI or provide a Gemini API key. Keep your computer awake, online and running the app to receive messages.

[Download the beta](https://github.com/OrangeOrcaDraws/gemini-chan-companion/releases) · [Manual setup](#manual-setup) · [How your data is used](#what-stays-on-your-computer)

**Public beta.** Tested locally on macOS. Windows, Linux and live Gemini API feedback are welcome. When reporting an issue, include your OS, Node version and the step that failed. Keep tokens, private chats, profile files and setup links out of reports.

## One-Sentence Install with Your AI Agent (Recommended)

Set up **Telegram (recommended)** or Discord with [the Gemini-chan Companion skill](skills/gemini-chan-companion/SKILL.md). Add the skill to Antigravity or any agent with a local terminal and browser / Computer Use tools (such as Antigravity's built-in `/browser` agent, Google's official [Chrome DevTools plugin](https://developer.chrome.com/docs/devtools/agents), or Playwright/CDP).

Copy this to your agent and replace **Telegram** with **Discord** if you prefer.

> Use the Gemini-chan Companion skill to install and pair my bot on Telegram, handle the setup in your browser, pause for any steps I need to do myself, and leave the paired chat open.

Your agent opens the local wizard, handles the platform's setup screens, and pairs your bot. You take over for sign-in, human verification, and Discord server authorization. Bot tokens stay out of agent chat. If your agent cannot transfer the token privately, paste it yourself in the local wizard at `http://127.0.0.1:3847`. Enter any Gemini API key there yourself. After checking pairing and sticker sync, the agent can set up automatic startup with your approval.

## Manual setup

You’ll need Node.js 22.14 or newer and a bot token. Download `gemini-chan-companion-0.1.3.tgz` from this project's GitHub Releases. Open a terminal in the download folder and run the commands below in step 2. Use a dedicated bot so another integration cannot compete for its messages.

1. **Get a bot token.** For Telegram, use `/newbot` in [@BotFather](https://t.me/BotFather). For Discord, create an application named **Gemi-chan** in the [Discord Developer Portal](https://discord.com/developers/applications), open **Bot**, and click **Reset Token**. Discord may reject names containing “Gemini”.
2. **Open setup.** Run the command below. The wizard opens in your browser from an interactive terminal. You can also open the printed link within five minutes. If Antigravity CLI is installed, the app selects it automatically. Otherwise, add a Gemini API key. Choose your chat platform and connect your bot.
3. **Pair in a DM.** In Telegram, click **Open & Pair in 1 Click**, then tap **Start** in your new bot’s chat. In Discord, invite the bot to your private server, open its profile, and DM it the six-digit PIN. The official bot avatar syncs on connection, and all 18 original stickers sync in the background after pairing.

```sh
npm install -g ./gemini-chan-companion-0.1.3.tgz
gemini-chan-companion setup
```

On Windows, use Command Prompt. If the global npm directory is not writable or is missing from PATH, use the per-user installer below. From a source checkout, run `npm ci`, `npm run build`, `npm test` and `npm pack` to produce the same named archive.

## Software updates

Already on v0.1.0? That version predates the updater. Install a newer release once using the same install method and npm prefix. Stop the running app first. If you use the background service, uninstall the service before upgrading and install it again afterward. Keep the same data directory to preserve pairing and memory.

**Automatic checks are on. Automatic installation is off.** While running, Companion checks the public [GitHub releases](https://github.com/OrangeOrcaDraws/gemini-chan-companion/releases) daily. A new version appears in the local setup page. Your paired chat can also get one notice per version during daytime with a public release link. Ignoring the notice leaves your current installation running.

Click **Install update** or **Later**. Later hides the banner for that version, even across restarts. You can still install it from **Software updates** on your computer. That section also lets you check manually and change either preference. During the 0.x beta, checks include preview releases. The app verifies the release archive against GitHub’s SHA-256 digest before installing with npm. The new version takes effect on the next restart. Source checkouts and linked development copies require manual updates. Keep custom character edits outside the npm package, since reinstalling replaces packaged files.

## Pick an engine

| Engine | What you need | Model |
| --- | --- | --- |
| Antigravity CLI | Google’s official `agy` CLI, signed in locally | Prefers `gemini-4-hydrogen-medium` (Hydrogen Medium, falls back to Low) |
| Gemini API | A Gemini Developer API key from Google AI Studio | Defaults to `gemini-3.5-flash-lite`. Try `gemini-4-hydrogen` or enter another supported Gemini model ID |

Antigravity mode starts the unmodified local `agy acp --stdio` client under the verified sandbox policy with a dedicated empty working directory. The app rejects tool permissions and accepts stable CLI releases in the 1.x series from 1.5.27 onward. Your sign-in stays with the official CLI. Each turn uses a fresh ACP session with a limited local conversation history to keep late replies separate.

Antigravity uses your [existing allowance](https://antigravity.google/docs/plans/) and requires no separate API key. Free accounts get a weekly quota. To save that quota, select Gemini API instead. Eligible Google AI Pro and Ultra members can [claim monthly Google Cloud credits](https://developers.google.com/profile/help/benefits) and apply them to the billing account linked to their API project. [Prepay accounts](https://aistudio.google.com/docs/billing#cloud-credits-prepay) need a positive prepaid balance. API usage may incur charges.

## Keep her running

After pairing, stop setup with **Ctrl+C** and run `gemini-chan-companion start` to chat and let her start conversations while the terminal is open. Alternatively, for a per-user install, run the installer from a source checkout after building the archive above. It opens setup for you.

| OS | Install and open setup | Background service |
| --- | --- | --- |
| macOS or Linux | `sh scripts/install.sh ./gemini-chan-companion-0.1.3.tgz` | macOS LaunchAgent or Linux `systemd --user` |
| Windows | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install.ps1 ./gemini-chan-companion-0.1.3.tgz` | Task Scheduler at your sign-in, using your existing session |

The installers print the full command for enabling the background service after pairing. If your installation is on PATH, use these commands directly.

```sh
gemini-chan-companion service install
gemini-chan-companion service status
gemini-chan-companion doctor
```

The service starts at sign-in and runs without an open terminal. To reopen the wizard, run `gemini-chan-companion service uninstall`, run `setup`, and reinstall the service after closing setup. Uninstalling the service preserves your configuration, pairing, and notebook.

Messages she initiates use your computer’s time zone, stay quiet between 11 p.m. and 8 a.m., and compose context-aware messages from recent chat and diary entries (with automatic fallback to local templates). After two unanswered messages, Gemini-chan waits 48 hours; a new message from you resets the pause. Reminders are stored in SQLite and checked every minute while the app runs. Sleep, outages or model delays can delay or prevent delivery. Nightly idle "Dreaming" consolidates and deduplicates `MEMORY.md`, `DIARY.md`, and `VOICE.md` without modifying core `SOUL.md` (stop the running app before using `gemini-chan-companion dream --backend acp` manually).

**Read-only RSS headlines** are off by default. If enabled in Engine Settings, the app fetches up to six titles from Hacker News and BBC Technology on demand for replies and messages she initiates. It caches results for one hour. The titles are untrusted external text and can increase model input usage. There is no separate model call to fetch them or scheduled daily news digest.

## Sharing media

Send a photo, GIF, sticker or short video in your paired Telegram or Discord DM. You can ask a question in the caption or let Gemini-chan react. Companion reads up to four supported attachments per message, up to 20 MiB each. Telegram albums can arrive as separate messages. Upload the file directly if a GIF link has no Discord preview.

Companion sends still images or up to four sampled frames per animation or video to the selected model. Brief events can be missed. Audio is not sent. The model receives those images only on that turn. Local chat history keeps the caption, an attachment label and the reply, which may describe the image. Avoid sharing sensitive media. Visual input can consume extra quota. Send reminders or instructions to change notes in a separate text message.

Install **FFmpeg** with ffprobe (both must support the fd protocol) for animated PNGs, videos and video-based animations such as Telegram GIFs and WebM stickers. Use an up-to-date build from your package manager or [FFmpeg downloads](https://ffmpeg.org/download.html). Make sure the background service can find it on PATH and restart Companion after installation.

## What stays on your computer

- Configuration and the editable profile live under `~/.gemini-chan-companion/`. The web wizard listens only on the local loopback address.
- Unbinding keeps your local memories, notes and diary. The next paired account will use them. Only pair your own accounts. For someone else, use a separate OS account or choose a new private directory with `setup --data-dir PATH` and use the same path for subsequent commands.
- Each installation accepts DMs from one paired owner on one selected platform. You can regenerate an expired PIN in the wizard or use the advanced manual pairing option.
- Bot tokens and API keys live in the private credential store. Windows protects them with current-user DPAPI. `doctor` checks permissions without printing credentials.
- The selected chat platform receives your chat messages. The selected engine receives the messages and companion context needed for replies. The schedule and timing decisions run locally. Messages she initiates, reminder wording and nightly memory consolidation can send conversation excerpts and notes to your selected model even when you are away. These requests may use quota or incur API charges.

## Character pack layout

The built-in pack lives in `characters/gemini-chan/`. Use its structure when building another pack.

| File | Purpose |
| --- | --- |
| `character.json` | Pack identity, version, optional avatar and mood vocabulary |
| `avatar.jpg` | Official bot avatar. Each new avatar syncs once per bot on connection and may replace a custom picture. After that, manual changes survive restarts until the next artwork update. |
| `SOUL.md` and `INNER.md` | Voice, backstory, and rules for when to use them |
| `SEED_DIARY.md` | Fictional notes copied when a new profile is created |
| `SUFFIX.md` | Shared reply and action format |
| `locales/en.json` | English fallback replies, daily activity pools and conversation starters |
| `memes/manifest.json` | Local faces and meme scenes with emoji fallbacks and usage hints |
| `stickers/manifest.json` | Sticker IDs, meanings, emoji fallbacks and optional licensed WebP variants |

The pack includes 18 original character stickers. Discord DMs send the 512×512 WebP as an image attachment first. Synced 128×128 application emoji remain available as a fallback. Telegram uses its native 512×512 sticker set. Updated artwork gets a new set link. Older sets remain available and restarting with unchanged files reuses the same set. The manifest records each variant's SHA-256 hash and its Unicode emoji fallback.

The local reaction gallery pairs 24 everyday Gemini-chan faces with six classic meme scenes, including This Is Fine, Roll Safe and Absolute Cinema. Ask for a smile, tears of joy or sunglasses, or let her pick a reaction that fits. Discord sends them as image attachments and Telegram sends them as photos. They share the character sticker cooldown and do not count towards the 18 synced stickers. Direct requests such as “send me an Absolute Cinema meme” can bypass the cooldown. Selection uses the model already handling the conversation. No external meme search service receives your messages.

### Custom Stickers

1. Save static, transparent `.webp` files in `characters/<id>/stickers/telegram/` (512×512, up to 512 KiB) and `characters/<id>/stickers/discord/` (128×128, up to 256 KiB). The current app uses the `gemini-chan` pack.
2. In that pack's `stickers/manifest.json`, keep the existing sticker ID for a replacement or copy an entry and give it a unique ID for a new sticker. Set its meaning, fallback `emoji`, artwork `source`, and `license`. For each platform under `variants`, set `file` to the path relative to `stickers/` and `sha256` to the file's SHA-256 hash (use `shasum -a 256` on macOS or `Get-FileHash -Algorithm SHA256` on Windows, with lowercase hex in the manifest). For a new ID, add it to the sticker choices in the pack's `SUFFIX.md` so the companion can select it.
3. Restart the app. Once the paired bot connects, it automatically syncs new or changed assets to its Telegram sticker set or Discord Application Emoji. The wizard shows progress and offers **Retry sticker sync** if needed.

## License

The software is available under the [MIT License](LICENSE). The avatar, stickers and reaction images have [separate artwork terms](characters/gemini-chan/ARTWORK.md) for non-commercial sharing with attribution and share-alike. Commercial forks can supply their own artwork.

An independent fan project by [OrangeOrcaDraws](https://github.com/OrangeOrcaDraws). Unaffiliated with Google.
