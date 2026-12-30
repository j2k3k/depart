# Installing & Playing Depart

Depart runs 100% locally on **macOS, Windows, and Linux** by default, with zero cloud calls — and optionally supports external **Remote LLM APIs** (OpenRouter, Anthropic Claude, OpenAI, Google Gemini, DeepSeek, Groq, or an allowlisted LAN/Tailscale server) in **API-Only** or **Hybrid** mode. Most people are playing within about five minutes.

> **To play in your browser on this computer, pick either:** a local AI engine + story model, **or** an optional Remote LLM API (no local LLM required). You don't need Tailscale, passkeys, Depart Gate, Read Aloud, or Scene Painting. Those are [optional add-ons](#4-optional-add-ons) you can skip now and turn on anytime later.
>
> Once Depart is running, open **`http://127.0.0.1:8000/help`** for the built-in **Setup & Help** page: a graphical 5-step walkthrough (Story AI, Read Aloud, Scene Painting, Phone & Tablet, Ready — with **Skip for now** on optional steps), a searchable **Common Questions & Answers** FAQ, and all reference guides in one place.

---

## 1. Install (one script per OS)

Download and execute **one script** for your OS. You do **not** need `git`, Node.js, or KoboldCpp installed ahead of time — the installer pulls down everything you need automatically.

| OS | Download & run |
|---|---|
| **macOS** | [`install.sh`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh) — `curl -fsSLO https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh && sh install.sh` |
| **Windows** | [`install.ps1`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.ps1) (or [`Install_Depart.bat`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/Install_Depart.bat)) — `Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.ps1 -OutFile install.ps1; powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1` |
| **Linux** | [`install.sh`](https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh) — `curl -fsSLO https://raw.githubusercontent.com/j2k3k/depart/main/scripts/install.sh && sh install.sh` |

The installer:

1. **Downloads Depart** — asks where you want to install it (default `~/Documents/Depart`, or `%USERPROFILE%\Documents\Depart` on Windows; pass `--dir` / `-Dir` to set it up front). If you already cloned or extracted Depart and run `./scripts/install.sh` (or `scripts\Install_Depart.bat`) inside that folder, it uses it in place. Re-running updates Depart without touching your stories, models, or config.
2. **Ensures Node.js 20+** — uses your existing Node 20+, or downloads an official SHA-256-verified portable **Node.js 22 LTS** runtime into `.runtime/node` with zero admin/`sudo` required.
3. **Installs dependencies and asks how you want to finish setup**:
   - **[1] Guided browser installation (default):** writes a starter `config.local.json`, creates your Desktop shortcut, starts Depart locally, and opens **`http://127.0.0.1:8000/help#setup`** in your browser where you can connect an engine, optionally download KoboldCpp / a starter story model, and configure or skip Read Aloud, Scene Painting, and Phone & Tablet access visually.
   - **[2] Quick terminal installation (`node bin/depart.mjs setup`):** scans `127.0.0.1` for running KoboldCpp, Ollama, LM Studio, or `llama-server`, lets you point to your existing `.gguf` folder, optionally downloads KoboldCpp and/or a starter model right in the terminal (always skippable), saves `config.local.json` (`0600`), and launches **`http://127.0.0.1:8000`**.
4. **Creates launchers and opens Depart** — places a top-level uninstaller right in your Depart folder (`Uninstall_Depart.bat` on Windows, `Uninstall_Depart.command` on macOS, `Uninstall_Depart.sh` on Linux), creates a **Depart** icon on your Desktop (`Depart.lnk` on Windows, `Depart.app` on macOS, `Depart.desktop` on Linux; pass `--no-shortcut` / `-NoShortcut` to skip), and opens either **`http://127.0.0.1:8000/help#setup`** (browser mode) or **`http://127.0.0.1:8000`** (terminal mode).

Useful flags:

