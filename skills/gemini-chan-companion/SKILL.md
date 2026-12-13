---
name: gemini-chan-companion
description: Set up Gemini-chan Companion on the user's computer for Telegram or Discord DMs. Use when asked to install it, operate the local wizard and pair a bot, or enable the companion as a background service.
---

# Gemini-chan Companion

## Browser-Assisted Dual-Platform Playbook (Telegram Recommended + Discord)

**Recommend Telegram first** unless the user asks for Discord. Verification steps vary. Each installation pairs one owner on one platform. Run the CLI and open the local wizard on the same computer.

### Browser capability check

Use any available browser or Computer Use tool to handle the web steps—do not assume a specific browser. Preferred universal options include Antigravity's built-in `/browser` agent, Google's official [Chrome DevTools plugin](https://developer.chrome.com/docs/devtools/agents), Playwright/CDP, or ego-browser if the user uses it. Use a session the user can take over. If no browser tool can operate the platform and the local wizard, start the wizard and give the three manual steps below for the chosen platform.

### Credential and handoff rules

- Keep Bot Tokens and Gemini API keys out of agent chat, tool inputs and outputs, terminal commands, screenshots, and logs. A browser script may transfer a Bot Token only from the official platform page to the wizard's `#token` field at `http://127.0.0.1:3847`. Keep the value in browser script memory and the DOM. Return only a success flag and never `console.log` it. Skip snapshots, screenshots, traces, and request inspection that could expose it. If your tool cannot make this transfer without exposing the value, hand off the paste to the user in the local wizard and resume afterward. The user always enters any Gemini API key directly in the local wizard.
- Pause and hand control to the user at any login, QR sign-in, hCaptcha or other human verification, 2FA, password confirmation, or Discord server authorization. Let the user complete it and resume only when they return control. Never bypass these checks.
- Antigravity mode uses the official, unmodified local `agy acp --stdio` CLI. Never extract, copy, or proxy Antigravity OAuth credentials.

### 1. Check the local environment

Run `node --version` and require Node.js 22.14.0 or newer. Check whether the official `agy` CLI is on PATH. If using Antigravity, run `agy login --status`. If signed out, hand off the official `agy login` flow to the user. If the user chooses Gemini API mode, have them enter their key and click **Save** in the wizard. Use `doctor` for local diagnostics as needed.

For videos, video-based GIFs and animated PNGs, check that both `ffmpeg -protocols` and `ffprobe -protocols` list `fd` on the service PATH. If missing, offer to install a current FFmpeg build. Text and still images can work without it. Explain that the selected AI engine receives photos or sampled frames when the owner sends media.

### 2. Start the wizard

Use the installed `gemini-chan-companion setup` and keep it running through pairing. For a new install, use the versioned .tgz installer from [GitHub Releases](https://github.com/OrangeOrcaDraws/gemini-chan-companion/releases). Run `npm install -g ./gemini-chan-companion-VERSION.tgz` in the download folder, replacing VERSION with the actual archive version. From a cloned checkout, run `npm ci`, `npm run build`, then `node dist/cli/index.js setup`. Unbinding preserves the local notebook for the next paired account. Explain this before switching accounts and use a fresh data directory for a different person. Messages she sends first, reminders and memory consolidation can use model quota. Use the same CLI entry point for the remaining commands.

Reuse the setup tab if it opens automatically. Otherwise, open the full loopback link printed by the CLI within five minutes. The access ticket is single-use. If a different browser already used it and you cannot operate that tab, use the user's browser for the wizard or restart your setup process to get a fresh link. A noninteractive terminal can print the link without auto-opening it.

### 3. Create, connect, and pair the chosen bot

The official avatar (`avatar.jpg`) syncs on connection. The 18 original stickers sync in the background after pairing.

#### Telegram (Recommended)

1. Open [Telegram Web](https://web.telegram.org/). If signed out, hand off QR sign-in. If the user prefers their phone, have them send `/newbot` to [@BotFather](https://t.me/BotFather) there, then paste the token themselves in the local wizard. Resume from the connect or pairing step.
2. In the signed-in web session, open the official **@BotFather** chat and send `/newbot`. Enter a display name such as **Gemini-chan**, then a unique username ending in `_bot`. Select **Telegram** in the local wizard, transfer the token into `#token` using the credential rules above, and click **Connect Telegram Bot**.
3. Open the wizard's **Open … & Pair in 1 Click ↗** link and click **Start** in the new bot's chat. If the link opens a client you cannot control, find the new bot in Telegram Web and DM it the six-digit PIN from the wizard, or have the user tap **Start** in their client. Use **New PIN** if it expired. Check for **Paired with Gemini-chan!** and leave the bot chat open for the user.

#### Discord (Alternative — expects multiple verification prompts)

1. Open the [Discord Developer Portal](https://discord.com/developers/applications). Hand off sign-in if needed.
2. Click **New Application** and enter **Gemi-chan**. Use this spelling because Discord rejected names containing **Gemini** in live setup. Check the service terms box and click **Create**. Hand off any hCaptcha.
3. Open **Bot**, click **Reset Token**, and confirm the reset for this new bot. Hand off any 2FA or password prompt. Leave all **Privileged Gateway Intents** off.
4. Select **Discord** in the local wizard. Transfer the token into `#token` using the credential rules above and click **Connect Discord Bot**.
5. Open **1. Invite Bot to Your Private Server ↗** from the wizard. Hand control to the user to select a private server they manage or create an empty server, then authorize the bot. Resume when they return control.
6. Open [Discord](https://discord.com/channels/@me), enter that server, and expand its member list. Find the online **Gemi-chan**, open its profile, and DM it the six-digit PIN from the wizard. Use **New PIN** if it expired. Check for **Paired with Gemini-chan!** and leave the DM open for the user.

#### Manual fallback

Give only the three steps for the user's selected platform.

**Telegram (Recommended)**

1. Open [@BotFather](https://t.me/BotFather), send `/newbot`, and follow the prompts to name your bot.
2. In the local wizard, choose **Telegram**, paste the token BotFather gives you, and click **Connect Telegram Bot**.
3. Open the wizard's **Open … & Pair in 1 Click ↗** link and tap **Start**. You can also send the wizard's six-digit PIN directly to your new bot.

**Discord**

1. Create **Gemi-chan** in the [Discord Developer Portal](https://discord.com/developers/applications). Open **Bot**, click **Reset Token**, and copy the token.
2. In the local wizard, choose **Discord**, paste the token, and click **Connect Discord Bot**.
3. Use the wizard's invite link to authorize the bot in your private server. Open the bot's profile from the member list and DM it the wizard's six-digit PIN.

### 4. Verify and offer the background service

Run `status` and check for `Owner: paired` and `Stickers: 18/18 ready`. Keep setup open and recheck while the stickers sync. If sync reports an error, click **Retry sticker sync** in the wizard. Run `doctor` if a check fails.

Ask whether the user wants Gemini-chan to start automatically at sign-in. If they agree, stop the setup process you started and run `service install` from a permanent install or a checkout the user plans to keep. For an installed release archive, use `gemini-chan-companion service install`. For a checkout, run `node dist/cli/index.js service install`. Verify with `service status`. If they prefer manual startup, stop setup and use `start` in a local terminal.

## Troubleshooting

- **Unsupported Node.js.** Upgrade to Node.js 22.14.0 or newer, open a fresh terminal, and rerun `node --version`.
- **Expired wizard link.** Restart setup and open the new full link. If you paste it into an already-open wizard tab, the page reloads automatically.
- **Discord DM unavailable.** Confirm the bot and user share a private server and DMs are allowed in that server's privacy settings. Generate a new PIN if it expired.
- **Antigravity sign-in.** Run `agy login --status`. If needed, have the user sign in with `agy login` and check again.
- **Local diagnostics.** Run `gemini-chan-companion doctor` or `node dist/cli/index.js doctor` from a checkout. Run `status` for pairing and sticker progress.
