# SkyPilot (Clean-Room Skydive) P0 Architecture & Protocol Specification

- **Date:** 2026-12-21
- **Product Codename:** `SkyPilot` (`SkyPilot.app`, Bundle ID `dev.skypilot.mac` — isolated from `/Users/kerinol/.codex/skydive/Skydive.app` `com.openai.sky.dive` to prevent macOS TCC Screen Recording / Accessibility collision)
- **Target OS & Distribution:** macOS 14.0+ (Sonoma, Sequoia, Tahoe 26+) standalone Developer ID `.app` bundle (non-sandboxed main executable + Hardened Runtime)
- **Build Toolchain:** Swift 6.3+ Swift Package Manager (`swift build` / `swift test` without requiring full Xcode.app) + `scripts/bundle-app.sh` + Node.js `v24+` TypeScript (`@google/genai >= 3.8.0`)
- **Commercial AI Stack:** Google Gemini API (`v1beta` `gemini-4-live` for full-duplex voice, proactive screen awareness, and non-blocking co-pilot ink/platter tools + `v1` `gemini-4-hydrogen` `computer_use` for `0..1000` normalized GUI grounding) behind a pluggable provider interface

---

## 1. P0 Product Scope ("Dual-Core MVP")

P0 delivers **both** signature capabilities in one cohesive runtime:

1. **Dual-Cursor Non-Focus-Stealing Desktop Automation (双光标不抢焦点后台代操作)**
   - Renders an independent animated AI cursor (`AgentCursorPanel`) on a click-through `.nonactivatingPanel` using 600pt-calibrated logarithmic movement timing, directional angle tilt, and `TapBurst` click ripples.
   - Leaves the user's physical pointer parked and preserves the user's active typing focus whenever operating on unfocused targets or via quick atomic pointer warp/restore, tagging all synthetic `CGEvent`s with `eventSourceUserData = 0x534B5944` (`"SKYD"`).
   - Monitors physical human keyboard/mouse input via `CGEventTap`: any human touch triggers an immediate `< 15ms` interruption (`input.nack`), releases all AI-held keys/mouse buttons, enforces configurable quiet periods (`pointer: 600ms`, `keyboard: 800ms`, `click: 1000ms`), and discards any in-flight commands tied to pre-interruption frames.
   - Enforces safety guardrails: `PeriodSubstitutionGuard` (temporarily disables double-space-to-period during fast synthetic typing), `SecureInputDetector` (`IsSecureEventInputEnabled`), password-manager & localized private-browsing window blocklist, and an interactive `ConfirmPill` (`Tab` to approve, `Esc` to cancel) for high-risk actions.

2. **Real-Time Voice + Screen Ink & Glass Platter Co-Pilot (实时语音 + 屏幕画圈/玻璃卡片教学领航)**
   - Full-duplex voice session: `AVAudioEngine` captures 16kHz 16-bit mono PCM, computes real-time FFT speech envelope to drive a Metal-rendered `BlossomOrbView` inside the floating Glass Launcher, and plays 24kHz 16-bit mono PCM model audio with instant queue flush on user barge-in (`interrupted: true`).
   - Full-screen transparent click-through `DesktopAnnotationOverlay` excluded from `ScreenCaptureKit` (`SCContentFilter(display:excludingApplications:exceptingWindows:)` excluding overlay & AI cursor windows so model drawings never pollute subsequent screen captures):
     - **Glass Platters (`platter`)**: Translucent floating callout cards using native `NSGlassEffectView` on `#available(macOS 26.0, *)` and `NSVisualEffectView(.hudWindow)` + Metal rim highlight shader fallback on macOS 14–15.
     - **Rich Labels (`label`)**: 11 typography styles + inline `[[sf:symbol.name]]` native SF Symbol attachments.
     - **Smooth Vector & Raster Ink (`ink`, `shape`)**: `CADisplayLink`-interpolated Catmull-Rom / cubic Bezier strokes (`pen`, `highlighter`, `eraser`, `circle`, `box`, `arrow`, `polyline`) with click-to-dismiss hit regions.

---

## 2. System Topology & Subsystem Decomposition

