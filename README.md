# Depart

**Depart** is a free, open-source interactive fiction studio and cross-device web app.

Play, direct, listen to, and illustrate living stories entirely on your own hardware (**macOS, Windows, and Linux**) — zero cloud accounts, zero subscriptions, zero lock-in — or optionally connect an external **Remote LLM API** (OpenRouter, Anthropic Claude, OpenAI, Google Gemini, DeepSeek, Groq, or a self-hosted LAN/Tailscale server) in **API-Only** or **Hybrid** mode.

---

## Quick Start

Download and execute **one script** for your OS. It pulls down everything you need automatically — **Depart**, a local **Node.js 22** runtime (if you don't have Node 20+), and optionally **KoboldCpp + a story model** matched to your memory — then opens Depart in your browser at `http://127.0.0.1:8000`.

> **Nothing extra required:** Playing in your browser on your own computer does not need Tailscale, passkeys, Read Aloud, or Scene Painting. Turn on any of those later whenever you want.

### macOS

Download [`install.sh`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh) or run in **Terminal**:

```bash
curl -fsSLO https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh && sh install.sh
```

### Windows

Download [`install.ps1`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.ps1) (or double-click [`Install_Depart.bat`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/Install_Depart.bat)), or run in **PowerShell**:

```powershell
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.ps1 -OutFile install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

### Linux

Download [`install.sh`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh) or run in your terminal:

```bash
curl -fsSLO https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh && sh install.sh
```

### What the installer does

| Step | What happens |
|---|---|
| **1. Pulls down Depart** | Prompts for your install folder (defaults to `~/Documents/Depart`, or `%USERPROFILE%\Documents\Depart` on Windows; pass `--dir` / `-Dir` to skip the prompt). Re-running updates Depart safely without touching your stories, models, or config. |
| **2. Ensures Node.js 22** | Uses your existing Node 20+ or installs an official SHA-256-verified portable Node.js 22 LTS runtime inside `.runtime/node` — no admin or `sudo` needed. |
| **3. Choose your setup style** | Lets you choose between **Guided browser installation** (default — opens **`http://127.0.0.1:8000/help#setup`** to connect local AI, optionally download KoboldCpp / a starter model, and configure or skip Read Aloud, Scene Painting, and Phone access visually) or **Quick terminal installation** (scans `127.0.0.1` and optionally downloads KoboldCpp / a model right in the terminal; pass `--browser`/`-Browser` or `--terminal`/`-Terminal` to skip the prompt). |
| **4. Opens Depart** | Places an uninstaller right in your Depart folder (`Uninstall_Depart.bat` / `Uninstall_Depart.command` / `Uninstall_Depart.sh`), creates a **Depart** icon on your Desktop (`Depart.lnk` on Windows, `Depart.app` on macOS, `Depart.desktop` on Linux), and opens your chosen setup or play page in your browser. Visit **`http://127.0.0.1:8000/help`** anytime to revisit the walkthrough, search Common Questions & Answers, or view uninstall instructions. |

<details>
<summary><strong>Manual install, everyday CLI commands, Ollama / LM Studio, and Remote API / Hybrid setup</strong></summary>

#### Already cloned or extracted Depart?
Run the same script right inside your Depart folder (it skips re-downloading Depart):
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

> **Graphical Setup & Help (`/help`):** Open **`http://127.0.0.1:8000/help`** (or **Setup Local AI** / **Story Tools -> AI -> Setup** anytime) to walk graphically through Story AI, optional Read Aloud voices, Scene Painting, and Phone & Tablet access — skip any optional step, test local servers live, save without restarting, or search the built-in Common Questions & Answers.

#### Uninstall
Every install places a safe uninstaller directly in your Depart folder (`Uninstall_Depart.bat` on Windows, `Uninstall_Depart.command` on macOS, `Uninstall_Depart.sh` on Linux). It stops Depart safely, cleans KoboldCpp runtime/temp files, and **keeps your stories and downloaded models by default** (pass `--all` / `-All` to remove everything; full details are also at **`http://127.0.0.1:8000/help#uninstall`**):
```bash
# macOS / Linux (or double-click Uninstall_Depart.command on macOS)
./Uninstall_Depart.sh   # or: ./scripts/uninstall.sh

# Windows (or double-click Uninstall_Depart.bat in your Depart folder)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall.ps1
```

#### Using Ollama, LM Studio, or `llama-server` (OpenAI-Compatible Mode — Beta)
Start your server and click **Setup Local AI** in the browser, or set `config.local.json`:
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
`DEPART_LLM_BACKEND=openai-compat DEPART_KCPP_PORT=11434 DEPART_LLM_MODEL=qwen3:8b node bin/depart.mjs start`

#### Optional Remote LLM API & Hybrid Mode (OpenRouter, Anthropic, OpenAI, Gemini, or Private LAN)
Depart stays **100% offline local by default** (`api.enabled: false`). To use a cloud provider or a self-hosted server on another PC on your LAN/Tailscale, open **`http://127.0.0.1:8000/help?step=story&mode=api#setup`** and pick **Remote API Only** (no local LLM needed) or **Hybrid** (keep a local model alongside a Remote API and toggle Story turns or background Helpers live in **Story Tools -> AI**).

Or configure `config.local.json` directly (e.g. API-only with Anthropic + Haiku helper, or OpenRouter):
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
For a self-hosted server on your LAN/Tailscale (e.g. Ollama or vLLM on a second PC), add its exact `host:port` to `api.privateHosts` (config/env-only for SSRF safety, never editable over HTTP):
```json
"privateHosts": ["192.168.1.50:11434"]
```

</details>

---

## Features

- **Expressive Play Modes:** Act with **Do**, speak with delivery tones and scene vibes in **Say** (single line or full exchange), steer the narrator or quote exact verbatim prose with **Cue**, or tap **Continue** — with Undo, Redo, Retry with notes, and instant branching.
- **Living Worlds & Story Cards:** Keep characters, locations, and lore consistent with **Story Cards**, automatic story memory, timeline **Forks**, and portable **World Packs** (`.worldpack.json`) bundling scenarios, cards, narrator styles, voice archetypes, and painting rules for any universe.
- **Ephemeral Tries:** Branch any story into a sandboxed **Try** held in memory so you can experiment freely and either discard cleanly or choose **Save as fork** to keep it as a saved branch.
- **Full-Cast Read Aloud & Voice Studio:** Optional local TTS with automatic speaker casting, 6 one-tap Narrator genre presets (Classic Literary default plus Warm Modern, Intimate / Close, Light Novel, Hardboiled Noir, and Calm Sci-Fi), a user-wide **Player Voice** default with per-story overrides, and a Portrait-parity **Voice Studio** supporting A/B/C auditions, voice blending, vocal size, 10 languages, live Kokoro/OpenAI-TTS voice catalogs & speed controls, automatic everyday expressive delivery + per-character **Delivery Takes (0/5)**, a private cross-story **My Voices** library, and mobile-safe custom clip upload/mic recording. Clicking **Read last passage** before TTS is configured offers a one-click jump to the graphical voice setup step.
- **Scene Painting & Portraits:** Optional local image generation via **See** mode for inline scene illustrations and Story Card portraits, with inline **Tweak** (guided scene edits on reference models or prompt steering in Tries/Mature mode, plus collapsible Advanced prompt editing and optional AI rewrite), prompt-preserving `+` / `Repaint`, a persistent warm painter that stays loaded across consecutive paints until you return to story or voice work, Portrait Tweaks (A/B/C picks and deriving style from another character), batch Expression portraits, Size & plain-English Mood words, live Cast & Mood preview in **See**, style presets, reference consistency, selectable local image models, and guided setup if unconfigured.
- **Optional Remote LLM API & Hybrid Routing:** Stay 100% offline local by default, or opt in to **OpenAI Chat Completions** (OpenRouter, OpenAI, Google Gemini, DeepSeek, Groq, xAI, Mistral, Together, Fireworks, Custom HTTPS), native **Anthropic Messages** (Claude, with automatic 2-breakpoint prompt caching), or an allowlisted private LAN/Tailscale server (`api.privateHosts`). Run **Remote API Only** (`kcpp.backend: "none"`, keeping local Read Aloud and Scene Painting working) or **Hybrid Mode** to toggle Story turns and background Helpers (memory, Story Cards, speaker casting) live mid-story, pair a cheaper `helperModel`, and protect Private Tries with Hybrid local-only locking and external API indicators.
- **Cross-Device PWA, Guided Setup & Offline-First Updates:** Phone-first responsive UI installable on iOS, Android, iPad, and desktop with 5 themes (`Default`, `Dark`, `Grimoire`, `Chronicle`, `Light`, plus `Auto`), a unified **Setup & Help** page (`/help`) with graphical step-by-step setup and searchable FAQ, opt-in in-app updates with full patch notes before accepting, and an optional invite-only remote **Gate** (`server/gate`) over Tailscale HTTPS supporting Passkeys / Face ID, Username + Password sign-in, and isolated per-user workspaces.

---

## Story Models & Requirements

**KoboldCpp** is recommended and live-verified across macOS, Windows, and Linux (unlocking in-app model hot-switching, KV-slot borrowing, scene painter unload/reload, and crash-proof Try Guard). Loopback **Ollama**, **LM Studio**, and **`llama-server`** are also supported (beta). Don't want to run a local LLM? Switch Step 1 of Guided Setup (`/help?step=story&mode=api#setup`) to **Remote API Only** (`kcpp.backend: "none"`) or **Hybrid** to use OpenRouter, Anthropic Claude, OpenAI, Gemini, DeepSeek, Groq, or an allowlisted LAN/Tailscale server.

| System Memory | Recommended Model | Format / Size | Notes |
|---|---|---|---|
| **32 GB+** | **Glistening-Gem-31B-v2.2** | `Q4_K_M` ≈ 18 GB | Live-verified **primary pick** (one-click download in installer) |
| **32 GB+** | **Qwen3.6-27B** | `Q4_K_M` ≈ 16 GB | Live-verified; balanced prose and sharp dialogue |
| **24–31 GB** | **Qwen4-35B-A3B** | `Q4_K_M` ≈ 21 GB | Live-verified fast MoE with native Depart support |
| **16 GB** | **Qwen3-14B** | `Q4_K_M` ≈ 9 GB | Lighter tier · Ollama `qwen3:14b` |
| **8–16 GB** | **Qwen3-8B** / **Llama-3.1-8B** | `Q4_K_M` ≈ 5 GB | Fast laptop quickstart · Ollama `qwen3:8b` / `llama3.1:8b` |

### Optional Add-Ons

Open **`http://127.0.0.1:8000/help#setup`** once Depart is running to auto-detect, test, and enable optional add-ons graphically (skip anything you don't need, no JSON editing required), or see **[docs/INSTALL.md](docs/INSTALL.md)**:

- **Read Aloud & Custom Voices:** `Qwen3-TTS` via `mlx-audio` (Apple Silicon — full Voice Studio, A/B/C auditions, 2-phase voice blending & Delivery Takes, in-app mobile-safe clip upload/cloning, and `references.json` presets) or Kokoro-FastAPI / `openai-tts` (Windows, Linux, macOS — live voice catalog, Kokoro voice blending, speed & expressive delivery nudges).
- **Scene Painting:** `mflux` (`Z-Image-Turbo`, `FLUX.2-klein-4B`, `Qwen-Image-2.1-Turbo`) on Apple Silicon, or KoboldCpp built-in SD / `sd-webui` / `openai-images` cross-platform.
- **Phone & Tablet Access:** Tailscale + Depart Gate for invite-only HTTPS access with Passkeys / Face ID or passwords.
- **In-App Updates (Offline by Default):** Open **Story Tools -> AI -> Update Depart** to check GitHub for updates and read full patch notes before accepting. Automatic daily checks are off by default (`update.autoCheck: false`).

---

## Configuration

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
| Context size / threads | `DEPART_CONTEXT_SIZE`, `DEPART_KCPP_THREADS` | `32768` / half CPU cores (2–8) |
| Remote API enable / provider / protocol | `DEPART_API_ENABLED`, `DEPART_API_PROVIDER`, `DEPART_API_PROTOCOL` | `false` / `openrouter` / `openai-chat` (`openai-chat` or `anthropic`) |
| Remote API endpoint & key | `DEPART_API_BASE_URL`, `DEPART_API_KEY` | Provider default / empty (host-only `0600`, never sent to browser) |
| Remote API story & helper models | `DEPART_API_MODEL`, `DEPART_API_HELPER_MODEL` | Empty (pick in Guided Setup or Story Tools -> AI) |
| Remote API routing & context cap | `DEPART_API_STORY_ROUTE`, `DEPART_API_HELPER_ROUTE`, `DEPART_API_MAX_CONTEXT` | `local` (or `api` when backend is `none`) / `32768` |
| Remote API Try privacy & LAN allowlist | `DEPART_API_REMOTE_TRIES`, `DEPART_API_PRIVATE_HOSTS` | `auto` (`auto`/`allow`/`block`) / `[]` (config/env-only `host:port` list) |
| Model profiles JSON | `DEPART_MODEL_PROFILES` | `server/relay/model-profiles.json` |
| Voice presets folder | `DEPART_VOICE_PRESETS_DIR` | `<dataRoot>/voice-presets` |
| Apple FoundationModels voice helpers | `DEPART_TTS_APPLE_MODELS` | `false` (off by default; cross-platform LLM casting used instead) |
| Gate password min length | `DEPART_GATE_PASSWORD_MIN_LENGTH` | `12` (`4`–`128`, configurable by host admin) |
| Daily update check | `DEPART_UPDATE_AUTO_CHECK` | `false` (offline by default; opt-in via Story Tools -> AI) |

See [examples/world-rules-example.json](examples/world-rules-example.json) for an example World Rules & Voice Archetypes pack.

## Encrypted Local Backups (Cross-Platform)

Pure-Node AES-256-GCM + scrypt encrypted backups that work identically on macOS, Windows, and Linux with zero external dependencies:

```bash
node bin/depart.mjs backup --dest ./backups
node bin/depart.mjs verify ./backups/depart-backup-YYYYMMDD-HHMMSS.departbak
node bin/depart.mjs restore ./backups/depart-backup-YYYYMMDD-HHMMSS.departbak --dest ./restored-data
```

## Testing

```bash
npm run lint           # Zero-network AST static linter across bin/, server/, shared/, web/js/, tests/
npm run test:fast      # All Node unit/integration suites + 160-passage stress test
npm test               # Full suite (includes WebKit E2E on macOS)
npm run test:devices   # Full suite + 21-device WebKit & Chrome/Blink responsive matrix
npm run build:release  # Build & verify a clean, zero-leak playable release bundle in dist/
```

## Security & Licensing

- **Security:** See [SECURITY.md](SECURITY.md) for Depart's local-first threat model and private reporting instructions (`security@cantosai.com`).
- **License:** Depart's source code is licensed under the [MIT License](LICENSE). Bundled tokenizer artifacts and third-party dependency notices are documented in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

## About Cantos AI

Depart is maintained by [Cantos AI](https://cantosai.com).