- `--dir PATH` / `-Dir PATH` sets the install folder when running standalone.
- `--browser` / `-Browser` skips the prompt and opens the guided browser installer (`http://127.0.0.1:8000/help#setup`).
- `--terminal` / `-Terminal` skips the prompt and runs quick terminal setup.
- `--no-start` / `-NoStart` installs and configures without launching Depart (terminal mode).
- `--no-download` / `-NoDownload` skips downloading KoboldCpp or a starter model.
- `--no-shortcut` / `-NoShortcut` skips creating the Desktop icon.
- `--yes` / `-Yes` accepts defaults non-interactively (skips large AI downloads and auto-start unless `--start` is also passed; ideal for CI/scripts).
- `--reconfigure` / `-Reconfigure` asks the setup questions again.
- Run `node bin/depart.mjs setup` anytime to change your answers or pull a model later.

*Manual alternative (inside a cloned repo):* `npm ci && node bin/depart.mjs setup && node bin/depart.mjs start --open`.

### Uninstalling Depart

Every install places an uninstaller directly inside your Depart folder. It stops Depart safely, removes shortcuts pointing to that install, cleans KoboldCpp runtime/temp files, and asks whether to keep your downloaded models (`models/`) and stories (`data*` / `backups/`) — both default to **Keep** so reinstalling into the same folder doesn't require re-downloading models (full uninstall logic and flags are also documented at **`http://127.0.0.1:8000/help#uninstall`**):

- **Windows:** Double-click `Uninstall_Depart.bat` in your Depart folder, or run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall.ps1` (pass `-All` to remove everything, or `-KeepModels -KeepData -Yes` for an app-only removal)
- **macOS:** Double-click `Uninstall_Depart.command` in your Depart folder, or run `./scripts/uninstall.sh` (pass `--all` to remove everything, or `--keep-models --keep-data --yes` for an app-only removal)
- **Linux:** Run `./Uninstall_Depart.sh` (or `./scripts/uninstall.sh`) inside your Depart folder

---

## 2. Choose a Story Model

Pick a model by how much memory your computer has: unified memory on Apple Silicon, or RAM plus GPU VRAM elsewhere. **Local AI Setup** in the browser and `depart setup` show the same picks, matched to the hardware they detect. Depart automatically detects native prompt formats from GGUF metadata for **Gemma 4** (including official Gemma 4 models and fine-tunes), **Qwen 3 / 3.6 / 4**, **Llama 3 / 4**, **Mistral**, and **ChatML** models.

| Memory | Model | Size (GGUF) | Notes |
|---|---|---|---|
| **32 GB+** | **Glistening-Gem-31B-v2.2** | `Q4_K_M` ≈ 18 GB | Gemma 4 31B fine-tune, the live-verified **primary pick** |
| **32 GB+** | **Qwen3.6-27B** | `Q4_K_M` ≈ 16 GB / `Q6_K_XL` ≈ 24 GB | Live-verified; balanced prose and sharp dialogue |
| **48 GB+** | **Qwen4-35B-A3B** | `UD-Q4_K_M` ≈ 35 GB | Live-verified MoE; fast generation with a native Depart profile |
| 16–31 GB *(lighter)* | **Qwen3-14B** | `Q4_K_M` ≈ 9 GB | For 16–31 GB machines · Ollama `qwen3:14b` |
| 8–16 GB *(lighter)* | **Qwen3-8B** | `Q4_K_M` ≈ 5 GB | For 8–16 GB machines · Ollama `qwen3:8b` |
| 8–16 GB *(lighter)* | **Llama-3.1-8B** | ≈ 5 GB | Widely available · Ollama `llama3.1:8b` |

The lighter options make Depart usable on modest laptops. They are not part of the 32 GB live-verified tier.

---

## 3. Connect Your Story AI (Local, Remote API, or Hybrid)

### Option A: KoboldCpp (recommended & live-verified)

This option includes in-app model hot-switching, KV-slot borrowing, crash-proof Try Guard, and optional built-in scene painting.

1. Download KoboldCpp for your OS from the official KoboldCpp releases:
   - **macOS (Apple Silicon):** `koboldcpp-mac-arm64` (`chmod +x koboldcpp-mac-arm64`)
   - **Windows:** `koboldcpp.exe` (or `koboldcpp_cu12.exe` for NVIDIA)
   - **Linux:** `koboldcpp-linux-x64` (`chmod +x koboldcpp-linux-x64`)
2. Put the binary and your `.gguf` model in `./models/`. You can also pick another folder in **Local AI Setup**.
3. Start Depart. It starts KoboldCpp for you if it isn't already running:
   ```bash
   node bin/depart.mjs start --open
   ```

### Option B: Ollama, LM Studio, or `llama-server` (beta)

Start your server as usual, then open Depart and click **Connect an AI** (or **Local AI Setup** in the footer). You can also find it later at **Story Tools -> AI -> Setup**. Depart detects the server on loopback, so click **Test connection**, then **Save & Connect**. You don't need to restart or edit any JSON.

If you prefer to configure it by hand, here are `config.local.json` examples:

**Ollama** (default port `11434`, e.g. `ollama pull qwen3:8b`):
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

**LM Studio** (default port `1234`, enable Local Server) or **`llama-server`** (default port `8080`):
```json
{
  "kcpp": {
    "backend": "openai-compat",
    "host": "127.0.0.1",
    "port": 1234,
    "model": ""
  }
}
```

*(Leaving `"model": ""` auto-detects the active model from `/v1/models`. In `openai-compat` mode, Try KV-cache scrubbing is best-effort via `/slots` erase where `llama-server` supports it. KoboldCpp admin mode provides the full crash-proof Try Guard.)*

### Option C: Remote LLM API or Hybrid Mode (optional)

Don't have enough RAM/VRAM for a large local model, or want to mix a frontier API with a local model? Open **`http://127.0.0.1:8000/help?step=story&mode=api#setup`** and pick one of two optional modes:

