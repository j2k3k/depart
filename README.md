<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.svg">
    <img alt="Depart - An Interactive Fiction Studio" src="docs/assets/banner-light.svg" width="100%">
  </picture>

  <h3>Step into a living story.</h3>

  <p>
    <strong>Depart</strong> is a free, open-source interactive fiction studio.<br>
    Play, direct, listen to, and illustrate living stories on your own computer.
  </p>

  <p>
    <em>Local by default. No accounts, no subscriptions. Add a remote model only if you want one.</em>
  </p>

  <p>
    <a href="https://github.com/j2k3k/depart/releases/latest"><img src="https://img.shields.io/github/v/release/j2k3k/depart?style=flat-square&labelColor=0a1222&color=d4a853&label=release" alt="Latest Release"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-d4a853?style=flat-square&labelColor=0a1222" alt="MIT License"></a>
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-d4a853?style=flat-square&labelColor=0a1222" alt="macOS, Windows, Linux">
    <img src="https://img.shields.io/badge/node-20%2B-d4a853?style=flat-square&labelColor=0a1222" alt="Node.js 20+">
    <img src="https://img.shields.io/badge/runs-on%20your%20hardware-d4a853?style=flat-square&labelColor=0a1222" alt="Runs on your hardware">
  </p>

  <p>
    <a href="#quick-start">Quick Start</a> &nbsp;/&nbsp;
    <a href="#features">Features</a> &nbsp;/&nbsp;
    <a href="#story-models">Models</a> &nbsp;/&nbsp;
    <a href="docs/INSTALL.md">Install Guide</a> &nbsp;/&nbsp;
    <a href="docs/ARCHITECTURE.md">Architecture</a> &nbsp;/&nbsp;
    <a href="SECURITY.md">Security</a>
  </p>
</div>

<br>

<p align="center">
  <img src="web/assets/guide/11-hero-scene.jpg" alt="Depart reading view showing inline painted scene artwork alongside the docked Scene and Chapters drawer with Catch-Up Recap, Now in Scene facts, and Cast Nearby character portraits" width="100%">
</p>

---

## Why Depart

**Somewhere between a novel and a game. You play, the model narrates, and your machine keeps everything.**

| For storytellers | For local-AI tinkerers |
|---|---|
| A narrator that tracks who is in the scene, what they carry, and what was promised. | KoboldCpp-native: in-app model hot-switching, KV-slot borrowing, painter unload/reload, and Try Guard. |
| Speak in character with delivery tones and scene vibes, and hear replies performed in distinct voices. | One script installs everything, including a SHA-256-verified portable Node.js 22 runtime. No admin rights required. |
| Branch any moment. A Try stays in memory until you discard it or save it as a fork. | Hybrid routing: pair a local story model with a remote helper (or vice versa), with Private Tries kept local-only. |
| Reads like a book, with five themes, from phone to desktop. | Configure by file, environment, or CLI. Fail-closed stop, pure-Node encrypted backups, and a 21-device test matrix. |