```
skypilot/
├── gateway/                  # Subsystem 1: Node.js 24 + TypeScript Session Gateway
│   ├── package.json          # @google/genai ^3.8.0, ws, zod, vitest
│   ├── tsconfig.json
│   ├── src/
│   │   ├── protocol.ts       # Client <-> Gateway JSON/Binary wire schemas (Zod)
│   │   ├── frame-fence.ts    # Monotonic frameId / captureNtpMs & NACK causal gate
│   │   ├── tools.ts          # NON_BLOCKING Live tools (ink, platter, inspect, delegate_cua)
│   │   ├── cua-runner.ts     # gemini-4-hydrogen computer_use loop + safety classifier
│   │   ├── live-session.ts   # gemini-4-live (v1beta, thinkingLevel: "low") bridge
│   │   └── server.ts         # Local/Cloud WS server (/v1/session + /healthz)
│   └── test/
└── macos/                    # Subsystem 2: macOS 14.0+ Native App (Swift 6.3 SwiftPM)
    ├── Package.swift         # platforms: [.macOS(.v14)]
    ├── Resources/
    │   ├── Info.plist
    │   ├── SkyPilot.entitlements
    │   └── BlossomOrb.metal
    ├── Sources/
    │   ├── SkyPilotProtocol/ # Codable wire events, 0..1000 coordinate mapping, FrameFence
    │   ├── SkyPilotCapture/  # ScreenCaptureKit self-excluding stream + AX 9-pass pruner
    │   ├── SkyPilotControl/  # Logarithmic kinematics, CGEvent tagger, CGEventTap NACK, Guards
    │   ├── SkyPilotOverlay/  # CADisplayLink smooth Ink, Shapes, SF Labels, Glass Platter
    │   └── SkyPilotApp/      # CarbonHotKey, Progressive Glass Launcher, Audio/FFT, SessionCoordinator
    ├── Tests/
    └── scripts/
        └── bundle-app.sh     # Builds release binary, bundles SkyPilot.app, ad-hoc or Developer ID codesigns
```

---

## 3. Client <-> Gateway Wire Protocol (`/v1/session` over WebSocket)

All coordinates crossing the wire use **normalized `0..1000` integer space (`NormalizedPoint { x: 0...1000, y: 0...1000 }`)** relative to the active captured display frame. This matches Gemini 4 `computer_use` natively and eliminates Retina (2x) vs 1x DPI mismatch between client and cloud.

### 3.1 Client -> Gateway Messages (`ClientEnvelope`)
- `session.start`: `{ type: "session.start", sessionId: string, display: { id: number, widthPoints: number, heightPoints: number, scaleFactor: number }, customInstructions?: string, voiceName?: string }`
- `media.audio`: `{ type: "media.audio", pcm16Base64: string, sampleRate: 16000 }`
- `media.audio_end`: `{ type: "media.audio_end" }`
- `media.frame`: `{ type: "media.frame", frameId: number, captureNtpMs: number, displayGeneration: number, widthPx: number, heightPx: number, jpegBase64: string }`
- `input.text`: `{ type: "input.text", text: string }`
- `input.nack`: `{ type: "input.nack", revision: number, scope: "pointer" | "keyboard" | "click" | "escape", observedAtNtpMs: number, latestValidFrameId: number }`
- `command.result`: `{ type: "command.result", commandId: string, status: "ok" | "skipped_stale" | "blocked_safety" | "cancelled_by_user" | "error", detail?: string, axSnapshot?: string }`
- `confirm.decision`: `{ type: "confirm.decision", confirmId: string, approved: boolean }`

### 3.2 Gateway -> Client Messages (`ServerEnvelope`)
- `session.ready`: `{ type: "session.ready", sessionId: string, modelLive: string, modelCua: string }`
- `voice.audio`: `{ type: "voice.audio", pcm24Base64: string }`
- `voice.transcript`: `{ type: "voice.transcript", role: "user" | "assistant", text: string, final: boolean }`
- `voice.interrupted`: `{ type: "voice.interrupted" }`
- `session.status`: `{ type: "session.status", interactionStatus: "IN_PROGRESS" | "IDLE", activeTask?: string }`
- `command.dispatch`:
  ```json
  {
    "type": "command.dispatch",
    "commandId": "cmd_01",
    "basisFrameId": 42,
    "basisCaptureNtpMs": 1797916161000,
    "op": "begin | delta | ready | cancelled",
    "action": {
      "kind": "move | click | double_click | right_click | drag | scroll | type | hotkey | wait | inspect | confirm | ink | shape | platter | label | clear_annotations",
      "...": "kind-specific typed payload"
    }
  }
  ```