- **Remote API Only (`kcpp.backend: "none"`):** Plays with zero local LLM installed while keeping local Read Aloud (TTS) and Scene Painting working.
- **Hybrid Mode:** Keeps your local AI engine alongside a Remote API. Toggle **Story turns** and **Helpers** (memory, Story Cards, speaker casting) independently mid-story in **Story Tools -> AI**, or pair a frontier story model with a cheaper **Helper Model**.

Supported protocols (zero external npm packages):

- **OpenAI Chat Completions (`/chat/completions`):** Built-in presets for **OpenRouter**, **OpenAI**, **Google Gemini**, **DeepSeek**, **Groq**, **xAI**, **Mistral**, **Together AI**, **Fireworks AI**, and **Custom HTTPS**.
- **Anthropic Messages (`/messages`):** Native **Anthropic (Claude)** support with automatic 2-breakpoint `ephemeral` prompt caching.

**Cost & privacy safeguards built in:**
- Speculative pre-read, idle prediction, and tokenizer name-breakers automatically turn off on remote routes to avoid wasted token bills, and remote context defaults to a `32k` cap (`api.maxContext`).
- Your API key stays strictly on the host (`0600` `config.local.json` or `DEPART_API_KEY`), is never sent to the browser, and is automatically cleared if you switch hosts or protocols.
- In **Hybrid** mode, Private **Tries** stay strictly local by default (`remoteTries: "auto"`, stamped `localOnly` when created). In **API-Only** mode, Tries display an external-API warning banner or can be blocked completely (`remoteTries: "block"`).

**Connecting a second PC on your LAN or Tailscale (`api.privateHosts`):**
Public API endpoints require `https://` and an API key. To allow a keyless `http://` server on your private LAN or Tailscale (such as Ollama, vLLM, or `llama-server` on another computer), add its exact `host:port` to `api.privateHosts` in `config.local.json` (or `DEPART_API_PRIVATE_HOSTS`) — this allowlist is **config/env-only** and cannot be edited over HTTP for SSRF protection:

```json
{
  "kcpp": { "backend": "none" },
  "api": {
    "enabled": true,
    "provider": "custom",
    "protocol": "openai-chat",
    "baseUrl": "http://192.168.1.50:11434/v1",
    "model": "qwen3:32b",
    "maxContext": 32768,
    "storyRoute": "api",
    "helperRoute": "api",
    "remoteTries": "auto",
    "privateHosts": ["192.168.1.50:11434"]
  }
}
```

### Everyday commands

```bash
node bin/depart.mjs start --open              # start and open the browser
node bin/depart.mjs start --detach            # run in the background
node bin/depart.mjs status                    # PID, backend, and open Tries
node bin/depart.mjs start --restart --detach  # safe restart (refuses during an active Try or turn)
node bin/depart.mjs stop                      # safe stop
node bin/depart.mjs doctor                    # check setup and optional add-ons
```

> **Double-click shortcuts:** Windows `scripts\Start_Depart.bat` (and `scripts\Backup_Depart.bat`) · macOS `scripts/Start_Depart.command` (and `scripts/Backup_Depart.command`) · Linux `scripts/Start_Depart.sh` (and `scripts/Backup_Depart.sh`).

---

## 4. Optional Add-Ons

Depart works fully without any of these. You don't need to edit JSON by hand: open **`http://127.0.0.1:8000/help#setup`** (or click **Set up Read Aloud** / **Set up Scene Painting** if prompted in-app) to auto-detect, test, and save optional speech or image backends live with zero restart, or click **Skip for now** on anything you don't want. Run `node bin/depart.mjs doctor` anytime to check what's active; unconfigured add-ons show as *optional*, not broken.

### Read Aloud (TTS) & Voice Studio

- **Apple Silicon: Qwen3-TTS (mlx-audio).** This option includes the full Voice Studio and cloned reference voices. Depart looks in `./tts/`, or in `./.depart-tts.noindex/` on macOS if that folder exists. The folder needs:
  - `venv/`, a Python venv with `mlx-audio` installed
  - `model/`, an MLX build of Qwen3-TTS VoiceDesign containing `model.safetensors`
  - `base/`, Qwen3-TTS Base containing `model.safetensors`

  The backend is `"tts": { "backend": "auto" }` (the default) or `"mlx"`.
- **Windows / Linux / macOS: Kokoro-FastAPI / Local OpenAI TTS.** Start Kokoro-FastAPI on `127.0.0.1:8880` (for example with Docker GPU `docker run --gpus all -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-gpu:latest`, Docker CPU `ghcr.io/remsky/kokoro-fastapi-cpu:latest`, or PowerShell `git clone https://github.com/remsky/Kokoro-FastAPI.git; cd Kokoro-FastAPI; .\start-gpu.ps1`), then connect it in **`http://127.0.0.1:8000/help?step=voices#setup`** — or configure `config.local.json` directly:
  ```json
  "tts": {
    "backend": "openai-tts",
    "endpoint": "http://127.0.0.1:8880",
    "model": "kokoro",
    "defaultVoice": "af_heart",
    "voiceMap": { "female": "af_heart", "male": "am_adam", "britishFemale": "bf_emma", "britishMale": "bm_george" }
  }
  ```
  `voiceMap` maps a character name, preset ID, or archetype ID (or a word in the voice description) to a server voice. If nothing matches, it falls back to the `female`, `male`, `britishFemale`, `britishMale`, and `deepMale` keys. The same setup also works with OpenedAI-Speech, Speaches, AllTalk, or a local Qwen3-TTS HTTP server.

  **Speaker casting (cross-platform by default):** When dialogue doesn't name its speaker explicitly, Depart casts speakers using your active Story/Helper AI so behavior is identical on macOS, Windows, and Linux without external platform guardrails. Optional macOS 26+ Apple FoundationModels voice helpers are **off by default** (`"tts": { "appleModels": false }`, or `DEPART_TTS_APPLE_MODELS=1` / Guided Setup -> Read Aloud -> Advanced to opt in).

