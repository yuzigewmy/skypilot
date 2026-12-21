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
├── gateway/          # Node.js 24 + TypeScript (@google/genai) Session Gateway
│   ├── src/          # Gemini 4 Live (v1beta) + Gemini 4 Hydrogen (computer_use) + CausalFrameFence
│   └── test/         # Vitest unit & WebSocket orchestrator test suites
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

### 1. Build & Start the Multimodal Gateway (`gateway/`)

Requires **Node.js `>= 24.0.0`** and a `GEMINI_API_KEY`:

```bash
cd gateway
npm install
npm run build
GEMINI_API_KEY="your_api_key_here" PORT=8787 npm start
```

Health check: `curl http://127.0.0.1:8787/healthz` -> `{"ok":true}`.

### 2. Build, Bundle & Launch `SkyPilot.app` (`macos/`)

Builds directly with Apple Command Line Tools (`Swift 6.3+`) or Xcode:

```bash
cd macos
./scripts/bundle-app.sh
./build/SkyPilot.app/Contents/MacOS/SkyPilot --self-check
open ./build/SkyPilot.app
```

For production **Developer ID** distribution signing (before `xcrun notarytool submit`):

```bash
DEVELOPER_ID_CERT="Developer ID Application: Your Org (TEAMID)" ./scripts/bundle-app.sh
```

### 3. macOS Permissions & Shortcuts

On first launch, grant **`SkyPilot`** (`dev.skypilot.mac`) access in **System Settings → Privacy & Security**:
- **Screen & System Audio Recording** (required for `ScreenCaptureKit` screen awareness)
- **Accessibility** (required for `CGEvent` automation, `CGEventTap` physical interruption detection, and on-demand `AXUIElement` inspection)
- **Microphone** (prompted automatically when enabling voice mode)

| Shortcut | Action |
| :--- | :--- |
| `Option + Space` | Toggle floating Glass Launcher capsule |
| `Cmd + Shift + .` | Emergency Stop (releases held inputs, halts automation, flushes voice, clears annotations) |
| `Esc` (double-press `< 500ms`) | Interrupt active automation / voice and clear all desktop annotations |
| `Tab` / `Esc` (when `ConfirmPill` visible) | Approve (`Tab`) or Reject (`Esc`) high-risk desktop action |

---

## Running Full Automated Test Suites

```bash
# 1. Gateway TypeScript typecheck, build & Vitest suite
cd gateway && npm run typecheck && npm run build && npx vitest run

# 2. macOS Swift 6 native test suite (includes live cross-process Node <-> Swift TCP WebSocket E2E test)
cd macos && swift test -Xswiftc -F -Xswiftc /Library/Developer/CommandLineTools/Library/Developer/Frameworks
```