---

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="web/assets/guide/12-composer.jpg" alt="Reading view with passage version switcher, floating Voice Mini-Player, and open Composer in Say mode with Whisper tone and Banter vibe" width="100%">
      <h3>Four ways to play</h3>
      <p>Act with Do, speak with tone in Say, steer or write verbatim prose with Cue, or paint the moment with See. Or tap Continue, or invite a Peril, Twist, or Surprise from the Ideas tray (tap to play, hold to edit) with optional turn-based event offers. Undo, redo, retry with a note, and compare versions on any passage.</p>
    </td>
    <td width="50%" valign="top">
      <img src="web/assets/guide/13-forks-tries.jpg" alt="Stories Library showing an active ephemeral Try card and an expanded grouped Fork Tree beneath the parent story" width="100%">
      <h3>Branch without consequence</h3>
      <p>Open an ephemeral <strong>Try</strong> from any passage. It lives in memory only so you can explore freely, then discard cleanly or save it as a fork in your story's tree.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="web/assets/guide/14-story-cards.jpg" alt="Story Tools Cards tab displaying character and location Story Cards with portraits alongside a shared lore book" width="100%">
      <h3>A world that remembers</h3>
      <p><strong>Story Cards</strong> keep characters, locations, and lore consistent alongside automatic memory and a live Now in Scene drawer. Share whole settings as World Packs, or import SillyTavern stories, lorebooks, and character cards.</p>
    </td>
    <td width="50%" valign="top">
      <img src="web/assets/guide/15-voice-studio.jpg" alt="Voice Studio modal for tuning a Narrator voice with natural-language directions, vibe chips, multi-take comparison, and custom clip upload" width="100%">
      <h3>Hear the whole cast</h3>
      <p>Optional local Read Aloud gives every speaker their own voice. Audition, blend, and direct voices in <strong>Voice Studio</strong>, keep favorites in My Voices, and record or upload your own clips.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="web/assets/guide/16-scene-painting.jpg" alt="Inline painted scene showing Mira Vance and Bram Hollow beneath the lit stone archway paired with See mode composer and Cast reference pills" width="100%">
      <h3>Paint the scene</h3>
      <p>Optional local <strong>Scene Painting</strong> illustrates passages inline and paints Story Card and Expression portraits. Tweak a scene in plain words, repaint with the same prompt, and keep characters consistent with reference portraits.</p>
    </td>
    <td width="50%" valign="top">
      <img src="web/assets/guide/17-guided-setup.jpg" alt="Guided Setup Walkthrough showing Local AI, Hybrid Local plus API, and Remote API Only engine selection cards" width="100%">
      <h3>Your model, your call</h3>
      <p>Runs locally on <strong>KoboldCpp</strong>, Ollama, LM Studio, or llama-server. You can also connect OpenRouter, Anthropic, OpenAI, Gemini, and more, or a private server on your LAN, in Remote-only or Hybrid mode.</p>
    </td>
  </tr>
</table>

### Also included

- **Guided browser setup (`/help`).** Connect or download local AI, test servers live, configure or skip Read Aloud, Scene Painting, and phone access, or search the built-in FAQ without editing JSON.
- **Phone and tablet app.** Install Depart as a responsive PWA on iOS, Android, iPad, and desktop. Reach your machine over Tailscale HTTPS via optional **Depart Gate** with Passkeys / Face ID or passwords and isolated per-user workspaces.
- **Encrypted cross-platform backups.** Pure-Node AES-256-GCM + scrypt `.departbak` archives that work identically on macOS, Windows, and Linux with zero external dependencies.
- **Offline-first updates.** Automatic update checks are off by default (`update.autoCheck: false`). Check manually in **Story Tools -> AI -> Update Depart** and inspect full patch notes before accepting.
- **Coming from another app?** Host admins can install the lightweight, optional, SHA-256-verified **External Importers Add-on** from **Stories -> Import** (removable anytime) to bring stories and worlds over from **AI Dungeon**, **NovelAI**, and **KoboldAI / KoboldAI Lite**.

---

## Quick Start

Download and run **one script** for your OS, then follow the guided walkthrough in your browser at `http://127.0.0.1:8000`.

### macOS and Linux

Download [`install.sh`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh) or run in your terminal:

```bash
curl -fsSLO https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh && sh install.sh
```

### Windows

Download [`install.ps1`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.ps1) (or double-click [`Install_Depart.bat`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/Install_Depart.bat)), or run in **PowerShell**:

```powershell
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.ps1 -OutFile install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

**What the installer does:**

1. Pulls down Depart into `~/Documents/Depart` (`%USERPROFILE%\Documents\Depart` on Windows; pass `--dir` / `-Dir` to change). Re-running updates Depart safely without touching your stories, models, or config.
2. Uses your existing Node 20+ or installs an official SHA-256-verified portable Node.js 22 LTS runtime inside `.runtime/node` with no admin or `sudo` needed.
3. Lets you choose **Guided browser setup** (default) or **Quick terminal setup** (`--browser` / `--terminal`) to connect or download KoboldCpp and a starter story model matched to your memory.
4. Creates a Desktop shortcut and a safe uninstaller (`Uninstall_Depart.*`) right in your Depart folder, then opens Depart in your browser.

> [!NOTE]
> Playing in a browser on your own computer needs nothing extra. Tailscale, passkeys, Read Aloud, Scene Painting, and Remote APIs are all optional and can be enabled later anytime.

> [!TIP]
> Visit `http://127.0.0.1:8000/help` anytime to revisit Guided Setup, search Common Questions & Answers, or view uninstall steps.

---

## How It Fits Together