Then open **Story Tools -> AI -> Read aloud** and choose what to hear.

**Custom character voices:** see **`/help#voices`** in the app for the complete guide. It covers both methods:

- **Voice Studio, in-app with no audio editing:** configure Narrator genre presets (6 presets including Classic Literary) and your user-wide **Player Voice** under **Story Tools -> AI -> Read aloud**, or open any character card under **Story Tools -> Cards -> Speaking voice** to create/tweak voices with A/B/C auditions, voice blending, 5 **Delivery takes**, a private cross-story **My Voices** library, and browser-side clip upload/recording (no `ffmpeg` required). Archetypes for whole groups live in **Story Tools -> Plot -> Character & Story Setup -> Edit rules & voices**.
- **Cloned reference voices:**
  1. Record a clean, dry 5–15 s clip.
  2. Convert it to a canonical 24 kHz mono 16-bit WAV. The last two flags strip the metadata chunk, which Depart would otherwise reject:
     ```bash
     ffmpeg -i pip-raw.m4a -ac 1 -ar 24000 -c:a pcm_s16le -map_metadata -1 -fflags +bitexact pip.wav
     ```
  3. Compute a lowercase SHA-256 checksum. On macOS and Linux use `shasum -a 256 pip.wav`. In Windows PowerShell use `(Get-FileHash pip.wav -Algorithm SHA256).Hash.ToLower()`.
  4. Add the clip to `<dataRoot>/voice-presets/references.json` with a `solo` take and its verbatim `spokenTranscript`. You can also add `audition`, a tuned `performance` (`seed`, `temperature`, `top_p`, `short`, `breath`), and dramatic `styles`. The valid style keys are `yell`, `scream`, `beg`, `cry`, `sob`, `gasp`, `pain`, `whine`, `flirty`, `playful`, `whisper`, and `scowl`.

  Narrator and accent reference clips go in `<dataRoot>/voice-storybook/manifest.json` and `<dataRoot>/voice-accents/manifest.json`.

  `<dataRoot>` defaults to `./data` on Windows and Linux, and `./data.noindex` on macOS. Only clone voices you have permission to use.

### Scene Painting

- **Apple Silicon: mflux** (`"painter": { "provider": "auto" }` or `"mflux"`). Install it with `uv tool install mflux`, then put model folders in `models/image_models/standard/<name>/`. The standard picks are:
  - **Z-Image-Turbo**, the fast 9-step default
  - **FLUX.2-klein-4B**, fast at 4 steps, with up to 4 reference images for consistent portraits and inline scene **Tweak** edits
  - **Qwen-Image-2.1-Turbo**, 8 steps, with up to 6 reference images for scenes, portraits, and inline scene **Tweak** edits
  - **Warm painter across consecutive paints:** when sharing memory with KoboldCpp, Depart keeps the local `mflux` image model loaded across back-to-back `+`, **Tweak**, **Repaint**, and portrait batch runs, automatically unloading it and restoring the Story AI when you take a turn, read aloud, switch models, or discard a Try.
- **Windows / Linux / Intel macOS: KoboldCpp Built-In SD / sd-webui / openai-images.**
  - `"painter": { "provider": "sd-webui", "endpoint": "http://127.0.0.1:5011" }` for `koboldcpp --sdmodel ...`
  - `"http://127.0.0.1:7860"` for Forge, Automatic1111, or SD.Next
  - `"painter": { "provider": "openai-images", "endpoint": "http://127.0.0.1:8080" }` for a local OpenAI Images API

### World Packs & Native Imports

Build, import, or export `.worldpack.json` packs in **Story Tools -> Plot -> Character & Story Setup -> Edit rules & voices**. A pack bundles:

- Voice Archetypes and narrator voices
- Painter detail triggers
- Starter Scenarios and Starter Story Cards

