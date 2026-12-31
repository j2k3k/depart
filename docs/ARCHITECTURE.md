# Depart Architecture Reference

This document is the contributor-facing architecture guide for **Depart** (by Cantos AI). It covers the 8-layer system topology, cross-layer request and data flows, core decision trees, and non-negotiable security, privacy, and UX invariants.

Depart is a local-first, privacy-hardened, multi-account interactive fiction studio with:

- Zero-build ES module PWA frontend (`web/`) and pure isomorphic logic (`shared/`).
- Optional isolated reverse-proxy authentication (`server/gate/`) for private Tailscale HTTPS multi-device access.
- Dual local/remote LLM routing (`server/relay/llm-router.mjs`) with KoboldCpp-native model switching, KV-slot borrowing, and Try Guard.
- Optional local voice synthesis and speaker attribution (`server/relay/voice/`) with a 3-layer anti-malware WAV upload pipeline.
- Optional local scene and portrait painting (`server/relay/painter.mjs`, `painter.py`, `painter-http.mjs`) with a keep-warm daemon and foreground-turn yield.
- Zero-disk-trace in-RAM branching ("Tries") enforced fail-closed across HTTP, catalog, prompt, voice, and painter boundaries.

---

## Table of Contents

1. [System Topology](#1-system-topology)
2. [Layer 1: Boot, CLI & Config](#2-layer-1-boot-cli--config)
3. [Layer 2: Gate, Auth & Outbound SSRF/Integrity Boundary](#3-layer-2-gate-auth--outbound-ssrfintegrity-boundary)
4. [Layer 3: Storage, Tries, Story Catalog & Backups](#4-layer-3-storage-tries-story-catalog--backups)
5. [Layer 4: Story Prompting, LLM Routing & Turn Relay](#5-layer-4-story-prompting-llm-routing--turn-relay)
6. [Layer 5: Voice / TTS & Anti-Malware WAV Pipeline](#6-layer-5-voice--tts--anti-malware-wav-pipeline)
7. [Layer 6: Painter, Picture Cards & Portrait Studio](#7-layer-6-painter-picture-cards--portrait-studio)
8. [Layer 7: Setup Wizard, Downloads, Updater & Modular Add-ons](#8-layer-7-setup-wizard-downloads-updater--modular-add-ons)
9. [Layer 8: Frontend PWA Shell, State Store, Viewport & 5-Theme System](#9-layer-8-frontend-pwa-shell-state-store-viewport--5-theme-system)
10. [Protected Invariants & Contributor Guardrails](#10-protected-invariants--contributor-guardrails)

---

## 1. System Topology

```text
+-----------------------------------------------------------------------------+
| Browser / Installed PWA (Desktop, iOS/iPadOS Standalone, Android)           |
|   web/index.html + web/js/* (zero-build ESM) + /help, /guide, /about        |
+-----------------------------+-----------------------------------------------+
                              |
              Direct loopback | or Tailscale HTTPS -> Gate (127.0.0.1:8001)
              (127.0.0.1:8000)|   HMAC-SHA256 signed X-Depart-Gate-Auth
                              v
+-----------------------------------------------------------------------------+
| Depart Express Server (server/app.mjs, 127.0.0.1:8000)                      |
|  1. 5-Stage Security Middleware (server/middleware/security.mjs)            |
|  2. Host Control Plane (/api/ping, /api/shutdown, /api/_admin/gate/*)       |
|  3. Partitioned SSE Sync Bus (/api/events)                                  |
|  4. Hot-Swappable Relay (/api/relay/*)   [turns, memory, paint, voices, llm]|
|  5. Setup & Updater (/api/setup/*, /api/update/*) [admin + Gate fresh=1]    |
|  6. Policy-Guarded Storage (/api/*)      [fail-closed on X-Depart-Try: 1]   |
|  7. Sandboxed Per-User Media (/user/images/*, /characters/:file)            |
+-------+---------------------+----------------------+------------------------+
        |                     |                      |
        v                     v                      v
+---------------+   +-------------------+   +---------------------------------+
| Local Storage |   | Local AI Backends |   | Opt-In Outbound HTTPS Boundary  |
| <dataRoot>/   |   |  - KoboldCpp /    |   |  - server/security/boundary.mjs |
|  <handle>/    |   |    openai-compat  |   |    (GitHub Releases, HF models) |
|  _depart-gate/|   |  - MLX worker.py /|   |  - server/security/remote-url   |
| StoryCatalog  |   |    openai-tts     |   |    (Pinned DNS/IP Remote LLM    |
| (RAM only)    |   |  - mflux painter. |   |     API & config-only LAN host  |
| MemoryStore   |   |    py / sd-webui  |   |     allowlist)                  |
| (RAM Tries)   |   |    / openai-images|   |                                 |
+---------------+   +-------------------+   +---------------------------------+
```

### Directory Responsibilities

| Directory | Responsibility |
|---|---|
| `bin/` + `server/cli/` + `scripts/` | `depart` CLI dispatcher, daemon supervision, interactive/non-TTY setup, verified AI downloader, Gate admin CLI, encrypted `DPBK03` backup CLI, OS installers/uninstallers, and clean-clone release packager (`scripts/build_release.mjs`, `scripts/hygiene-rules.mjs`). |
| `server/` (`middleware/`, `security/`, `routes/`) | Express composition root (`app.mjs`), immutable config (`config.mjs`), OS helpers (`platform.mjs`), shared primitives (`util.mjs`), atomic multi-file transactions (`commit-files.mjs`), story write/path primitives (`storage-core.mjs`, `story-files.mjs`), in-RAM `StoryCatalog` (`story-catalog.mjs`), updater (`updater.mjs`), external add-on loader (`addons.mjs`), and encrypted backups (`backup.mjs`). |
| `server/gate/` | Isolated reverse-proxy authentication boundary: WebAuthn passkeys, async `scrypt` passwords, Crockford-base32 pairing/invites, `__Host-depart_gate` sessions, active stream teardown, HMAC-SHA256 upstream signing, and Gate lock/setup UI + Service Worker. |
| `server/relay/` | Hot-swappable AI coordinator: unified GPU priority/fairness scheduler (`engine.mjs`), Front Door lanes (`front-door.mjs`), Try KV-erase guard/watchdog (`try-guard.mjs`, `try-watchdog.mjs`), KV-slot borrowing (`memory-cache.mjs`), dual local/remote LLM router (`llm-router.mjs`, `remote-api.mjs`), SSE turn relay (`turns.mjs`), RAM-only Tries (`memory.mjs`, `keep.mjs`, `card-share.mjs`), orphan GC (`cleanup.mjs`), and `mflux`/HTTP painter (`painter.mjs`, `painter.py`, `painter-http.mjs`, `paint-routes.mjs`). |
| `server/relay/voice/` | Quote/narration parser (`script.mjs`), 6-voter lexical + GBNF helper LLM speaker attribution (`cast.mjs`, opt-in `apple.mjs`), voice casting and `StagedPool` Voice Studio (`playback.mjs`, `session.mjs`, `studio.mjs`, `design.mjs`, `archetypes.mjs`, `library.mjs`), 3-layer anti-malware WAV reconstructor (`presets.mjs`), `pcm16-framed-v1` streaming (`worker.mjs`, `worker.py`, `cache.mjs`). |
| `shared/` (`shared/*.mjs`, `shared/lib/*.js`) | Pure isomorphic ES modules (zero DOM or Node I/O dependencies): prompt presets/formatting/assembly, Turn IR & `stablePrefixEnd`, Story Cards scanner, ReDoS-safe regex compiler, World Rules normalizer, shot cast resolver (`pictures.js`), loopback/remote-provider/model tables, account session contract, and 5-theme tokens. |
| `web/` (`*.html`, `*.css`, `web/js/*.js`) | Zero-build ES module PWA: reactive store, Try/Gate-safe API client, iOS standalone viewport/keyboard engine, incremental live-reveal renderer, composer (`Do`/`Say`/`Cue`/`See`), WebAudio engine, Painter & Portrait Studios (including `guided-paint-modal.js`), Library fork tree, Story Tools, World Rules manager, and `/help`, `/guide`, `/about` (sharing `docs-common.js`). |
| `addons-src/importers/` | Standalone zero-core-import MIT add-on package (excluded from core release tarballs; built as `depart-importers-<ver>.tgz` + `.sha256`) supporting AI Dungeon, NovelAI, and KoboldAI imports with pure-JS ZIP and MessagePack readers. |
| `tests/` | Zero-network AST/CSS/hygiene static linter (`tests/lint.mjs`), Node unit/integration suites (`tests/run_all.mjs`), 160-passage story stress harness (`tests/story_test.mjs`), browser E2E (`tests/e2e_app_test.mjs`), and 21-device WebKit + Chrome/Blink matrix (`tests/device_matrix_test.mjs`). |

---

## 2. Layer 1: Boot, CLI & Config

### 2.1 Entrypoints & CLI Supervision

- `bin/depart.mjs` routes 11 subcommands:
  - Onboarding & Diagnostics (`server/cli/{setup-wizard,diagnostics,download-ai}.mjs`): `setup`, `init`, `doctor`, `status`.
  - Lifecycle (`server/cli/runtime.mjs`): `start`, `stop`.
  - Auth & Pairing (`server/cli/gate-cmd.mjs`): `gate`, `pair`.
  - Encrypted Archives (`server/cli/backup-cmd.mjs`): `backup`, `verify`, `restore`.
- `server/index.mjs` is the standalone HTTP runner invoked either directly (`npm start`) or supervised under `depart start`.

### 2.2 `depart start` Lifecycle & Warm-Restart Flow

1. **Live Instance & Fail-Closed Active-Work Check**:
   - Reads `<dataRoot>/.depart.pid.json` and probes `GET /api/ping` and `GET /api/relay/health`.
   - On `depart stop` or `depart start --restart`, refuses with exit code `1` if `triesInMemory > 0`, `turnsActive > 0`, `remoteActive > 0`, `painterBusy`, `modelSwitching`, or `frontDoor.active` / `frontDoor.holding` is non-zero, unless `--force` is explicitly passed.
2. **Managed KoboldCpp Launch** (`server/kcpp-launcher.mjs`):
   - When `kcpp.backend === 'koboldcpp'` and loopback `:5011` is not listening, `spawnManagedKoboldCpp` selects the configured or discovered `.gguf` (`chooseDefaultModel`), ensures `0o600` admin/API password files via fail-closed `readOrCreateSecretFile`, and launches the binary with `--admin --admindir <kcpp-admin> --quiet --skiplauncher`.
   - Polls up to 180s through the shared `waitForManagedKoboldReady` helper (verifying `/koboldcpp\//i` identity, early process exit, and `detectKcppStartupStage` log progress across both CLI startup and `/api/setup/start-engine`).
3. **Tailscale Discovery & Gate Auto-Downgrade**:
   - Queries `tailscale status --json` for `<host>.ts.net`.
   - If `gate.enabled` is true, `gate.hosts` is empty, and Tailscale is offline or absent, sets `DEPART_GATE_ENABLED=0` for the child process so local loopback play still starts cleanly.
   - When `gate.tailscaleServe` is enabled and Tailscale is online, configures `tailscale serve --bg --https=443 http://127.0.0.1:<gatePort>`.
4. **Supervision & Exit-Code-75 Warm Restart**:
   - Foreground `depart start` sets `DEPART_SUPERVISED=1` and respawns `server/index.mjs` automatically whenever the child exits with `RESTART_EXIT_CODE = 75` (used after applying an update). Managed KoboldCpp remains alive across the respawn so loaded GGUF weights stay resident in RAM/VRAM. A crash-loop breaker halts after 3 restarts within 15 seconds.
   - Unsupervised `server/index.mjs` handles `onRestart` by spawning a detached replacement before exiting `0`.
   - `--open` and `--setup` invoke the OS browser only after `isAllowedLoopbackBrowserUrl` verifies `http://127.0.0.1:<port>/...` or `http://localhost:<port>/...`.

### 2.3 Immutable Configuration & OS Defaults

`resolveConfig(options)` in `server/config.mjs` produces a deeply frozen configuration object using strict 4-tier precedence:

```text
programmatic overrides > DEPART_* env vars > config.local.json / config.json > OS-aware defaults
```

- **OS Defaults (`server/platform.mjs`)**:
  - `dataRoot`: `./data.noindex` on macOS (prevents Spotlight from indexing stories) vs `./data` on Linux and Windows.
  - Apple Silicon (`darwin` + `arm64`): `tts.backend = 'mlx'`, `painter.provider = 'mflux'`.
  - Windows, Linux, and Intel macOS: `tts.backend = 'none'` (or loopback `openai-tts`), `painter.provider = 'sd-webui'` / `'openai-images'` / `'none'`.
- **Loopback Clamping & Secret Hygiene**:
  - `shared/lib/loopback.js` (`isLoopbackHost`, `parseLoopbackUrl`, `sameLoopbackTarget`, `isSameLoopbackEndpoint`, `defaultPainterUnloadLlm`) is the single isomorphic authority for canonical loopback validation (`127.0.0.1`, `localhost`, `::1`, `[::1]`, rejecting octal/decimal/expanded IP tricks, userinfo, backslashes, and non-root paths).
  - Secret fields (`kcpp.apiKey`, `api.apiKey`, `tts.apiKey`, `painter.apiKey`) clear automatically on host, port, provider, protocol, or canonical `baseUrl` transitions unless explicitly re-supplied.
  - Unknown top-level or nested config keys produce startup warnings via `collectConfigWarnings`.

### 2.4 Express Composition Order (`server/app.mjs`)

Middleware and routers mount in strict security-first order:

1. Loopback bind verification (`isLoopbackHost(cfg.host)`).
2. Zero-dep `installGzipCompression(app)` compressing responses matching `COMPRESSIBLE_CT_RE` with length `>= 1024` bytes (naturally bypassing `text/event-stream` SSE and binary audio/image streams so frames flush immediately).
3. **5-Stage Security Middleware** (`installSecurityMiddleware` in `server/middleware/security.mjs`).
4. `GET /api/ping` (`{ ok, standalone, bootId, version, platform, defaultPlayerName, multiAccount, user: { handle, username, role, isAdmin }, update? }`).
5. Loopback-only host admin endpoints (`registerAdminRoutes`: `POST /api/_admin/gate/:action`, `POST /api/shutdown` -- blocked by `rejectSignedGate` if proxied through Gate, protected by timing-safe SHA-256 bearer token comparison).
6. Partitioned opaque SSE sync bus `GET /api/events` (`server/routes/events-routes.mjs`: 4 opaque event types `story-saved`, `book-saved`, `settings-saved`, `model-changed`; zero prose, titles, or filenames; per-user handle isolation; 16 global / 6 per-user / 4 admin-reserve cap; 25s keepalive).
7. Hot-swappable `relayRouter` at `/api/relay/*` (`server/relay/index.mjs` -- rebuilt and swapped atomically in place on setup changes without restarting Express or Gate).
8. Admin-only `/api/setup/*` (`server/routes/setup-routes.mjs`) and `/api/update/*` (`server/routes/update-routes.mjs`).
9. `storageRouter` at `/api/*` (`server/storage-routes.mjs`), wrapped by `createPolicyRouter` so every route fails closed (`409` or route-specified status) on `X-Depart-Try: 1` unless explicitly opted in with `{ allowTry: true }`:
   - `server/routes/chats-routes.mjs`: `/api/characters/*`, `/api/chats/*`, `/api/settings/*`, `/api/images/*`.
   - `server/routes/worlds-routes.mjs`: `/api/books/*`, `/api/depart/world-rules/*`.
   - `server/routes/prompt-routes.mjs`: `/api/depart/build-prompt`, `/api/depart/pre-read`, `/api/depart/helper`, `/api/depart/tokenize` (Try-aware via `resolveTryContext`).
   - `server/routes/import-routes.mjs`: `/api/import/*`, `/api/addons/importers/*`.
10. Per-user media static routes `/user/images/*` and `/characters/:file` enforcing `SAFE_USER_IMAGE_EXT`, `isRealPathUnderParent` symlink escape defense, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`.
11. Static `/shared/*`, `/about`, `/help`, `/guide`, and `web/` PWA assets (`Cache-Control: no-cache` on HTML/JS/CSS so updates apply immediately).

---

## 3. Layer 2: Gate, Auth & Outbound SSRF/Integrity Boundary

### 3.1 Gate Process Isolation & Authentication (`server/gate/*`)

- **Process Isolation (`host-bridge.mjs`, `standalone.mjs`)**:
  - With `gate.separateProcess: true` (default), Gate runs on `127.0.0.1:8001` in a forked Node child process.
  - The main server generates a 256-bit random `gateProxySecret` in RAM and transfers it strictly over Node IPC (`process.send`), never via environment variables, CLI flags, or disk. Gate reports live `accountCount` back over IPC.
- **Ingress Normalization & Tailscale TOFU (`gate/index.mjs`, `http-utils.mjs`)**:
  - `parseSafeRequestPath` rejects `#` fragments, encoded slashes/backslashes/nulls (`%2f`, `%5c`, `%00`), dot-segments, and malformed percent-encoding before route matching.
  - Optional Tailscale user pinning trusts `Tailscale-User-Login` only when `Host` ends in `.ts.net` or `gate.tailscaleServe !== false`.
- **Credentials, Sessions & Stream Teardown**:
  - 3-file persistence in `<dataRoot>/_depart-gate/` under `state.lock`: `state.json` (accounts, passkey credentials, password hashes, permanent `retiredHandles`, `authEpoch`), `sessions.json` (5s debounced sliding-TTL writes), and `pair.json`.
  - Passkeys (`webauthn.mjs`): pure-Node CBOR/COSE ES256 and RS256 verifier, hostname-derived `rpId`, User Presence + User Verification (`FLAG_VERIFIED`) checks, minimum 2048-bit RSA / P-256 EC key enforcement, `signCount` clone detection, and bounded challenge store.
  - Passwords (`password.mjs`): NFC-normalized, configurable `passwordMinLength` (`4..128`, default `12`), username-substring guard, async `crypto.scrypt` (`N=32768, r=8, p=1`), max-2 concurrency semaphore (`503` backpressure on flood), and automatic parameter-upgrade rehash.
  - Pairing & Invites (`pairing.mjs`, `throttle.mjs`): single-use Crockford-base32 codes (`XXXX-XXXX`), role scoping (`admin` / `member`), failed-attempt burn threshold, and decaying per-IP/account throttling.
  - Session Cookie (`sessions.mjs`): `__Host-depart_gate` (`HttpOnly; Secure; SameSite=Lax; Path=/`), 30-minute idle TTL (passive `/api/events` SSE traffic does **not** extend idle TTL), 12-hour absolute max age, max 16 sessions/account and 64 global.
  - Active Stream Teardown (`streams.mjs`): every proxied HTTP/SSE response is registered under its session hash; locking, sign-out, idle expiry, or account disable/delete immediately destroys all open streams for that session.
- **Upstream HMAC Signing (`proxy.mjs`, `identity.mjs`)**:
  - Strips `__Host-depart_gate` and all spoofable identity/proxy headers (`IDENTITY_STRIP_HEADERS`, `PROXY_HEADER_NAMES`, `PROXY_HEADER_PREFIXES`) while preserving `X-Depart-Account`.
  - Signs `X-Depart-Gate-Auth: v1.<ts>.<hmac>` (30s clock-skew tolerance) over `v1\n<ts>\n<METHOD>\n<originalUrl>\n<accountId>\n<handle>\n<role>\n<username>` (plus `\nfresh=1` when step-up reauth occurred within the last 5 minutes).
  - Unauthenticated static PWA shell assets (`PUBLIC_PATHS`: `/manifest.json`, `/favicon.ico`, `/apple-touch-icon.png`, `/icons/*`) are signed as `role: 'anon'` so non-loopback traffic maintains a zero-exception HMAC invariant.

### 3.2 Decision Tree: Gate Authentication & Step-Up Reauth (`fresh=1`)

```text
Incoming HTTP request to Depart (127.0.0.1:8000)
  |
  +-> Socket remoteAddress not loopback (127.0.0.1 / ::1 / ::ffff:127.0.0.1)?
  |     YES -> 403 Forbidden
  |
  +-> Host header invalid or not in (loopback U gate.hosts)?
  |     YES -> 403 Forbidden host
  |
  +-> Origin / Sec-Fetch-Site fails same-origin check (or cross-site /api/* GET)?
  |     YES -> 403
  |
  +-> X-Depart-Gate-Auth present?
        |
        +-> YES (Proxied via Gate)
        |     |-> Verify HMAC-SHA256 + 30s timestamp window -> INVALID -> 403
        |     |-> role === 'anon'? -> allow ONLY GET/HEAD on PUBLIC_PATHS, else 403
        |     |-> Mutating request without https: same-origin Origin? -> 403
        |     |-> X-Depart-Account header mismatches handle (or missing on browser mutating /api/*)?
        |     |     YES -> 409 { code: 'account-changed' }
        |     |-> Bind req.user = { profile, directories }, req.gateSigned = true,
        |     |   req.gateFresh = (X-Depart-Gate-Fresh === '1')
        |     |
        |     +-> Hits sensitive host/config/update/routing endpoint?
        |           (/api/setup/{apply,apply-addon,apply-api,probe-api,download,start-engine},
        |            /api/update/apply, /api/relay/routing remoteTries change)
        |           |
        |           +-> req.user.profile.role !== 'admin' -> 403 Admin permission required
        |           +-> !req.gateFresh (no passkey/password verify in last 5m)
        |                 -> 403 { code: 'reauth-required' }
        |                 -> Client triggers /__gate/client.js confirmFresh()
        |                 -> Gate verifies passkey/password, rotates session ID, sets fresh=1
        |                 -> Client retries original request once
        |
        +-> NO (Unsigned request)
              |-> Host is loopback AND hasUntrustedProxyHeaders(req) is false?
              |     NO  -> 403 Forbidden (defeats misconfigured reverse proxies)
              |     YES -> Direct local admin: req.gateSigned = false, req.gateFresh = true,
              |            req.user = default-user (admin)
```

### 3.3 Pre-Body RBAC & Scoped Body Limits (`server/middleware/security.mjs`)

Stage 5 enforces route guards (`rejectSignedGate` or `requireAdmin`) **before** parsing JSON bodies, with tight per-route caps:

| Route Pattern | Pre-Body Guard | JSON Limit | `inflate` |
|---|---|---|---|
| `/api/shutdown`, `/api/_admin/*` | `rejectSignedGate` | `64kb` | `false` |
| `/api/setup*`, `/api/update*` | `requireAdmin` | `64kb` | `false` |
| `/api/relay/routing`, `/api/relay/remote-models` | `requireAdmin` | `64kb` | `false` |
| `/api/addons*` | Route handler (`requireAdmin` on install/remove) | `64kb` | `false` |
| `/api/relay/voices/upload` | Authenticated user | `1600kb` | `false` |
| `/api/relay/voices` | Authenticated user | `256kb` | `false` |
| `/api/settings/save`, `/api/depart/world-rules/packs` | Authenticated user | `1mb` | `true` |
| `/api/images/upload`, `/api/relay/memory*` | Authenticated user | `16mb` | `true` |
| `/api/import/external*` | Authenticated user | `36mb` | `true` |
| Default (`/api/chats/save`, `/api/books/*`, prompts, etc.) | Authenticated user | `50mb` | `true` |

### 3.4 Outbound Network, SSRF & Shared Utility Primitives

Depart makes **zero outbound network requests by default** and injects offline environment variables (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `HF_HUB_DISABLE_TELEMETRY=1`, `DO_NOT_TRACK=1`) into local AI subprocesses. Opt-in external connections use two strict boundary modules plus shared server helpers:

1. **Trusted HTTPS Downloads (`server/security/boundary.mjs`: `fetchTrustedHttps`)**:
   - Allows only `https:` on default port `443` against caller-supplied exact hosts or domain-suffix allowlists (GitHub Releases hosts for updater/add-ons/KoboldCpp; `huggingface.co` / `*.hf.co` for GGUF downloads).
   - Manual redirect loop (`redirect: 'manual'`, max 6 hops), re-validating every `Location` target against the allowlist and stripping `Authorization` and `Cookie` headers across origin transitions.
2. **Remote LLM API SSRF & DNS-Rebinding Guard (`server/security/remote-url.mjs`)**:
   - 128-bit BigInt IPv4/IPv6 CIDR classifier unwrapping IPv4-mapped, IPv4-compatible, NAT64, 6to4, and Teredo forms.
   - **Permanently blocked (never overridable)**: loopback (`127.0.0.0/8`, `::1`, `0.0.0.0/8`, `::`), link-local and cloud IMDS (`169.254.0.0/16`, `fe80::/10`), AWS IPv6 IMDS (`fd00:ec2::254/128`, carved out of ULA), Alibaba Cloud IMDS (inside `100.64/10` CGNAT), multicast, RFC 2544/TEST-NET, non-canonical octal/hex/integer IPv4, IPv6 zone IDs, and malformed IDNA hosts.
   - **Private LAN / Tailscale (`10/8`, `172.16/12`, `192.168/16`, `100.64/10` minus IMDS, `fc00::/7` minus IMDS)**: blocked unless the exact `host:port` (or bare `host` for `https:` 443) is configured in `api.privateHosts` / `DEPART_API_PRIVATE_HOSTS`. `privateHosts` is strictly **config/env-only** and immutable over HTTP.
   - **DNS-Pinned Transport (`createPinnedRemoteTransport`)**: resolves all A/AAAA records upfront (`resolveAndValidateEndpoint`, failing closed if **any** record is disallowed), injects a custom Node >=20 `lookup` callback into a dedicated `http.Agent`/`https.Agent` returning only the validated IP, re-verifies `socket.remoteAddress` on `'connect'`, omits TLS SNI (`servername`) on IP literals per RFC 6066, and aborts any `3xx` redirect fail-closed so API keys can never leak.
3. **Shared Server Primitives (`server/util.mjs`)**:
   - `readBoundedBody(res, maxBytes, { strictContentLength, zeroFill, cancelOnReadError, onOverflow })`: single streaming response-size ceiling shared by `fetchJsonQuiet`, `server/updater.mjs`, `server/setup-probe.mjs`, and `server/relay/voice/worker.mjs`. Pre-rejects oversized `Content-Length`, cancels overflowing `ReadableStream` readers, and optionally zero-fills temporary buffers.
   - Symlink-safe confinement (`isPathUnderParent`, `isRealPathUnderParent`, `isSafeRegularFileUnder`, `isSafeRegularFileUnderSync`, `safeUnlinkUnder`, `readRegularSecret`) and fail-closed `0o600` `O_NOFOLLOW` secret creation (`readOrCreateSecretFile`, shared by `kcpp-launcher.mjs` and `cli/prompts.mjs`).
   - Fail-closed admin route middleware (`createAdminGuard` in `server/relay/tenant.mjs`, shared by `relay/index.mjs`, `relay/models.mjs`, and `routes/import-routes.mjs`).
   - Per-instance KoboldCpp auth cache (`createKcppAuth`) and pure-Node PNG `tEXt` V2/V3 character card reader/writer (`isPngBuffer`, `readPngCard`, `writePngCard`).

---

## 4. Layer 3: Storage, Tries, Story Catalog & Backups

### 4.1 Per-Account Disk Layout & Full Eviction

Each account owns an isolated directory `<dataRoot>/<handle>/` (`server/user-dirs.mjs`, with `default-user` for direct loopback local admin):

```text
<dataRoot>/
  _depart-gate/                # state.json, sessions.json, pair.json, state.lock
  voice-presets/               # optional host-level cloned WAV references
  <handle>/
    chats/<Character>/*.jsonl  # line 0 = header + chat_metadata.depart; lines 1..N = turns
    worlds/*.json              # Chat Book & shared Story Cards lorebooks
    characters/*.png           # V2/V3 PNG character cards
    user/images/<Character>/   # painted scenes (depart-*) & character portraits
    backups/chat_*.jsonl       # throttled pre-save rolling backups (FICLONE when supported)
    depart-world-rules/*.json  # reusable World Rules & Voice Archetype packs
    depart-voices/             # player-default.{json,wav} & library/ (My Voices, 0o600/0o700)
    settings.json              # per-account preferences & Picture Cards
```

When an admin deletes an account, its handle is appended permanently to `_depart-gate/state.json.retiredHandles` (never reallocated) and `evictUserRuntime(handle)` synchronously purges all in-RAM per-user state across `memory`, `turns`, `promptCache`, `painter`, `voices`, `models` breaker cache, `engine`, `remoteEngine`, `tidyStates`, `storageRouter`, `storyCatalog`, `eventBus`, and `userDirManager`.

### 4.2 Atomic Transactions & Unified Story/Image Helpers

- **`server/commit-files.mjs`**: `commitFiles(userRoot, operations)` executes crash-safe multi-file transactions (`write`, compare-and-swap `replace` checking SHA-256 `expectedSha256`, `move` via hardlink-or-copy with case-only rename handling, and `delete`) staged inside `<userRoot>/.depart-tx-<hex>/plan.json`. Writing the `committed` marker is the single linearization point; `recoverCommits(userRoot)` runs on boot and relay init to roll forward committed plans or roll back uncommitted ones.
- **`server/storage-core.mjs`**:
  - `commitStoryLines(dirs, avatar, filePath, lines, opts)`: single write path shared by `chats-routes.mjs` and `import-routes.mjs`. Handles optional `parentIntegrity` backfill, `serializeJsonl`, `checkStoryWrite` (rejecting Try artifacts, stale `expectedStamp` conflicts, and recreating discarded Try files), throttled rolling backup, `atomicWriteFileSync`, incremental `storyCatalog.indexStoryFromLines`, `storySaved` event emission, and updated `storyStamp` (`ino:size:mtimeNs`).
  - `moveStory`: transactionally moves or deletes a story plus any observer-registered sidecar voice files via `commitFiles`.
- **`server/story-files.mjs`**:
  - Path/symlink guards: `assertSafeExistingPath`, `resolveChatPath`, `tryResolveChatPath`, `resolveBookPath`, `resolveCharPath`.
  - Safe image writes & sandboxed delivery: `writeSafeUserImage(parentDir, subDir, targetPath, bytes)` (rejects lexical traversal and symlinked dirs across `safeMkdirSync` TOCTOU and writes with `{ flag: 'wx', mode: 0o600 }`) and `sendSandboxedImage(res, bytes, detectExt)` (sets `MEDIA_SANDBOX_CSP`, `Cache-Control: no-store`, `nosniff`, `no-referrer`, removes `ETag`), shared across `chats-routes.mjs`, `paint-routes.mjs`, and `memory-routes.mjs`.
  - Privacy/reference scanners: `isTryArtifact`, `containsTryMarker`, `collectImageRefsInValue`, `createStorageState` (rolling pre-save backup throttled to 60s, max 25 backups/story).

### 4.3 Zero-Disk-Surface In-RAM `StoryCatalog` (`server/story-catalog.mjs`)

- Creates **zero disk files** (no sidecar database or cache file).
- Indexes each user's `chats/`, `worlds/`, and `settings.json` lazily on first query and incrementally on saves, detecting external filesystem changes via directory/file `mtime:size` stamps.
- Streams `.jsonl` files larger than 16 MiB in 64 KiB chunks so large transcripts never spike heap.
- Serves Library listings (`listLibraryStories` with dynamic `forkOf.parentIntegrity` backfill), lineage lookups (`findByIntegrity`, `findChildren`), book references (`getBookRefs`), World Rules sources (`listWorldRulesSources`), and O(1) `isImageReferenced` (across saved chats, books, `settings.json` Picture Cards, and active RAM Tries).
- **Hard Privacy Invariant**: rejects any Try filename/marker (`isTryArtifact`) and ignores `/api/relay/memory/` URLs so Try data never enters the catalog.

### 4.4 RAM-Only "Try" Lifecycle & Orphan Tidy-Up

Modules: `server/relay/{memory,memory-routes,keep,card-share,cleanup}.mjs`.

1. **Create (`POST /api/relay/memory/create`)**: validates `PROTOCOL_VERSION` (`5`), verifies the target story filename does not exist on disk, evaluates `llm.effectiveTryMode()` (`unavailable` -> `503`, `api-blocked` -> `409`, `local` -> stamps `story.localOnly = true` permanently for the Try's lifetime), and allocates an isolated RAM slot (caps: `6` Tries/user, `200 MiB`/user, `512 MiB` global, `8 MiB`/picture). `summarizeTry(s)` projects the 9-field public metadata summary shared by `chats-routes.mjs` and `memory-routes.mjs`.
2. **In-Try Play (`/api/relay/memory/chats|books|images/*`)**: edits live purely in RAM; shared books are copy-on-write cloned while keeping immutable `originals` snapshots for 3-way conflict review; painted images stay as `Buffer`s served via `sendSandboxedImage` at `/api/relay/memory/<tryId>/<name>`.
3. **Discard or Idle Reap**: `POST /api/relay/delete-fork` or the 10-minute `reapIdleTries` timer (24-hour idle TTL, skipping Tries with active turns or paint jobs) overwrites every image `Buffer` with zeroes (`buf.fill(0)`), drops RAM references, aborts in-flight jobs, closes Try voice state, and calls `engine.forget()` to verify local KV-cache erasure.
4. **Keep as Saved Fork (`POST /api/relay/memory/review` -> `POST /api/relay/memory/keep`)**:
   - `card-share.mjs:reviewCards` computes 3-way shared book diffs (`blocked` / `conflicts`).
   - `memory.mjs:persist` + `keep.mjs:publish` writes pictures, voice sidecars, private Chat Book, approved shared-book CAS replacements, and the final `.jsonl` story (rewriting `/api/relay/memory/...` URLs to `user/images/...`, stripping `tryId`/`temporary`/`tryPictureCards`, stamping `keptAt` + idempotent `keepReceipt`) inside a single `commitFiles` transaction.
5. **Periodic Orphan GC (`cleanup.mjs:tidyStories`)**: runs every 10 minutes per active user root, failing closed if any chat, book, or `settings.json` fails to read. Deletes unreferenced `depart-*` images, backups of deleted stories, and orphaned `Chat Book *` files only after a 2-hour new-file grace plus a 30-minute continuously-unreferenced grace window.

### 4.5 Streaming Encrypted Backups (`server/backup.mjs`)

- Pure-Node `DPBK03` archive format with zero external binaries (`tar`/`openssl` not required):
  - 35-byte authenticated header: `DPBK03\n` (7B) + random salt (16B) + base IV (12B).
  - Key derivation: `crypto.scryptSync` (`N=131072, r=8, p=1`, 32-byte key; passphrase buffer zero-filled in `finally`).
  - Streaming 256 KiB raw-deflate chunks encrypted with AES-256-GCM; per-chunk AAD binds the full 35-byte header + 64-bit monotonic frame index + frame type (`MANIFEST=1`, `DATA=2`, `EOF=3`), defeating truncation, splicing, and frame reordering.
- Excludes ephemeral secrets/locks (`sessions.json`, `pair.json`, `state.lock`, `.depart.pid.json`, `*.tmp`, `*.bak`, `*.log`, `*.partial`), aborts if any file grows mid-snapshot, self-verifies the archive before atomic rename (`0o600`), and restores via atomic directory swap while refusing live PIDs and symlinks.

---

## 5. Layer 4: Story Prompting, LLM Routing & Turn Relay

### 5.1 Shared Isomorphic Prompt & Text Modules (`shared/`)

| Module | Core Responsibilities & Post-Slimdown Exports |
|---|---|
| `shared/prompt-presets.mjs` | Zero-import prompt constants (`DEFAULT_RULES`, `LENGTHS`, `EXCHANGE_VIBES`, `SAY_TONES`, `SAMPLER_PRESETS`, `FAITHFUL_SAMPLERS`, `QWEN4_PROFILES`, `WINDOW_PRESETS`, `ROLE`) plus single-source `DELIVERY_KEYS` and `VOICE_STYLE_KEYS`. |
| `shared/prompt-format.mjs` | `renderStoryString`, `buildDepartPromptBlocks` (scene header, World Rules, `overusedPhrases`, `buildSceneVoices`, `buildTurnReminder`, essentials, `summaryAt`, `continuityBank`), `resolveSteadyWindow`, `injectInChatPrompts`. |
| `shared/prompt-builder.mjs` | `buildStoryRequest`: orchestrates steady-window slicing, Story Card scanning, 2-pass token budgeting, and target rendering (Chat Completions `messages` with `stablePrefixMsgCount` vs native local completion string with `stablePrefixEnd` and `llamaSlotParams`). |
| `shared/story-cards.mjs` | `scanStoryCards`, `recentCardHistory` (10-turn stateless lookback), `chat > extra > char` precedence, `narratorCard` projection (stripping `depart_hidden`), selective logic (`AND_ANY`, `NOT_ALL`, `NOT_ANY`, `AND_ALL`), recursion, 8-card overflow skip, and quantized `inlineLore` (12-turn anchor across local and remote models for `before`/`after` dynamic cards). |
| `shared/lib/text.js` | `formatInput`, `toSecondPerson`, `wantsPlayerSpeech`, `replyShape`, `overusedPhrases`, `splitReasoning` / `stripThinkingTags`, ReDoS-safe `isUnsafeRegexPattern` / `compileSafeUserRegex`, `wordBoundaryRegex`, `anySignal`, plus shared `bytesToBase64` and `collapseCtrlWhitespace`. |
| `shared/lib/model-capabilities.js` | 3-tier model detection (`model-profiles.json` > GGUF `/props` `chat_template` > name fallback), `renderPromptTurns` (`gemma4`, `qwen4`, `llama3`, `mistral`, `chatml`), `escapeControlTokens`, `applyQwen4Sampling`, `llamaSlotParams`. |
| `shared/lib/memory.js` + `continuity.js` | Steady-window planning (`STEADY_KEEP`, `STEADY_MARGIN`, `STEADY_MIN_MESSAGES`), `continuityBank` (bridge + scored `currentFacts` <=148w + `selectMemories` <=450w), `preReadPrefix`, `jumpPrefix`. |
| `shared/lib/cards.js`, `gameplay.js`, `prediction.js` | Story Card drafting/sanitization (`sanitizeCardCastFields`), `openingFilter`, `sceneForTurn`, `createContinueBuffer`, and epoch-cancelled post-turn pipeline (`createTurnWork`). |
| `shared/lib/remote-providers.js` | Provider registry (10 built-in HTTPS providers + `custom`), `clampRemoteMaxContext`, `filterRemoteModels(models, query, limit)`, and `isEffectiveRouteRemote(route, opts)` (shared across `turn-runner.js` and `session-flow.js` for Hybrid/Try route parity). |

### 5.2 Six-Stage End-to-End Turn Pipeline

1. **Composer (`web/js/composer.js` + `web/js/composer-see-cast.js`)**: supports 5 modes (`''` Continue, `do`, `say` with one-shot `SAY_TONES` and sticky `EXCHANGE_VIBES`, `cue` Guide vs verbatim Exact, `see` with 250ms debounced `previewNextShot` cast/mood chip bar isolated in `createSeeCastController` inside `composer-see-cast.js`), plus a full-width stacked `Ideas` tray (`Moves` and `Events`: `Peril` / `Twist` / `Surprise` with tap-to-play, 420ms hold-to-edit, and `[New]` anti-repeat reroll) and an opt-in zero-GPU `#eventOffer` bottom nudge controlled by `settings.eventOffers`.
2. **Client Transactional Save (`web/js/turn-runner.js`, `persistence.js`)**: cancels background post-turn work, appends the user turn via serialized `transactLines` (reusing the rollback clone for the adaptive 8-to-30-step undo snapshot), saves with optimistic `X-Depart-If-Stamp` (rescuing local-only turns into `(Sync copy HHhMM)` on `409`), and records a pending-turn recovery marker in `sessionStorage` **only** when `!session.tryId`.
3. **Server-Authoritative Prompt Assembly (`server/routes/prompt-routes.mjs`)**:
   - `POST /api/depart/build-prompt` resolves Try vs disk context (`resolveTryContext`), queries `relay.llm.resolve('story', { tryId, heldStory, isAdmin })`, loads authoritative chat/books server-side, selects the SentencePiece tokenizer (`llama` vs `gemma` in `server/tokenizer.mjs`, isolating Try counts in `heldStory.tokenCache`), and invokes `buildStoryRequest`.
   - Mints an opaque RAM-only `depart_prompt_token` (`pt_<32hex>`) in `server/relay/prompt-cache.mjs` bound to `(user, avatar, chat, tryId, routeMode, routeEpoch)` (180s saved / 90s Try TTL) and omits raw prompt text from the HTTP response.
4. **Dual-Engine Routing (`server/relay/llm-router.mjs`, `remote-api.mjs`)**:
   - Routes `story` and `helper` independently between `localEngine` and `remoteEngine`.
   - `remote-api.mjs` adapts OpenAI Chat Completions (`max_completion_tokens` for reasoning models, `json_object` 400 fallback cache, 4-stop cap) and Anthropic Messages (`temperature` `[0, 1]`, omits `top_p`, attaches up to 2 `ephemeral` prompt-cache breakpoints on `system` + `stablePrefixMsgCount`), normalizing both into OpenAI-style SSE while stripping `<think>` blocks (sending 5s `: thinking` keepalives), enforcing helper concurrency caps (`2`/user, `6` global with `2` admin reserve), mapping upstream `401/403` to `502 remote_auth` (never triggering Gate sign-out), and redacting LAN details for members and all upstream details for Tries.
5. **GPU Scheduler, Front Door & Turn Relay (`engine.mjs`, `front-door.mjs`, `turns.mjs`)**:
   - `engine.mjs:createGpuScheduler` enforces 4 priority tiers (`0: admin-fg > 1: member-fg > 2: bg > 3: exclusive`), starvation aging (+1 rank per 4 serves or 15s), and per-user `lastServedAt` fair round-robin.
   - `front-door.mjs` tracks mutually exclusive lanes (`RECOVERY > PURGING > EXCLUSIVE_HOLD > MEMORY_FLIGHT > STREAMING > IDLE`), scrubs KV slots across tenants (`ensureCrossTenantClean`), locks local inference via `try-guard.mjs` + detached IPC `try-watchdog.mjs` until 2 neutral `\n` generations verify KV erasure (falling back to full model unload/reload) after any Try turn/discard/crash, and borrows KoboldCpp slot-0 `save_state`/`load_state` for background memory jobs (`memory-cache.mjs`) with a 2-failure circuit breaker.
6. **Client Streaming, Live Reveal & Post-Turn (`stream.js`, `turn-runner.js`, `live-reveal.js`, `render.js`)**:
   - `turn-runner.js` executes cohesive in-file stages (`settleActiveHelpers` -> `checkPendingOnWake` -> `applyBuiltPromptMeta` -> `streamWithRecovery` -> `schedulePostTurn` -> `completeTurn`), with 1x silent rebuild on `410 prompt_expired` and shared `handleStaleTryError` / `buildModelContextPayload`.
   - `stream.js` shares `parseSseFrames` from `api.js`, polls `202 queued`, runs a 2.5s iOS wake dead-socket probe, parks passively in `waitForForeground` when hidden or locked, and performs a single `catchUpFromRelay` pass on premature EOF.
   - `live-reveal.js` + `render.js` run an O(n) inline markdown tokenizer preserving exact mounted `<img>` and `<span class="dep-sentence-in">` DOM identity across streaming frames and taps.
   - `createTurnWork` (`prediction.js`) runs epoch-cancelled post-turn work: wait for `audioBusy` (<=12s) -> GBNF `runAutoMemory` + `condenseDigest` -> `/api/depart/pre-read` KV warm-up -> local speculative `continueBuf.prepare` (`/predict`).

### 5.3 Decision Tree: LLM Route & Try Fail-Closed Policy (`server/relay/llm-router.mjs`)

```text
llm.resolve(purpose = 'story' | 'helper', { isTry, heldStory, isAdmin })
  |
  +-> Is this a Try (tryId || isTry || heldStory?.isolated)?
  |     |
  |     +-> YES: Check Try policy in strict precedence order:
  |     |     1. heldStory.localOnly === true? (locked at Try creation when local was active)
  |     |          localAvailable -> route = 'local' (externalWarning: false)
  |     |          else           -> FAIL CLOSED: 503 { code: 'local_unavailable' }
  |     |
  |     |     2. remoteTries === 'block'?
  |     |          localAvailable -> route = 'local'
  |     |          else           -> FAIL CLOSED: 409 { code: 'remote-tries-blocked' }
  |     |
  |     |     3. remoteTries === 'auto'? (default)
  |     |          localAvailable -> route = 'local' (externalWarning: false)
  |     |          apiEnabled     -> route = 'api'   (externalWarning: true)
  |     |          else           -> FAIL CLOSED: 503 { code: 'no_engine' }
  |     |
  |     |     4. remoteTries === 'allow'? (requires admin + Gate fresh=1 to enable)
  |     |          activeRoute === 'api' && apiEnabled -> route = 'api' (externalWarning: true)
  |     |          localAvailable                      -> route = 'local'
  |     |          apiEnabled                          -> route = 'api' (externalWarning: true)
  |     |          else                                -> FAIL CLOSED: 503 { code: 'no_engine' }
  |     |
  |     +-> NO (Saved story):
  |           activeRoute (storyRoute or helperRoute) === 'api' && apiEnabled
  |             -> route = 'api' (model = helper ? (helperModel || model) : model)
  |           else localAvailable -> route = 'local'
  |           else apiEnabled     -> route = 'api'
  |           else                -> FAIL CLOSED: 503 { code: 'no_engine' }
  |
  +-> Live routing change (`updateRouting`):
        increments `routeEpoch++` -> stale `pt_*` prompt tokens fail with
        410 { code: 'prompt_expired' } -> client rebuilds prompt once silently.
```

### 5.4 Lifecycle: Speculative `/predict` -> `/start` Turn Relay (`server/relay/turns.mjs`)

`turns.mjs` decomposes turn ingress into `resolveTurnRequest` -> `prepareJobLaunch` -> `handlePredict` / `handleStart` -> `runJob` -> `terminalStateFor`:

```text
Idle post-turn (local route only, !privateTry, auto Continue heuristic):
  Client POST /api/relay/predict (promptToken + key + after + device)
    -> resolveTurnRequest: validates token, routeEpoch, Try ownership, computes SHA-256 prompt hash
    -> handlePredict: cancels older prediction; starts background local job capped by
       IDLE_WORK_MS (8s, or 10.5s with Read Aloud) / IDLE_EVENTS (192 / 240) / 2 MiB;
       never exposed to recovery list; zero bytes sent to client.

Player taps Continue / submits turn:
  Client POST /api/relay/start?id=<jobId>&avatar=...&chat=...&type=...&len=...&device=...
    -> Per-user `startGates` mutex serializes concurrent /start races
    -> Existing jobId match? -> attach via sendFrom(job, res, 0) (or 202 queued)
    -> Active prediction matches EXACT (user, avatar, chat, device, chatLength, SHA-256 prompt hash)?
         |
         +-> HIT (Adoption):
         |     Promotes prediction into tracked job under <jobId>, cancels idle deadline,
         |     sets response header `X-Depart-Prepared: 1`, streams buffered + live SSE chunks.
         |
         +-> MISS:
               Stops prediction, zero-fills its chunk Buffers (`wipeChunks`), starts fresh job:
               - If GPU busy -> responds immediately with HTTP 202 JSON `{ id, state: 'queued', bytes: 0 }`
                 (so 100% of bytes on 200 /start and /stream map 1:1 to `job.chunks`).
               - When admitted -> streams HTTP 200 `text/event-stream` (`X-Relay-Job: <id>`).
               - 0-byte normal upstream exit fails closed as `state: 'error'`.
               - On ack/drop/evict/Try-abort/error -> all chunk Buffers zero-filled (`chunk.fill(0)`).
```

---

## 6. Layer 5: Voice / TTS & Anti-Malware WAV Pipeline

### 6.1 Passage Parsing, 6-Voter Attribution & Helper Casting

Modules: `server/relay/voice/{script,cast,apple,index}.mjs`.

1. **`parsePassage` (`script.mjs`)**: strips reasoning/markdown/HTML, detects `Name:` lines, extracts straight/curly/British-single quotes (`findQuotes`), tags beat cues via World Rules `compileRoleParser`, and computes lexical `deliveryFor` using single-source `DELIVERY_KEYS` and `VOICE_STYLE_KEYS` from `shared/prompt-presets.mjs`.
2. **`startAttribution`**:
   - Promotes unambiguous, gender-consistent role epithets (`resolveRoleEpithets`).
   - Runs 6 parallel lexical voters (`identifyThirdPersonSpeakers`, `identifyPronounSpeakers`, `identifyActionBeatSpeakers`, `continueSpeaker`, same-paragraph `linkSpeech`, prior-passage `linkSpeech`) backed by cohesive in-file pronoun/gap helpers (`normPronoun`, `sentencePronouns`, `hasConjunctionSubject`, `isSpeakerContinuationGap`). Unanimous non-vocative winners anchor immediately.
   - Ambiguous quotes enter `castPassage`:
     - **Try Hard Invariant**: Try sessions **never** call helper LLM casting, voice design inference, or Apple FoundationModels; attribution is strictly lexical-only.
     - **Opt-In macOS 26+ On-Device**: `tts.appleModels === true` (OFF by default) tries Swift `voice-cast` (`apple.mjs`) and falls back on refusal/null to helper LLM.
     - **Default Cross-OS Helper LLM (`cast.mjs:createLlmCaster`)**: runs `runHelperCompletion` on `slot 1` (`cache_prompt: false`, `telemetryKind: 'voice'`) with dynamic GBNF `buildCastGrammar(candidates, count)` and HTTP `400/422` plain-JSON fallback.
   - Applies post-cast safety guards (`reportedContinuation` override, vocative/replyTo rejection, `sameParagraphPronounContinuation`, `linkSpeech`).
3. **Expressive Delivery & Fast-TTFA Chunking**: applies `withReactions` (`reactionMask`), `applyMoodDeliveries` (card `depart_delivery_mood_words` > `worldRules.voiceDeliveries` > `STANDARD_DELIVERY_SLOTS`), `continuingDelivery`, `speechChunks` (<=255 chars with shorter first chunk >=135 dialogue / >=90 narration for fast time-to-first-audio), and `speechJoins`.

### 6.2 Voice Resolution, Archetypes, Studio & My Voices

Modules: `server/relay/voice/{playback,session,studio,design,archetypes,library}.mjs`.

- **`playback.mjs`**: decomposes `renderClip` into 4 stages (`resolveClipReference` -> `applyClipPronunciations` -> `prepareClipJob` -> `synthesizeClipAudio`) with unified buffer zeroing in `finally`. Narrator and player resolution in `playback.mjs` and `studio.mjs` are intentionally kept separate due to domain semantics (`playerMode === 'off'` Silent MC fallthrough, `silentRefWav` handling, and `narratorCache` draft guards).
  - **Narrator (`@narrator`)**: story `@narrator` attachment -> story `narratorPreset` (`'classic-literary'` overrides World Pack) -> `worldRules.narrator` -> Classic Literary default (seed `9125`, `storybook/narrator.wav` if present, `narratorCache` cap 3).
  - **Player (`@player`)**: `playerMode === 'off'` (playback only -> narrator) -> story `@player` attachment -> `<userRoot>/depart-voices/player-default.{json,wav}` (read-only accessible in Try) -> `forPlayer` preset -> narrator fallback.
  - **Characters**: Story Card `.attached` JSON (base64 WAV + <=8 Layer B `deliveryTakes`; caps: 32 MiB saved / 16 MiB Try / 64 WAVs) -> `preferredFor` preset -> resident `StoryVoices` RAM slot (cap 32, 10-turn silence expiry) -> archetype recipe (`archetypes.mjs`, v3/v4 + VTL formant shift + storybook/accent anchor) or non-Try helper LLM `designRequest` (`VOICE_TRAITS_GRAMMAR`) + `VoiceDesign`.
- **Voice Studio & My Voices (`studio.mjs`, `session.mjs`, `library.mjs`)**:
  - 5 targets (`narrator`, `player`, `card`, `temp`, `deliverySlot`) backed by bounded `StagedPool` (per-context/per-user/global tickets and MiB, 5m TTL, `discardSpec`, zero-fill on eviction), 2-phase MLX VoiceDesign + Base embedding blend (`revoice`), and `<userRoot>/depart-voices/library/` (24 items / 24 MiB real-disk quota, opaque 32-hex IDs, `commitFiles` transactions, fail-closed `403` in Try).

### 6.3 Host TTS Backends, Framed Streaming & iOS WebAudio

- **3 Backends (`worker.mjs` with `getEngineInfo` & `readBoundedBody`, `worker.py`)**:
  1. `mlx`: persistent Python `worker.py` (`HF_HUB_OFFLINE=1`, Qwen3-TTS 1.7B VoiceDesign + Base), 3-user fair round-robin, `TENANT_LIMITS`, cooperative between-frame JSON cancel (avoiding SIGKILL model reload), ICL cosine speaker-drift retry (holding streaming chunk 1 until `min_check`), and `x_vector_only_mode` for transcript-less uploads.
  2. `openai-tts`: loopback-only HTTP `/v1/audio/speech` + cached `/v1/audio/voices` (Kokoro-FastAPI, OpenedAI-Speech, Speaches), enforcing `[0.75, 1.35]` speed clamping.
  3. `none`: returns `voice_missing` (admin Setup offer / member toast).
- **Streaming & Replay Cache (`cache.mjs`)**: Part 0 streams binary `X-Depart-Voice-Format: pcm16-framed-v1` (`[u8 type][u32be len][payload]`: `1=PCM`, `2=TAIL`, `3=META`, `4=ERROR`); `createVoiceAhead` pre-synthesizes post-turn audio (1/user, max 4 users, 45s TTL); `createReplayBudget` caches up to 256 MiB FIFO WAVs (pressure-trimmed via `availableMemoryGB`, zero-filled on eviction).
- **iOS WebAudio Engine (`web/js/voice-audio.js`)**: zero `<audio>` tags or `blob:` URLs; `unlock()` sets `navigator.audioSession.type = 'playback'` synchronously **before** `new AudioContext()`; `stopInternal()` awaits `ctx.suspend()` **before** restoring `audioSession.type = 'auto'`; 250ms `watchStalledClock` heals wedged WebKit audio sinks.

### 6.4 Security Pipeline: 3-Layer Anti-Malware WAV Upload Reconstruction

```text
Layer 1: Browser Pre-Processing (web/js/voice-upload.js)
  - HTTPS-only MediaRecorder or file decode (zero <audio> tags / blob: URLs)
  - Trim to 2..15s (or 2..10s for delivery takes)
  - Pure-JS 2-pole Butterworth 10.8 kHz low-pass filter + linear resample -> 24 kHz mono PCM16 WAV
  - Encodes via shared bytesToBase64(); zeroes Float32Arrays on close or Gate lock

        | POST /api/relay/voices/upload
        | (1600kb JSON cap, inflate: false, 1 concurrent / 10 per min / 60 per hr per user,
        |  fail-closed 403 in Try)
        v

Layer 2: Server PCM-Only Reconstructor (server/relay/voice/presets.mjs:reconstructUploadedWav)
  - Strict RIFF/WAVE chunk parser (<=64 chunks, 8..96 kHz, no duplicate fmt/data, <=1 MiB)
  - ZERO raw-byte bypass: decodes EVERY upload to Float32Array (rejects NaN / |Float32| > 1.5)
  - Strips all metadata, LIST/INFO, and trailing polyglot bytes
  - 1-pole high-pass DC blocker + energy/silence rejection (peak < 0.005 or RMS < 0.001)
  - Peak normalization to 0.87 + 1-LSB TPDF dither (mathematically destroys bit-exact payloads)
  - Synthesizes brand-new canonical 44-byte 24 kHz mono PCM16 WAV
  - Zero-fills all temporary Float32/PCM buffers in finally

        | Canonical 44-byte WAV bytes passed to MLX worker
        v

Layer 3: Python Canonical Verifier (server/relay/voice/worker.py:recording)
  - Pure-Python struct.unpack("<4sI4s4sIHHIIHH4sI", raw[:44]) bypassing libsndfile
  - Verifies all 13 exact canonical header fields:
    RIFF, riff_size == n-8, WAVE, "fmt ", fmt_size == 16, audio_fmt == 1,
    channels == 1, sr == 24000, byte_rate == 48000, block_align == 2,
    bits == 16, "data", data_size == n-44 (and even)
  - Validates sample count bounds and np.isfinite(samples).all() (zeroes array on error)
```

---

## 7. Layer 6: Painter, Picture Cards & Portrait Studio

### 7.1 Shot Cast Resolution, Passage Paint & Guided Tweak Modal

- **Synchronous Shot Cast (`shared/lib/pictures.js`)**: `resolveShotCast` is structured into 4 pure stage helpers (`collectShotCast`, `resolveShotMoods`, `allocateShotRefs`, `buildShotLooks`), resolving active scene characters, expression/mood portrait overrides (`depart_mood_words` / World Rules `moodWords` + `poseStates`), species/setting Picture Cards, `depart_scale` relative sizing, `excludeNames`, and `poseOverrides`. It powers both `composer.js`'s 250ms debounced See Cast chip bar (`previewNextShot`) and `painter.js`. Shared pure utilities (`buildKindMembers`, `collectSeeBackground`, `parseRefTag`, `shortMoodLabel`, `TRY_PORTRAIT_COPY`, `NON_REF_MODEL_COPY`) live here as the single source of truth for `painter.js`, `portrait-studio.js`, and `composer.js`.
- **4-Way Passage Paint Waterfall (`web/js/painter.js`: `resolvePassagePlan`)**:
  1. `guideMode === 'edit'` + `canSceneTweakItem` (non-Try, non-mature, saved `user/images/*`, ref-capable model): `editMode: 'scene_tweak'`, binds `[ref: Scene = srcUrl]` as `<image1>` + up to 2 mentioned character portraits (<=3 total).
  2. Prompt-steered shot (`!rewriteWithAi && (cleanGuideNote || cleanCustomPrompt)`): skips LLM roundtrip, retains still-mentioned source ref tags + newly mentioned portraits.
  3. Plain `+` variant or Repaint (`sourceItem.prompt` present, no guide edits): zero-LLM-roundtrip reuse of saved prompt/title/slot/overrides with a fresh seed.
  4. Fresh LLM visual compose (`runFaithfulHelper('paint')`, or `buildDirectPrompt` for direct See / mature mode) -> World Rules `promptRewrites` -> `assemblePaintPrompt` (`2950` standard / `1990` mature char cap).
- **Guided Scene Tweak Modal (`web/js/guided-paint-modal.js`)**:
  - Narrow, pure 8-argument modal module (`openGuidedPaintModal({ openModal, toast, sourceIndex, sourcePrompt, allowSceneEdit, isTry, isMature, onSubmit })`) using XSS-safe `html` rendering (`renderGuidedPaintBody`).
  - Owns Edit vs New mode toggle, Advanced scene-prompt editing (auto-flipping `edit -> new` on prompt edit or `rewriteWithAi` toggle, and unchecking `rewriteWithAi` when switching back to Edit), Try/mature fallback hints, empty-submission validation toast, and `Cmd/Ctrl+Enter` shortcut submission.
  - All paint job orchestration and `activeJob` state remain cohesive inside `web/js/painter.js` (alongside unified `runPortraitUpload`/`runPortraitRemove`, `rebasePassageLineIndex`, `commitPaintedImage` orphan cleanup, and `deletingImage`/`deletingImages` double-delete race guards).

### 7.2 Solo Portraits & Staged Portrait Studio

Modules: `web/js/portrait-studio.js`, `web/js/tools-cards.js`, `server/relay/paint-routes.mjs`.

- **Solo Portraits**: `resolveCardPortraitLooks` combines `depart_looks`, opening identity text, and matching Picture Cards while omitting `depart_scale` so small characters fill the framing (`chest-up`, `head-shoulders`, or `full-body`; `refs: false`).
- **Staged Portrait Studio (`ephemeral: true`)**:
  - Candidates live strictly in relay RAM (`paint-routes.mjs`: 24 items / 64 MiB per user, 15m TTL, zero-filled on discard/evict/reap, served via `sendSandboxedImage` at `/api/relay/paint/staged/<32hex>.<ext>`).
  - Supports Expression Contact Sheets (`paintMissingExpressions`, `editMode: 'pose'`, base portrait `<image1>`, chunked 4 member / 8 admin, partial keep on cancel), Portrait Tweak (`editMode: 'tweak'`, <=3 refs, A/B/C comparison), and Match Another Character (`editMode: 'derive'`, 1 style-anchor ref).
  - Committing (`POST /api/relay/paint/staged/commit`) writes atomically via `writeSafeUserImage` (`wx` + `0o600` + symlink-dir rejection) and is blocked (`409`) during any Try.

### 7.3 Decision Tree: Painter Daemon Yield, Model Selection & Try Redaction

Modules: `server/relay/painter.mjs` (unified `createPaintEventHandler` / `attachNdjsonStdout`), `server/relay/painter-http.mjs`, `server/relay/painter.py`.

```text
POST /api/relay/paint -> cleanItems & sanitizePaintItem
  |
  +-> Is Try active (tryId)?
  |     YES -> forceNoRefs = true (strips [ref:...], edit_mode, exclude_names, pose_overrides),
  |            blocks staged/portrait/upload endpoints (409),
  |            stores bytes ONLY in memory.putPicture (RAM),
  |            subprocess runs with stderr: 'ignore', errors redacted to 'Painting failed.' / 'no details',
  |            NEVER shares keep-warm mflux daemon across Try or user boundaries.
  |
  +-> Is slot === 'mature'?
  |     YES -> forces refs = false, nsfwModel, 1990-char prompt cap.
  |
  +-> Provider dispatch:
        |
        +-> sd-webui / openai-images (painter-http.mjs):
        |     Loopback-only HTTP, strips [ref:...] tags, verifies PNG/JPEG/WebP magic bytes.
        |     Unloads KoboldCpp ONLY when defaultPainterUnloadLlm() is true (i.e. not shared --sdmodel port).
        |
        +-> mflux (Apple Silicon, painter.py inside engine.runExclusive('paint', { unloadLlm })):
              |
              +-> Model & LoRA mutual exclusion in painter.py:
              |     - edit_mode (pose / derive / tweak / scene_tweak):
              |         bypasses LoRAs, binds [ref:...] images directly (1 or <=3 refs).
              |     - Normal scene with refs non-empty:
              |         selects ref-edit model (Qwen-Image-2.1 > FLUX.2-klein-4B fallback,
              |         max_refs 6 or 4 sorted by prompt reading order), loras = ().
              |     - Normal scene with refs empty:
              |         selects txt2img model (Z-Image-Turbo default) + plan_loras
              |         (solo 1.0 vs multi-person scene_scale 0.7) + plain/plain_plural
              |         ref_only species substitution + optional poseStates edit_passes.
              |
              +-> Keep-warm daemon (_WarmModelCache) & foreground yield:
                    - Holds MLX weights across consecutive same-spec non-Try items for the same user.
                    - Between items: checks engine.hasForegroundWaiters():
                        YES -> stops painter subprocess immediately, sets job._yielded = true,
                               releases EXCLUSIVE_HOLD so waiting story turn runs first,
                               requeues remaining items behind the foreground turn.
                        NO  -> continues next item; transitions directly into queued model swap
                               without redundant KoboldCpp reload when pending.
```

---

## 8. Layer 7: Setup Wizard, Downloads, Updater & Modular Add-ons

### 8.1 Onboarding Surfaces & Shared Docs/Model Helpers

- **3 Onboarding Surfaces**:
  1. CLI (`server/cli/setup-wizard.mjs`, `diagnostics.mjs`): `depart init`, `depart setup`, `depart doctor`, `depart status`.
  2. Admin Browser Wizard (`/help#setup`, `web/js/help.js` + `web/js/help-views.js`): 5 steps (`story -> voices -> painting -> remote -> done`), supporting Local AI, Hybrid Local + API, and Remote API Only, live probing, verified downloads, managed KoboldCpp start, and abortable WAV voice preview (`createVoicePreviewPlayer()`). `help.js` uses declarative `INPUT_BINDINGS` and `ACTIONS` dispatch tables while retaining per-button `querySelectorAll` listeners; `help-views.js` centralizes `deriveStoryStatus()` and shared progress banners.
  3. In-App Reconnect Modal (`web/js/setup-ui.js`): quick loopback LLM discovery and reconnect from Story Tools -> AI.
- **Shared Docs Helpers (`web/js/docs-common.js`)**:
  - Extracted shared helper module for `/help`, `/guide`, and `/about` (`web/js/{help,guide,about}.js`).
  - Exports `syncDocsTheme()`, `copyWithFeedback(text, btn)` (delegating to `copyText` in `web/js/html.js`), `initCodeCopyButtons(root, opts)`, `applyVersionBadges(version, ids)`, and `syncDocsSession({ versionIds, watchGate, readHandle })` (handles `/api/ping` version hydration, Gate 401/403 redirect, and cross-tab account-switch detection via `shared/lib/account-session.js`).
- **Shared Model & Hardware Recommendations (`shared/lib/recommended-models.js`)**:
  - Single isomorphic source for `LOCAL_LLM_PRESETS`, `LOCAL_LLM_PRESET_HINTS`, `recommendModelsForMemory`, `pickRecommendedStoryModels(memoryGB, limit, opts)`, `formatBytes(bytes)`, and `formatHardwareSummary(hw, opts)`, consumed by CLI setup, downloader, `/help`, and `setup-ui.js`.

### 8.2 Loopback Probing & Transactional Config Hot-Swap

Modules: `server/setup-probe.mjs` (live loopback probing, model/TTS/painter detection, `isRelayBusy`, DTO serializers), `server/setup-config.mjs` (pure validation, transition math, secret clearing, and atomic `0o600` config patchers), and `server/routes/setup-routes.mjs`.

- `detectLocalBackends` runs parallel loopback probes for LLM (`probeLocalEndpoint` with `requireAuthChallenge` and foreign-port `protectedPasswordFiles` secret non-leak guard), TTS (`:8880/:8002/:8004` + `hasAppleVoiceModels`), and Painter (`:7860/:5011/:8080` with `requireModels: true` on KoboldCpp's port). `previewLocalTtsVoice` enforces loopback URLs, audio magic bytes, and a 2 MiB cap via `readBoundedBody`.
- DTO serializers (`serializeCurrentSetup`, `serializeApiStatus`, `serializeTtsStatus`, `serializePainterStatus`) ensure API keys and host password paths are never echoed to browsers.
- **Transactional Apply (`commitSetupChange`, `persistApiRouting`)**:
  1. Rejects active Try (`409`), missing Gate `fresh=1` (`403 reauth-required`), busy `adminOpLock` (`409`), or busy relay (`isRelayBusy` -> `409`).
  2. Dry-runs `resolveConfig` in memory. If `relayConfigFingerprint` changed, constructs and initializes the **candidate** relay before touching disk.
  3. Re-checks `isRelayBusy` (TOCTOU guard; closes the candidate relay on `409`).
  4. Atomically writes `0o600` `config.local.json`, swaps `activeRelay`, closes the previous relay, and publishes `model-changed` on `/api/events`.
  5. Locks `allowModelsDirBinaryScan = false` whenever `modelsDir` is modified over HTTP (so browser requests can never steer executable discovery to an arbitrary folder) and preserves env-shadowed `API_ENV_KEYS`.

### 8.3 Verified AI Downloads, Self-Updater & External Importers Add-on

- **AI Downloader (`server/cli/download-ai.mjs`)**: uses `fetchTrustedHttps` scoped to GitHub Releases (KoboldCpp with **mandatory** `asset.digest` SHA-256 verification) or `huggingface.co` (GGUF models capturing `x-linked-etag` strictly on `huggingface.co` hops before CDN redirect). Writes to symlink-refusing `.part` files, runs a full-file byte-0 SHA-256 re-hash on HTTP `206` resume (`verifying: true`), and validates GGUF/ELF/Mach-O/MZ magic bytes.
- **Self-Updater (`server/updater.mjs`, `server/routes/update-routes.mjs`)**:
  - Offline by default (`update.autoCheck: false`); manual `/api/update/check` compares SemVer 2.0.0 releases or branch commits.
  - `/api/update/apply` requires `admin` + `gateFresh`, idle relay, repo-scoped tarball URL, and SHA-256 verification.
  - `extractTarGzSafe`: pure-Node USTAR/PAX/LongLink extractor rejecting Tar-Slip, symlinks, hardlinks, case-insensitive path collisions, Windows-reserved filenames (`CON`, `NUL`, `COM1`, etc.), and byte-limit bombs (`50 MiB` archive / `150 MiB` unpacked).
  - Stages `npm ci --ignore-scripts` in an isolated `deps-stage`, re-checks `beforeSwap` TOCTOU, swaps core directories while protecting `PROTECTED_ROOT_NAMES` (`addons`, `data`, `data.noindex`, `models`, `tts`, `backups`, `config.local.json`, etc.) with per-entry rollback, writes `.depart-install.json`, and exits with `RESTART_EXIT_CODE = 75`.
- **External Importers Add-on (`server/addons.mjs`, `addons-src/importers/*`, `scripts/build_release.mjs`)**:
  - Excluded from core release tarballs by `FORBIDDEN_PATH_RES` in `scripts/hygiene-rules.mjs` and built separately as `depart-importers-<ver>.tgz` + `.sha256`.
  - Installed on demand by host admins with mandatory 64-hex SHA-256 verification via shared `parseExpectedSha256` (`server/updater.mjs`), stale `.depart-addon-tmp-*` cleanup via `sweepStaleTempDirs`, `2 MiB` compressed / `10 MiB` unpacked caps, and `extractTarGzSafe` into updater-protected `<projectRoot>/addons/importers/`.
  - Hot-loaded via dynamic `import(?v=)` with zero server restart and zero core imports (`aidungeon.mjs`, `novelai.mjs`, `koboldai.mjs`, pure-JS `zip-reader.mjs` and `msgpack-unpack.mjs` enforcing depth `64`, collection length `50,000`, value count `500,000`, compression ratio, and `__proto__`/`prototype`/`constructor` guards). Add-ons return pure in-memory JSON; core `import-routes.mjs` enforces Try locks, `containsTryMarker`, never-overwrite naming, and `commitStoryLines`.

---

## 9. Layer 8: Frontend PWA Shell, State Store, Viewport & 5-Theme System

### 9.1 Zero-Build Composition & XSS-Safe Primitives

- `web/js/app.js` + `web/js/chrome.js` wire 21 focused ES module controllers through an explicit post-construction `deps` / `getDeps()` registry with zero bundler or build step.
- Heavy or conditional views lazy-load on demand (`world-rules-ui.js`, `setup-ui.js`, `update-ui.js`, `voice-studio-modal.js`, `voice-upload.js`, `/__gate/client.js`, `/api/addons/importers/ui.js`).
- Boot opens the remembered story in parallel with `getSettings()` without blocking on slow LLM `/models` probes.
- **`web/js/html.js`**: provides auto-escaping `html` tagged templates, `raw()` opt-in wrapper, `setHtml()`, shared `copyText(text, { isLocked, trim })` (Clipboard API + offscreen `<textarea>` fallback + pre/post-await Gate lock abort), and Safari/Firefox-safe `downloadBlob(blob, filename)` (appending `<a download>` to `document.body` before clicking and revoking the object URL cleanly).

### 9.2 Reactive Store & Account-Namespaced Persistence (`web/js/store.js`, `shared/lib/account-session.js`)

- Microtask-batched topic subscriptions (`subscribe(topics, fn, { sync })`) plus legacy 1-arg synchronous listeners.
- Monotonic `session.generation` and a single per-story `AbortController` (`session.controller`) abort every in-flight turn, sync poll, paint poll, or studio request whenever the user switches stories, opens/discards a Try, or locks Gate.
- `trySettingsOverlay` holds temporary setting tweaks in RAM during a Try; drafts and last-story pointers use account-namespaced keys (`depart_draft_v2:<handle>:<avatar>::<file>`, `depart_last_story_v2:<handle>`) and perform **zero** `localStorage` or `sessionStorage` reads/writes while `session.tryId` is active.
- 30-step undo/redo snapshot stack.

### 9.3 Self-Healing API Client (`web/js/api.js`)

- **Zero `window.fetch` monkey-patching**: every method explicitly branches on `tryId`, routing Try operations solely to `/api/relay/memory/*` and stamping `X-Depart-Try: 1` on disk routes whenever a Try is open as defense-in-depth.
- Probes `/__gate/status` before Service Worker `?fresh=` rescue so live non-idempotent `POST` requests are never accidentally replayed.
- Handles `409 { code: 'account-changed' }` via immediate session purge and reload (`/?reconnect=1`), retries once after `401` Gate unlock or `403` `reauth-required` step-up, gzips JSON `POST` bodies larger than 64 KiB, and exports the canonical incremental SSE parser `parseSseFrames` (`mode: 'block'` for `/api/events`, `mode: 'line'` for `/start` and `/stream`).

### 9.4 Responsive Layout, Focus Hygiene, Escape Stack & iOS Viewport Engine

- **Docked Desktop vs Mobile Sheets (`web/js/shortcuts.js`, `modals.js`)**:
  - `DESKTOP_DOCK_BP = 1100`: at `>= 1100px`, Story Tools and the Scene Drawer dock as a 420px right column (`#app.has-side-panel`) and Library opens as a 700px modal; below `1100px`, panels present as full-viewport sheets.
  - `createSiblingInert` blurs any focused descendant **before** setting `inert = true` (preventing stuck iOS WebKit first-responder input focus).
  - 11-level deterministic Escape key priority stack:
    `Lightbox -> Modal -> Finder -> Passage Editor -> More Menu -> Library -> Undocked Sheet -> Focused Docked Sheet -> Composer Strip/Retry -> Composer -> Unfocused Docked Sheet`.
- **Viewport & Keyboard Engine (`web/js/viewport.js`)**:
  - Publishes `--app-h`, `--app-full-h`, `--app-y`, and `--dep-dock-h` on both `:root` and `#app` so sibling overlays (`#dep_finder`, sheets, modals, lightbox, `#gateCover`) stay aligned on every viewport.
  - Compensates for the iOS standalone `black-translucent` + `viewport-fit=cover` chin gap via `readIosStandaloneScreenHeight` (`shared/lib/theme-tokens.js`) only when full-width standalone with `safeTop > 0` and keyboard closed.
  - Recovers from iOS standalone keyboard-inset freezes via a phone-only (`shortSide <= 500`, coarse pointer) calibrated fallback engaging after 280ms of zero viewport shrink, debouncing `focusout` by 100ms to prevent chip-tap bounce, and yielding in 0ms the moment real `visualViewport` resize events resume.

### 9.5 Multi-Device Sync, Privacy Veil & 5-Theme System

- **Sync (`web/js/sync.js`)**: consumes `/api/events` over a fetch `ReadableStream` (disconnecting immediately on `hidden`, `pagehide`, or Gate lock), coordinates cross-tab state via handle-scoped `BroadcastChannel('depart-sync')`, and falls back to 30s polling only when SSE is disconnected.
- **Privacy Veil (`web/js/gate-ui.js`)**: immediately raises `#gateCover` and sets `#app.inert = true` on backgrounding whenever Gate or a Try is active, coalescing `visibilitychange`/`pageshow`/`focus` wake checks with a 300ms iOS socket-reset retry.
- **5-Theme System (`shared/lib/theme-tokens.js`)**: single-source WCAG-audited token palettes for `default` (Cantos AI midnight/gold), `dark`, `grimoire`, `chronicle`, and `light` (plus `auto`), consumed identically by `web/style.css`, `web/guide.css`, `web/js/theme.js`, `web/js/docs-common.js`, `server/gate/themes.mjs`, and `server/gate/sw.js`.

---

## 10. Protected Invariants & Contributor Guardrails

Future changes must **never** weaken any of the following invariants:

### Security & Network Invariants
- **Loopback-only by default**: Depart binds strictly to loopback (`127.0.0.1`, `localhost`, `::1`); non-loopback requests are accepted only with a valid `X-Depart-Gate-Auth` HMAC from Gate.
- **No `gateProxySecret` on disk or in env**: transferred strictly over Node IPC in forked-process mode.
- **Step-up `fresh=1` reauth**: host setup changes, Remote API probes/credential edits, updater apply, and enabling `remoteTries` require both `admin` role and fresh interactive Gate verification (within 5 minutes).
- **SSRF & DNS-rebinding immunity**: never replace `createPinnedRemoteTransport` with plain `fetch()` for Remote LLM APIs; never make `api.privateHosts` editable over HTTP; never permit `3xx` redirects on Remote API calls; never weaken permanently blocked loopback/link-local/IMDS CIDRs.
- **Supply-chain integrity**: mandatory SHA-256 verification on KoboldCpp downloads, Importers add-on tarballs, and release updates; `huggingface.co`-only `x-linked-etag`; byte-0 SHA-256 re-hash on `206` resume; `extractTarGzSafe` Tar-Slip/symlink/hardlink/collision checks; `allowModelsDirBinaryScan = false` when `modelsDir` changes over HTTP.
- **Anti-malware WAV boundary**: `reconstructUploadedWav` (`server/relay/voice/presets.mjs`) and `recording` (`server/relay/voice/worker.py`) must preserve zero raw-byte bypass, Float32 decode + DC blocker + `0.87` peak normalization + 1-LSB TPDF dither + 13-field pure-Python canonical verification.

### Try Privacy Invariants
- **Fail-closed disk boundary**: `createPolicyRouter` blocks `X-Depart-Try: 1` on every storage route unless explicitly `{ allowTry: true }`; `checkStoryWrite`, `isTryArtifact`, `containsTryMarker`, and `StoryCatalog` reject Try markers unconditionally.
- **Zero browser persistence in Try**: never write Try prose, drafts, or pending-turn markers to `localStorage` or `sessionStorage`.
- **Memory zeroing & KV scrub**: zero-fill Try image buffers, turn chunks, voice staged/replay buffers on discard/evict/error/TTL; keep `try-guard.mjs` + `try-watchdog.mjs` KV-erase locking intact.
- **No external/AI leakage during Try**: Try voice attribution is strictly lexical-only; Try painting forces `forceNoRefs: true`, `stderr: 'ignore'`, redacted errors, and zero shared warm daemon state; Hybrid Tries lock `localOnly = true` at creation.

### Frontend, Codebase Hygiene & Verification Invariants
- **Zero raw unescaped HTML interpolation**: render dynamic markup via `html` / `setHtml` in `web/js/html.js`.
- **iOS WebKit stability**: always blur focused descendants before setting `inert = true`; set `navigator.audioSession.type = 'playback'` synchronously before `new AudioContext()` and await `ctx.suspend()` before restoring `'auto'`; preserve `web/style.css` `@media (max-width: 380px)` order after `@media (pointer: coarse)` and keep `web/js/help.js` per-button `querySelectorAll` wiring for test compatibility.
- **Cohesion over artificial splits**: keep `activeJob` inside `web/js/painter.js`, transactional setup closure state inside `server/routes/setup-routes.mjs`, and `addons-src/importers/` strictly free of core imports.
- **Mandatory verification commands before submitting changes**:

```bash
npm run lint           # Zero-network AST, CSS & security linter (tests/lint.mjs)
npm run test:fast      # All Node unit/integration suites + 160-passage story stress test
npm test               # Full suite including browser E2E
npm run test:devices   # 21-viewport WebKit & Chrome/Blink responsive + 5-theme matrix
npm run verify:release # Clean-clone release hygiene, license audit, lint, tests & playable smoke
```