```mermaid
flowchart LR
  A["Browser or installed app<br/>desktop, phone, tablet"] -->|"localhost or Depart Gate"| B["Depart server<br/>Node.js, port 8000"]
  B --> C["Story model<br/>KoboldCpp, Ollama, LM Studio, llama-server"]
  B -.->|"optional"| D["Remote API<br/>OpenRouter, Anthropic, OpenAI, Gemini, LAN"]
  B -.->|"optional"| E["Read Aloud<br/>Qwen3-TTS, Kokoro / OpenAI-TTS"]
  B -.->|"optional"| F["Scene Painting<br/>mflux, Stable Diffusion"]
  B --> G[("Your stories<br/>on local disk")]
```

For the full 8-layer system topology, cross-layer request flows, and contributor invariants, see the [Architecture Reference](docs/ARCHITECTURE.md).

---

## Story Models

**KoboldCpp** is recommended and live-verified across macOS, Windows, and Linux (unlocking in-app model hot-switching, KV-slot borrowing, painter unload/reload, and Try Guard). Loopback **Ollama**, **LM Studio**, and **`llama-server`** are also supported (beta). Native prompt formats are auto-detected from GGUF chat templates for **Gemma 4** (base models and fine-tunes), **Qwen 3 / 3.6 / 4**, **Llama 3 / 4**, **Mistral**, and **ChatML** models. Prefer not to host a local LLM? Switch Step 1 of Guided Setup (`/help?step=story&mode=api#setup`) to **Remote API Only** or **Hybrid**.

| System Memory | Recommended Model | Format / Size | Notes |
|---|---|---|---|
| **32 GB+** | **Glistening-Gem-31B-v2.2** | `Q4_K_M`, ~18 GB | Gemma 4 31B fine-tune; live-verified **primary pick** (one-click download in installer) |
| **32 GB+** | **Qwen3.6-27B** | `Q4_K_M`, ~16 GB | Live-verified; balanced prose and sharp dialogue |
| **48 GB+** | **Qwen4-35B-A3B** | `UD-Q4_K_M`, ~35 GB | Live-verified fast MoE with native Depart support |
| **16-31 GB** | **Qwen3-14B** | `Q4_K_M`, ~9 GB | Lighter tier / Ollama `qwen3:14b` |
| **8-16 GB** | **Qwen3-8B** / **Llama-3.1-8B** | `Q4_K_M`, ~5 GB | Fast laptop quickstart / Ollama `qwen3:8b` or `llama3.1:8b` |

---

## Reference & Advanced Setup

<details>
<summary><strong>Manual install, everyday CLI commands, and uninstall</strong></summary>

#### Already cloned or extracted Depart?

Run the installer script directly inside your Depart folder (it skips re-downloading Depart):

```bash
# macOS / Linux
./scripts/install.sh

# Windows (or double-click scripts\Install_Depart.bat)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1
```

#### Everyday CLI commands

```bash
npm run setup                           # Re-run guided setup (connects or downloads local AI)
npm run doctor                          # Check Node, memory, models, and optional add-ons
node bin/depart.mjs start --open        # Start Depart and open http://127.0.0.1:8000
node bin/depart.mjs start --detach      # Run in the background
node bin/depart.mjs status              # Live status, PID, backend, and open Tries
node bin/depart.mjs start --restart --detach
node bin/depart.mjs stop                # Fail-closed stop (refuses during an active Try or turn)
node bin/depart.mjs gate pair           # Optional: one-time pairing link for phone/tablet Gate
node bin/depart.mjs gate user add alice # Optional: invite a friend with an isolated workspace
node bin/depart.mjs gate status         # Optional: view Gate accounts, passkeys, and sessions
```

#### Uninstall

Every install places a safe uninstaller directly in your Depart folder (`Uninstall_Depart.bat` on Windows, `Uninstall_Depart.command` on macOS, `Uninstall_Depart.sh` on Linux). It stops Depart safely, cleans KoboldCpp runtime/temp files, and **keeps your stories and downloaded models by default** (pass `--all` / `-All` to remove everything; full details are also at `http://127.0.0.1:8000/help#uninstall`):

```bash
# macOS / Linux (or double-click Uninstall_Depart.command on macOS)
./Uninstall_Depart.sh   # or: ./scripts/uninstall.sh

# Windows (or double-click Uninstall_Depart.bat in your Depart folder)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall.ps1
```

</details>

<details>
<summary><strong>Using Ollama, LM Studio, or llama-server (OpenAI-Compatible Mode - Beta)</strong></summary>

Start your local server and click **Local AI Setup** in the browser, or configure `config.local.json`:

