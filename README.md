# SkyPilot

Clean-room native **macOS 14.0+ (Sonoma, Sequoia, Tahoe 26+)** AI desktop co-pilot combining:

1. **Dual-Cursor Non-Focus-Stealing Background Automation (`SkyPilotControl`)** — independent animated AI cursor (`AgentCursorPanel`) with 600pt logarithmic movement kinematics, `0x534B5944`-tagged `CGEvent` injection preserving the user's parked physical pointer, `<15ms` `CGEventTap` physical human interruption (`input.nack`), `PeriodSubstitutionGuard`, `SecureInput` + password-manager / localized Incognito window blocklists, and non-activating `Tab` / `Esc` `ConfirmPill` high-risk gates.
2. **Real-Time Full-Duplex Voice + Screen Ink & Glass Platter Co-Pilot (`SkyPilotOverlay` + `SkyPilotApp` + `gateway`)** — `AVAudioEngine` 16kHz capture / 24kHz barge-in playback, `Accelerate/vDSP` `SpeechEnvelopeFFT` driving a 6-petal Metal `BlossomOrbView`, `ScreenCaptureKit` capture dynamically excluding SkyPilot's own cursor/ink/launcher windows, 9-pass pruned Accessibility inspector (`AXTreePruner`), smooth `CADisplayLink` Catmull-Rom ink & vector shapes, inline `[[sf:symbol.name]]` rich labels, and progressive glass callout platters (`NSGlassEffectView` on macOS 26+ with `NSVisualEffectView` fallback on macOS 14–15).

---

## Repository Structure

```text
skypilot/
├── docs/
│   ├── specs/2026-12-21-skypilot-p0-spec.md
│   └── superpowers/plans/2026-12-21-skypilot-p0-mvp.md
├── start.sh          # One-command build & launch script (Gateway + SkyPilot.app)
├── gateway/          # Node.js 24 + TypeScript Multimodal Session Gateway
│   ├── .env.example  # Multi-provider env template (Aliyun Qwen-Omni + GPT-6.2-Sol / Gemini 4)
│   ├── src/          # QwenOmniLiveAdapter + Gpt62SolCuaAdapter + Gemini4* + CausalFrameFence
│   └── test/         # Vitest unit, provider & WebSocket orchestrator test suites
└── macos/            # Swift 6.3 SwiftPM native macOS 14.0+ client (zero Xcode GUI dependency)
    ├── Package.swift
    ├── Resources/    # Info.plist (dev.skypilot.mac), SkyPilot.entitlements, BlossomOrb.metal
    ├── Sources/      # SkyPilotProtocol, SkyPilotCapture, SkyPilotControl, SkyPilotOverlay, SkyPilotApp
    ├── Tests/        # Swift Testing unit suites + live Node <-> Swift cross-process TCP E2E suite
    └── scripts/
        └── bundle-app.sh
```

---

## Quick Start

### Option A: One-Command Launch (Recommended)

1. Configure `gateway/.env` (copy from `gateway/.env.example`):
   - **Live Full-Duplex Voice + Screen Co-Pilot**: Alibaba Cloud Model Studio (`ALIYUN_API_KEY`, `ALIYUN_BASE_URL`, default model `qwen3.8-omni-flash-realtime`) *or* Google Gemini (`GEMINI_API_KEY`, `gemini-4-live`).
   - **Background Dual-Cursor CUA Engine**: OpenAI-compatible `gpt-6.2-sol` (`OPENAI_API_KEY`, `OPENAI_BASE_URL`) *or* Gemini 4 Hydrogen (`GEMINI_API_KEY`).
2. Install the gateway dependencies with Node.js 24+ and launch SkyPilot:

```bash
(cd gateway && npm install)
./start.sh
```

After packaging, open SkyPilot directly from Finder or the Dock. It starts the local gateway on `127.0.0.1` (port `8787` by default), waits for it to become healthy and connects. Quit SkyPilot or run `./start.sh --stop` to stop the gateway it started.

If upgrading from a build that installed the `dev.skypilot.gateway` LaunchAgent, unload and remove that old agent first, then run `./start.sh --rebuild` once to replace the client.

For a standalone gateway, run `./start.sh --gateway-only` and stop it with Ctrl-C. SkyPilot reuses an existing healthy gateway and leaves it running on quit. Set `SKYPILOT_GATEWAY_URL` to connect to a different endpoint or `SKYPILOT_AUTO_CONNECT=0` to skip automatic startup and connection.

### Option B: Manual Build & Start (`gateway/`)

Requires **Node.js `>= 24.0.0`**:

```bash
cd gateway
cp .env.example .env   # fill in ALIYUN_API_KEY + OPENAI_API_KEY (or GEMINI_API_KEY)
npm install
npm run build
npm start              # automatically loads gateway/.env via --env-file-if-exists=.env
```

Health check: `curl http://127.0.0.1:8787/healthz` -> `{"ok":true}`.

### 2. Build, Bundle & Launch `SkyPilot.app` (`macos/`)

Requires Node.js 24+ with the gateway dependencies installed, and Apple Command Line Tools (`Swift 6.3+`) or Xcode:

```bash
cd macos
./scripts/bundle-app.sh
./build/SkyPilot.app/Contents/MacOS/SkyPilot --self-check
open ./build/SkyPilot.app
```