You can also import existing content under **Stories -> Import**:
- **Depart / SillyTavern (built-in):** `.jsonl` story transcripts, World Info `.json` lorebooks, and V2/V3 `.png` character cards.
- **Optional External Importers Add-on (~30 KB, downloaded on demand from GitHub Releases):** Click **Download Importers Add-on** (host admin only, offline by default, SHA-256 verified, no restart required, removable anytime) to enable preview-first imports for:
  - **AI Dungeon (`.json`, `.zip`, `.md`, `.txt`):** Story Cards, Legacy World Info, Adventures, Scenarios (`${placeholders}` & Multiple Choice branches), Export Text, and Export Backup `.zip` archives.
  - **NovelAI (`.story`, `.scenario`, `.lorebook`, `naidata` `.png`):** Editor V1 & V2 stories, scenarios with placeholders, Memory & Author's Note, and Lorebooks (including disabled category cascading, `/regex/` triggers, and `A & B` keys).
  - **KoboldAI & KoboldAI Lite (`.json`, `.kaistory`, `world_info`):** Story, Adventure, Chat (including multi-speaker `||$||` chats), and Instruct saves, United v2 `.kaistory` archives, Lite scenarios, legacy sharefiles, and standalone World Info. *(For KoboldAI Lite, export the individual story `.json` via Save / Export Story rather than a compressed full browser backup.)*
All external imports preview before saving and never overwrite existing stories or books.

### Phone & Tablet Access (Tailscale + Depart Gate)

Only set this up if you want to play from another device. Local admin on `http://127.0.0.1:8000` always stays passwordless, because local browser sessions act as the host `admin`. For remote access over Tailscale HTTPS, **Depart Gate** supports:

- Passkeys and Face ID
- Accessible username + password sign-in (`scrypt`)
- Invite-only accounts, each with its own workspace

To set it up:

1. Install and sign in to [Tailscale](https://tailscale.com) on your host and your phone or tablet.
2. Add `"gate": { "enabled": true, "port": 8001, "hosts": [], "tailscaleServe": true, "passwordMinLength": 12 }` to `config.local.json`.
   - Leaving `"hosts": []` makes Depart discover your live Tailscale hostname on every start.
   - `passwordMinLength` accepts `4` to `128` (default `12`). You can also set it with `DEPART_GATE_PASSWORD_MIN_LENGTH`.
3. Restart Depart (`node bin/depart.mjs start --restart --detach`). Gate listens on `127.0.0.1:8001`, and Tailscale Serve exposes it over HTTPS on your private tailnet.
4. Generate a single-use pairing code on your host. No server restart is needed:
   ```bash
   node bin/depart.mjs gate pair
   ```
5. Open the printed link on your phone, tablet, or browser. Choose **Turn on Face ID / Passkey** or **Set a password instead**.
   - **Renamed your Tailscale hostname or got a new phone?** Passkeys are tied to the hostname and device. Run `node bin/depart.mjs gate pair` again to re-enroll, or sign in with your username and password if you set one.

#### Inviting Friends or Family

Each account gets its own isolated data on disk (`data/<handle>/`):

- Stories and Story Cards
- Characters and portraits
- Settings and Tries
- Its own SSE sync stream

All accounts share the host's GPU fairly through a FIFO turn queue. `member` accounts can play, paint, and listen freely. Only `admin` accounts can run **Setup Local AI** or switch the host's story model.

```bash
node bin/depart.mjs gate user add alice                 # 24-hour single-use invite link (no restart)
node bin/depart.mjs gate user add bob --password        # create with a password (masked prompt)
node bin/depart.mjs gate user add ops --role admin --password-file ./pw.txt
node bin/depart.mjs gate user list
node bin/depart.mjs gate user password alice            # set/change password & revoke sessions
node bin/depart.mjs gate user password alice --clear    # switch back to passkey-only
node bin/depart.mjs gate user rename alice alicia       # data folder handle stays immutable
node bin/depart.mjs gate user reset alice               # revoke sessions & issue a fresh sign-in link
node bin/depart.mjs gate user remove alice --force      # revoke access (add --delete-data to delete stories)
node bin/depart.mjs gate revoke alice --sessions        # revoke pending link + active sessions
node bin/depart.mjs gate status                         # accounts, passkeys, and active links
```

> **Tailscale Node Sharing & proxy safety:** To share Depart with someone on a separate Tailscale account, share your host machine via Tailscale Node Sharing and pass `--tailscale their@email`, or let their first sign-in pin automatically. Never put an untrusted reverse proxy in front of a `*.ts.net` Gate hostname. Gate trusts `Tailscale-User-Login` headers only when `gate.tailscaleServe` is enabled or the matched host ends in `.ts.net`.

### In-App Updates & Optional Add-Ons (Offline by Default)

Depart makes **zero outbound network requests** on its own. To check for newer versions and read full patch notes before accepting an update, open **Story Tools -> AI -> Update Depart** (host admin only). If you'd like Depart to check GitHub automatically on boot / once a day, you can opt in with the **Check GitHub for updates automatically (daily)** toggle in the same panel (off by default; `update.autoCheck: false`). Optional add-ons (such as **Stories -> Import -> Download Importers Add-on**) use the same admin-only, SHA-256-verified GitHub Releases path and live in `addons/` so core updates preserve them while never touching your stories, models, or `config.local.json`. Updates refuse to run while an active Try or generation is in progress.

### Encrypted Local Backups

These need zero external tools (pure-Node AES-256-GCM + scrypt):

```bash
node bin/depart.mjs backup --dest ./backups
node bin/depart.mjs verify ./backups/depart-backup-YYYYMMDD-HHMMSS.departbak
node bin/depart.mjs restore ./backups/depart-backup-YYYYMMDD-HHMMSS.departbak --dest ./restored-data
```

---

## 5. Troubleshooting

- **Check everything with one command:** `node bin/depart.mjs doctor` (or `npm run doctor`), or search **`http://127.0.0.1:8000/help#faq`** for quick answers.
- **"Read Aloud isn't set up on this computer yet" (when clicking Read last passage):** Read Aloud is optional so the base install stays small. Click **Set up Read Aloud** in the prompt (or open **`http://127.0.0.1:8000/help?step=voices#setup`**) to connect Kokoro-FastAPI on Windows/Linux or Qwen3-TTS on Apple Silicon, or skip it to stay text-only.
- **"No local models detected":** make sure KoboldCpp, Ollama, LM Studio, or `llama-server` is running on the port set in `config.local.json`. Then click **Refresh** in **Story Tools -> AI**, or rerun **Local AI Setup** / `/help#setup`.
- **Port already in use:** change `"port"` in `config.local.json`, or run `node bin/depart.mjs start --port 8010`.
- **Low RAM / VRAM:** lower `"kcpp.contextSize"` (e.g. `16384` or `8192`) and `"kcpp.gpuLayers"`, or pick a lighter model from [section 2](#2-choose-a-story-model).
- **Windows: "running scripts is disabled on this system":** use `scripts\Install_Depart.bat`, or pass `-ExecutionPolicy Bypass` as shown above. If `node` isn't recognized right after installing it, open a new terminal.
- **macOS blocks the KoboldCpp binary:** run `xattr -d com.apple.quarantine models/koboldcpp-mac-arm64` on the file you downloaded.
- **Linux server with no desktop browser:** start without `--open` and visit `http://127.0.0.1:8000` from a browser on the same machine.
- **A cloned voice preset doesn't appear:** check each of these:
  - The WAV is canonical (24 kHz mono 16-bit, with no metadata chunk).
  - The checksum is lowercase and matches the current file.
  - The `id` and file names use only letters, digits, and hyphens.
  - `spokenTranscript` is at most 300 characters.
  - Every take with a `seed` also has `temperature` and `top_p`.

  See `/help#troubleshooting` for more.