```json
{
  "kcpp": {
    "backend": "openai-compat",
    "host": "127.0.0.1",
    "port": 11434,
    "model": "qwen3:8b"
  }
}
```

Or via environment variables:

```bash
DEPART_LLM_BACKEND=openai-compat DEPART_KCPP_PORT=11434 DEPART_LLM_MODEL=qwen3:8b node bin/depart.mjs start
```

</details>

<details>
<summary><strong>Optional Remote LLM API and Hybrid Mode (OpenRouter, Anthropic, OpenAI, Gemini, or Private LAN)</strong></summary>

Depart stays **100% offline local by default** (`api.enabled: false`). To use an external provider or a self-hosted LLM on another machine over LAN/Tailscale, open `http://127.0.0.1:8000/help?step=story&mode=api#setup` and choose **Remote API Only** (`kcpp.backend: "none"`, keeping local Read Aloud and Scene Painting working) or **Hybrid** (toggle Story turns and background Helpers live in **Story Tools -> AI**, pair a cheaper `helperModel`, and keep Private Tries local-only).

Native Anthropic Messages includes automatic 2-breakpoint prompt caching. Example `config.local.json`:

```json
{
  "kcpp": { "backend": "none" },
  "api": {
    "enabled": true,
    "provider": "openrouter",
    "protocol": "openai-chat",
    "baseUrl": "https://openrouter.ai/api/v1",
    "apiKey": "sk-or-v1-...",
    "model": "anthropic/claude-sonnet-4.6",
    "helperModel": "openai/gpt-4.1-mini",
    "maxContext": 32768,
    "storyRoute": "api",
    "helperRoute": "api",
    "remoteTries": "auto"
  }
}
```

For a self-hosted server on your LAN/Tailscale (such as Ollama or vLLM on a second PC), add its exact `host:port` to `api.privateHosts` (config/env-only for SSRF safety, never editable over HTTP):

```json
"privateHosts": ["192.168.1.50:11434"]
```

</details>

<details>
<summary><strong>Optional add-ons (Read Aloud, Scene Painting, Depart Gate, External Importers)</strong></summary>

Open `http://127.0.0.1:8000/help#setup` once Depart is running to auto-detect, test, and enable optional add-ons graphically, or see [docs/INSTALL.md](docs/INSTALL.md) for manual instructions:

- **Read Aloud & Custom Voices:** `Qwen3-TTS` via `mlx-audio` (Apple Silicon: full Voice Studio, A/B/C auditions, 2-phase voice blending, Delivery Takes, mobile-safe clip upload/cloning, and `references.json` presets) or Kokoro-FastAPI / `openai-tts` (Windows, Linux, macOS: live voice catalog, Kokoro voice blending, speed, and expressive delivery nudges).
- **Scene Painting:** `mflux` (`Z-Image-Turbo`, `FLUX.2-klein-4B`, `Qwen-Image-2.1-Turbo`) on Apple Silicon, or KoboldCpp built-in SD / `sd-webui` / `openai-images` cross-platform, with a persistent warm painter across consecutive paints.
- **Phone & Tablet Access:** Tailscale + Depart Gate for invite-only HTTPS access with Passkeys / Face ID or passwords and isolated per-account libraries.
- **External Importers Add-on:** Kept outside Depart's core install so the app stays lean unless migrating from another platform. Host admins can click **Download Importers Add-on** in **Stories -> Import** (SHA-256 verified from GitHub Releases, no restart required, removable anytime) to import from **AI Dungeon**, **NovelAI**, and **KoboldAI / KoboldAI Lite**. Installed add-ons in `addons/` are preserved across Depart updates.

</details>

<details>
<summary><strong>Configuration reference (config.local.json & environment variables)</strong></summary>

Depart resolves configuration in priority order: CLI overrides > `DEPART_*` env vars > `./config.local.json` (or `DEPART_CONFIG`) > OS-aware defaults. Copy [config.example.json](config.example.json) to `config.local.json` (or run `npm run setup`) to customize:

| Setting | Env Variable | Default |
|---|---|---|
| Server port | `DEPART_PORT` | `8000` |
| Data directory | `DEPART_DATA_ROOT` | `./data` (`./data.noindex` on macOS) |
| Models directory | `DEPART_MODELS_DIR` | `./models` |
| Image models directory | `DEPART_IMAGE_MODELS_DIR` | `<modelsDir>/image_models` |
| Default player name | `DEPART_PLAYER_NAME` | `Traveler` |
| LLM backend mode | `DEPART_LLM_BACKEND` | `koboldcpp` (`koboldcpp`, `openai-compat`, or `none` for API-only) |
| LLM server port | `DEPART_KCPP_PORT` | `5011` |
| LLM explicit model ID | `DEPART_LLM_MODEL` | Auto-detected from backend (`/v1/models`) |
| KoboldCpp binary | `DEPART_KCPP_BIN` | Auto-discovered per OS/arch |
| Default GGUF model | `DEPART_DEFAULT_MODEL` | First available `.gguf` in `modelsDir` |
| Context size / threads | `DEPART_CONTEXT_SIZE`, `DEPART_KCPP_THREADS` | `32768` / half CPU cores (2-8) |
| Remote API enable / provider / protocol | `DEPART_API_ENABLED`, `DEPART_API_PROVIDER`, `DEPART_API_PROTOCOL` | `false` / `openrouter` / `openai-chat` (`openai-chat` or `anthropic`) |
| Remote API endpoint & key | `DEPART_API_BASE_URL`, `DEPART_API_KEY` | Provider default / empty (host-only `0600`, never sent to browser) |
| Remote API story & helper models | `DEPART_API_MODEL`, `DEPART_API_HELPER_MODEL` | Empty (pick in Guided Setup or Story Tools -> AI) |
| Remote API routing & context cap | `DEPART_API_STORY_ROUTE`, `DEPART_API_HELPER_ROUTE`, `DEPART_API_MAX_CONTEXT` | `local` (or `api` when backend is `none`) / `32768` |
| Remote API Try privacy & LAN allowlist | `DEPART_API_REMOTE_TRIES`, `DEPART_API_PRIVATE_HOSTS` | `auto` (`auto`/`allow`/`block`) / `[]` (config/env-only `host:port` list) |
| Model profiles JSON | `DEPART_MODEL_PROFILES` | `server/relay/model-profiles.json` |
| Voice presets folder | `DEPART_VOICE_PRESETS_DIR` | `<dataRoot>/voice-presets` |
| Apple FoundationModels voice helpers | `DEPART_TTS_APPLE_MODELS` | `false` (off by default; cross-platform LLM casting used instead) |
| Gate password min length | `DEPART_GATE_PASSWORD_MIN_LENGTH` | `12` (`4`-`128`, configurable by host admin) |
| Daily update check | `DEPART_UPDATE_AUTO_CHECK` | `false` (offline by default; opt-in via Story Tools -> AI) |

See [examples/world-rules-example.json](examples/world-rules-example.json) for an example World Rules & Voice Archetypes pack.

</details>

<details>
<summary><strong>Encrypted local backups & testing suite</strong></summary>

#### Encrypted Local Backups (Cross-Platform)

Pure-Node AES-256-GCM + scrypt encrypted backups that work identically on macOS, Windows, and Linux with zero external dependencies:

```bash
node bin/depart.mjs backup --dest ./backups
node bin/depart.mjs verify ./backups/depart-backup-YYYYMMDD-HHMMSS.departbak
node bin/depart.mjs restore ./backups/depart-backup-YYYYMMDD-HHMMSS.departbak --dest ./restored-data
```

#### Testing

```bash
npm run lint           # Zero-network AST static linter across bin/, server/, shared/, web/js/, tests/
npm run test:fast      # All Node unit/integration suites + 160-passage stress test
npm test               # Full suite (includes WebKit E2E on macOS)
npm run test:devices   # Full suite + 21-device WebKit & Chrome/Blink responsive matrix
npm run test:eval      # Local live story quality eval harness (requires a running Story AI)
npm run build:release  # Build & verify a clean, zero-leak playable release bundle in dist/
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the contributor Architecture Reference (8-layer topology, data flows, and protected security/privacy/UX invariants).

</details>

---

<p align="center">
  <a href="docs/ARCHITECTURE.md">Architecture</a> &nbsp;/&nbsp;
  <a href="SECURITY.md">Security</a> &nbsp;/&nbsp;
  <a href="LICENSE">MIT License</a> &nbsp;/&nbsp;
  <a href="THIRD_PARTY_LICENSES.md">Third-Party Notices</a> &nbsp;/&nbsp;
  Maintained by <a href="https://cantosai.com">Cantos AI</a>
</p>