The build records the Node executable, gateway directory and port in `~/Library/Application Support/SkyPilot/gateway.json`. The checkout and `gateway/.env` stay outside the app. Rerun `./start.sh` after moving the checkout, changing Node installations or changing `PORT`. With `SKYPILOT_STAGING_DIR` set, the build writes `gateway.json` beside the staged app instead.

For a persistent local signing identity, run `./start.sh --setup-signing` once before building. Choose a password for the dedicated SkyPilot keychain, enter it again in Terminal and approve code signing trust for your user. Keep the password to unlock the keychain when needed. Run `./start.sh --rebuild` to apply the identity. Setup preserves an existing signing configuration.

To use your own certificate, save its SHA-1 fingerprint on one line in `~/Library/Application Support/SkyPilot/codesign-identity`. The build checks `SKYPILOT_CODESIGN_IDENTITY`, then `DEVELOPER_ID_CERT`, then this file. With none configured, it signs ad hoc. Set `SKYPILOT_CODESIGN_IDENTITY=-` to force ad-hoc signing.

For production **Developer ID** distribution signing (before `xcrun notarytool submit`):

```bash
DEVELOPER_ID_CERT="Developer ID Application: Your Org (TEAMID)" ./scripts/bundle-app.sh
```

### Portable build for Apple Silicon

From the repository root, use the standalone macOS arm64 Node.js 24 distribution with its original `LICENSE` (tested with v24.20.0, minimum macOS 13.5). The app requires macOS 14 or later.

```bash
(cd gateway && npm ci)
./macos/scripts/bundle-app.sh --portable
```

This stages `SkyPilot.app`, `gateway.env.example` and `README.txt` in `macos/build/portable/` or the directory selected by `SKYPILOT_STAGING_DIR`. It leaves the installed app and the development gateway configuration untouched. Only the build machine needs Node.js, npm, the checkout and Swift. Use Developer ID signing and notarization for public distribution.

Before opening SkyPilot, copy `gateway.env.example` to `~/Library/Application Support/SkyPilot/gateway.env`, creating the folder if needed. Enter your own API key and restart the app after changes. Keep the completed file private. SkyPilot automatically connects on startup and can send screen content, prompts and enabled audio to the configured providers. The included gateway uses `127.0.0.1:8787`. A healthy gateway already running there keeps its own settings.

Run `./macos/scripts/test-portable.sh` to verify the signatures, move the app and exercise startup without a global Node installation. The live test skips when port 8787 is occupied.

### 3. macOS Permissions & Shortcuts

On normal startup, SkyPilot requests any missing Accessibility and Screen Recording permissions, starting with Accessibility. Choose **Request macOS Permissions…** from the SkyPilot menu bar icon to reopen the guide in **System Settings → Privacy & Security**.
- **Screen & System Audio Recording** (required for `ScreenCaptureKit` screen awareness)
- **Accessibility** (required for `CGEvent` automation, `CGEventTap` physical interruption detection, and on-demand `AXUIElement` inspection)
- **Microphone** (prompted automatically when enabling voice mode)

| Shortcut | Action |
| :--- | :--- |
| `Option + Space` | Toggle floating Glass Launcher capsule |
| `Cmd + Q` | Quit SkyPilot when it’s the active app. You can also right-click its Dock icon and choose **Quit**. |
| `Cmd + Shift + .` | Emergency Stop (releases held inputs, halts automation, flushes voice, clears annotations) |
| `Esc` (double-press `< 500ms`) | Interrupt active automation / voice and clear all desktop annotations |
| `Tab` / `Esc` (when `ConfirmPill` visible) | Approve (`Tab`) or Reject (`Esc`) high-risk desktop action |

### Single-app privacy and saved routines

Right-click the launcher orb or capsule background and choose **限定当前应用** to share only the current app's main window. System audio and app or URL launches are disabled in this mode. If the app exits, the window becomes unavailable or SkyPilot restarts, capture stays paused. Bring the desired window forward and choose **重新指定窗口**. Uncheck **限定当前应用** to resume desktop sharing.

To save a routine, bring the app forward and type a command into the launcher. Saving runs the task once with CUA. A successful run replaces any routine with the same name.

| Action | English | 中文 |
| --- | --- | --- |
| Save | `save routine prefs: click Settings then Cancel` | `保存流程 偏好：点击设置，然后点击取消` |
| Replay | `run routine prefs` | `运行流程 偏好` |

Routines support single left clicks on unique, named controls within one app. Typing, ambiguous targets and confirmations that cannot be reconstructed from a label are unsupported. Choose a non-sensitive name. The local SQLite record contains the name and each control's app bundle ID, Accessibility role and title. On replay, SkyPilot locates each control again without a model call. If a control is missing, CUA receives the current frame and that control's role and title for a single click. Safety checks still apply. User interruption, rejection or an app change stops the routine.

---

## Running Full Automated Test Suites

```bash
# 1. Gateway TypeScript typecheck, build & Vitest suite
cd gateway && npm run typecheck && npm run build && npx vitest run

# 2. macOS Swift 6 native test suite (includes live cross-process Node <-> Swift TCP WebSocket E2E test)
cd macos && swift test -Xswiftc -F -Xswiftc /Library/Developer/CommandLineTools/Library/Developer/Frameworks
```