---

## 4. Critical Algorithms & Safety Invariants

1. **Frame Causal Fence (`FrameFence`)**:
   - Client increments `displayGeneration` whenever the active display or resolution changes, and increments `interruptionRevision` + `minimumValidFrameId` on every `input.nack`.
   - Every mutating `command.dispatch` (`click`, `double_click`, `right_click`, `drag`, `scroll`, `type`, `hotkey`) MUST carry `basisFrameId >= minimumValidFrameId`. Otherwise, client and gateway reject it with `status: "skipped_stale"` and require a fresh post-interruption frame before acting.
   - Pure co-pilot visual clear (`clear_annotations`) and `inspect` are exempt from stale-frame rejection.

2. **600pt Logarithmic Pointer Kinematics**:
   - Given Euclidean distance $d$ in desktop points and preset rate $R$ (`deliberate = 450 pt/s`, `balanced = 900 pt/s`, `fast = ∞`):
     $$T(d) = \begin{cases} 0 & \text{if preset = fast or } d < 2 \\ \frac{600}{R} \cdot \frac{\ln(1 + d / 60)}{\ln(1 + 600 / 60)} & \text{otherwise} \end{cases}$$
   - Sampled at 120Hz via smoothstep $s(u) = 3u^2 - 2u^3$ ($u \in [0, 1]$) to drive `AgentCursorPanel`.

3. **Self-Synthetic vs Physical Event Discrimination**:
   - All `CGEvent` objects posted by `SkyPilotControl` set field `.eventSourceUserData` (`CGEventField.eventSourceUserData`) to `0x534B5944` (`"SKYD"`).
   - `PhysicalInputMonitor`'s `CGEventTap` checks `event.getIntegerValueField(.eventSourceUserData) == 0x534B5944`: if true, pass through without triggering `UserInputInterruption`; if false (genuine physical user input), trigger immediate release + `input.nack`.

4. **Sensitive Context Protection**:
   - Before executing any `type`, `hotkey`, or `click` action, `SafetyGuard` checks:
     1. `IsSecureEventInputEnabled()` -> blocks keyboard injection with `blocked_safety` (`"macOS Secure Input is active"`).
     2. Frontmost or target window owner bundle ID in `blockedBundleIDs` (`com.1password.1password`, `com.bitwarden.desktop`, `com.apple.keychainaccess`, `com.apple.Passwords`, `com.apple.SecurityAgent`, `com.lastpass.LastPass`, `com.dashlane.dashlanephonefinal`, `me.proton.pass.electron`) -> blocks automation (`blocked_safety`).
     3. Target window title matching private/incognito markers (`Private Browsing`, `Incognito`, `InPrivate`, `隱私瀏覽模式`, `无痕`, `隐私浏览`, `シークレット モード`, `Navigation privée`) -> blocks frame upload / automation on that window unless explicitly overridden by user setting.

5. **Gemini 4 Live API Compliance Rules**:
   - Gateway initializes `GoogleGenAI` with `{ httpOptions: { apiVersion: "v1beta" } }` for `gemini-4-live` (`thinkingConfig: { thinkingLevel: "low" }`, `responseModalities: ["AUDIO"]`, `proactivity: { proactiveVideo: true }`, all Live `functionDeclarations` explicitly marked `behavior: "NON_BLOCKING"`, lifecycle tracked via `serverContent.interactionStatus` `"IN_PROGRESS" | "IDLE"`, and clean disconnect before 120s idle timeout).
   - Gateway initializes a standard `v1` `GoogleGenAI` client for `gemini-4-hydrogen` `interactions.create` with `tools: [{ type: "computer_use", environment: "browser" | "desktop", enable_prompt_injection_detection: true }]` (with graceful fallback to custom structured CUA function declarations if desktop environment flag varies by tier).
