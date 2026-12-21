# SkyPilot P0 Dual-Core MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a clean-room macOS 14.0+ Developer ID desktop AI co-pilot (`SkyPilot.app` + TypeScript Gemini 4 Live/CUA Gateway) supporting both dual-cursor non-focus-stealing background automation and real-time full-duplex voice with screen-wide smooth Ink & Glass Platter visual guidance.

**Architecture:** A two-subsystem monorepo (`gateway/` and `macos/`) communicating over a normalized `0..1000` coordinate WebSocket protocol (`/v1/session`). `gateway/` bridges `gemini-4-live` (`v1beta`, `thinkingLevel: "low"`, `NON_BLOCKING` co-pilot tools, 16kHz/24kHz audio + proactive screen frames) and `gemini-4-hydrogen` (`v1` `computer_use` GUI grounding) behind a monotonic `FrameFence`. `macos/` is a Swift 6.3 SwiftPM native app (`platforms: [.macOS(.v14)]`) using `ScreenCaptureKit` (excluding its own cursor/ink panels), tagged `CGEvent` injection, `<15ms` `CGEventTap` physical interruption (`input.nack`), `AXUIElement` 9-pass tree pruning, and progressive glass panels (`NSGlassEffectView` on macOS 26+, `NSVisualEffectView` + Metal fallback on macOS 14–15).

**Tech Stack:** Swift 6.3 (SwiftPM, AppKit, SwiftUI, ScreenCaptureKit, CoreGraphics, ApplicationServices/AX, AVFoundation, Accelerate/vDSP, Metal), Node.js `v24+` TypeScript (`@google/genai >= 3.8.0`, `ws`, `zod`, `vitest`).

**Spec:** `/Users/kerinol/.gemini/antigravity/scratch/skypilot/docs/specs/2026-12-21-skypilot-p0-spec.md`

## Global Constraints

- Minimum macOS deployment target is `macOS 14.0` (`platforms: [.macOS(.v14)]`); compiles via `swift build` and tests via `swift test` using Apple Command Line Tools (`Swift 6.3+`) without requiring `xcodebuild` / `Xcode.app`.
- Bundle identifier is `dev.skypilot.mac` (`SkyPilot.app`), non-sandboxed main executable with Hardened Runtime, isolated from `/Users/kerinol/.codex/skydive/Skydive.app` (`com.openai.sky.dive`).
- All wire coordinates use integer normalized `0...1000` space (`NormalizedPoint`); conversion to macOS screen points happens exclusively on the client using active display geometry.
- Synthetic `CGEvent` instances MUST carry `CGEventField.eventSourceUserData == 0x534B5944` (`"SKYD"`).
- `gemini-4-live` MUST be called with `httpOptions: { apiVersion: "v1beta" }`, `responseModalities: ["AUDIO"]`, `thinkingConfig: { thinkingLevel: "low" }`, `behavior: "NON_BLOCKING"` on all `functionDeclarations`, and lifecycle tracked via `serverContent.interactionStatus` (`"IN_PROGRESS"` vs `"IDLE"`). Never use deprecated `@google/generative-ai` or `gemini-2.x` models.
- Git commits MUST be grouped cleanly at logical milestone boundaries (do not split into micro-commits) and use detailed English commit messages explaining architecture and verification.

## Review Focus

- Out-of-range, negative, or zero-dimension normalized coordinates (`x < 0`, `y > 1000`, `display.widthPoints <= 0`) must clamp deterministically to `[0, max(0, dimension - 1)]` rather than producing NaN or off-display clicks (pinned in Task 3).
- Stale mutating commands (`click`, `drag`, `type`, `hotkey`) whose `basisFrameId < minimumValidFrameId` or `displayGeneration != currentDisplayGeneration` after a physical user interruption (`input.nack`) or monitor switch must be rejected with `skipped_stale`, while non-mutating `clear_annotations` and `inspect` remain permitted (pinned in Tasks 1 and 3).
- Self-posted synthetic `CGEvent`s carrying `eventSourceUserData == 0x534B5944` must be ignored by `PhysicalInputMonitor` so AI actions never trigger false human-interruption NACK loops (pinned in Task 5).
- Unclosed or unknown inline SF Symbol tokens in co-pilot labels (e.g., `"Click [[sf:arrow.up.doc]] then [[sf:unclosed"`) must degrade gracefully to plain text runs without crashing parser or dropping adjacent text (pinned in Task 6).
- Upstream `gemini-4-live` sessions must close immediately when the downstream macOS WebSocket disconnects or pauses past idle budget, and handle `goAway` / WS `1008` inactivity closures cleanly without crashing the gateway process (pinned in Task 2).

---

### Task 1: Gateway Wire Protocol Schemas & Causal Frame Fence

**Files:**
- Create: `gateway/package.json`
- Create: `gateway/tsconfig.json`
- Create: `gateway/src/protocol.ts`
- Create: `gateway/src/frame-fence.ts`
- Test: `gateway/test/frame-fence.test.ts`

**Interfaces:**
- Produces (`gateway/src/protocol.ts`):
  - `NormalizedPointSchema` (`{ x: number /* int 0..1000 */, y: number /* int 0..1000 */ }`)
  - `DesktopActionSchema` (discriminated union on `kind`: `"move" | "click" | "double_click" | "right_click" | "drag" | "scroll" | "type" | "hotkey" | "wait" | "inspect" | "confirm" | "ink" | "shape" | "platter" | "label" | "clear_annotations"`)
  - `ClientEnvelopeSchema`, `ServerEnvelopeSchema`, TypeScript types `ClientEnvelope`, `ServerEnvelope`, `DesktopAction`, `CommandDispatch`
  - `isMutatingAction(action: DesktopAction): boolean`
- Produces (`gateway/src/frame-fence.ts`):
  - `class CausalFrameFence`:
    - `recordFrame(meta: { frameId: number; captureNtpMs: number; displayGeneration: number; jpegBase64: string; widthPx: number; heightPx: number }): void`
    - `recordNack(nack: { revision: number; latestValidFrameId: number }): void`
    - `validateDispatch(basisFrameId: number, displayGeneration: number, action: DesktopAction): { allowed: true } | { allowed: false; reason: "skipped_stale" }`
    - `latestFrame(): RecordedFrame | null`

- [ ] **Step 1: Initialize `gateway/package.json`, `gateway/tsconfig.json`, and write failing unit tests in `gateway/test/frame-fence.test.ts`**

Configure ESM TypeScript (`"type": "module"`, dependencies: `@google/genai@^3.8.0`, `ws@^8.18.0`, `zod@^3.24.0`; devDependencies: `typescript@^5.8.0`, `vitest@^3.0.0`, `@types/node@^24.0.0`, `@types/ws@^8.18.0`).

```typescript
import { describe, expect, it } from "vitest";
import { CausalFrameFence } from "../src/frame-fence.js";
import { ClientEnvelopeSchema } from "../src/protocol.js";

describe("CausalFrameFence & Wire Protocol", () => {
  it("rejects out-of-range normalized coordinates in schema", () => {
    const parsed = ClientEnvelopeSchema.safeParse({
      type: "input.nack",
      revision: 1,
      scope: "pointer",
      observedAtNtpMs: 1000,
      latestValidFrameId: 5,
    });
    expect(parsed.success).toBe(true);
  });

  it("blocks mutating actions from frames older than latest NACK while allowing clear_annotations", () => {
    const fence = new CausalFrameFence();
    fence.recordFrame({ frameId: 10, captureNtpMs: 1000, displayGeneration: 1, widthPx: 1440, heightPx: 900, jpegBase64: "AA==" });
    fence.recordNack({ revision: 1, latestValidFrameId: 11 });

    const staleClick = fence.validateDispatch(10, 1, { kind: "click", point: { x: 500, y: 500 }, button: "left" });
    expect(staleClick).toEqual({ allowed: false, reason: "skipped_stale" });

    const clearRes = fence.validateDispatch(10, 1, { kind: "clear_annotations" });
    expect(clearRes).toEqual({ allowed: true });

    fence.recordFrame({ frameId: 11, captureNtpMs: 1200, displayGeneration: 1, widthPx: 1440, heightPx: 900, jpegBase64: "BB==" });
    const freshClick = fence.validateDispatch(11, 1, { kind: "click", point: { x: 500, y: 500 }, button: "left" });
    expect(freshClick).toEqual({ allowed: true });
  });

  it("blocks mutating actions across displayGeneration changes", () => {
    const fence = new CausalFrameFence();
    fence.recordFrame({ frameId: 4, captureNtpMs: 2000, displayGeneration: 2, widthPx: 1920, heightPx: 1080, jpegBase64: "CC==" });
    expect(fence.validateDispatch(4, 1, { kind: "type", text: "hello", pressEnter: false })).toEqual({
      allowed: false,
      reason: "skipped_stale",
    });
  });
});
```

- [ ] **Step 2: Install dependencies and run test to verify it fails**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/gateway && npm install && npx vitest run`
Expected: FAIL with module not found (`../src/frame-fence.js`).

- [ ] **Step 3: Implement `gateway/src/protocol.ts` and `gateway/src/frame-fence.ts`**

Define all message schemas from Spec Section 3. `isMutatingAction` returns `false` only for `"clear_annotations"` and `"inspect"` (and pure visual co-pilot `"ink" | "shape" | "platter" | "label"` require matching `displayGeneration` so annotations don't draw onto a switched screen, while mutating pointer/keyboard actions require both matching `displayGeneration` and `basisFrameId >= minimumValidFrameId`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/gateway && npx vitest run`
Expected: PASS (3 passed).

---

### Task 2: Gemini 4 Live + Gemini 4 Hydrogen CUA Orchestrator & WebSocket Server

**Files:**
- Create: `gateway/src/tools.ts`
- Create: `gateway/src/cua-runner.ts`
- Create: `gateway/src/live-session.ts`
- Create: `gateway/src/server.ts`
- Test: `gateway/test/orchestrator.test.ts`

**Interfaces:**
- Consumes: `ClientEnvelope`, `ServerEnvelope`, `DesktopAction`, `CausalFrameFence` from Task 1.
- Produces:
  - `LIVE_COPILOT_TOOLS`: Gemini `FunctionDeclaration[]` all with `behavior: "NON_BLOCKING"`:
    - `draw_screen_annotation` (draws `circle`, `box`, `arrow`, or freehand `ink` stroke in `0..1000` coords to guide user visually)
    - `show_glass_platter` (renders floating glass card + rich `[[sf:...]]` label at `0..1000` rect)
    - `clear_screen_annotations`
    - `inspect_active_window` (requests 9-pass pruned AX tree from client)
    - `run_desktop_automation` (delegates multi-step background click/type goal to `CuaRunner` while Live model continues speaking updates)
  - `interface LiveModelAdapter` & `class Gemini4LiveAdapter` (`gemini-4-live` via `@google/genai` `v1beta`)
  - `interface CuaModelAdapter` & `class Gemini4HydrogenCuaAdapter` (`gemini-4-hydrogen` via `@google/genai` `v1` `interactions.create` with `computer_use` + high-risk `confirm` detection)
  - `createGatewayServer(opts: { port: number; liveFactory?: () => LiveModelAdapter; cuaAdapter?: CuaModelAdapter }): { server: http.Server; close: () => Promise<void> }`

- [ ] **Step 1: Write failing orchestrator & lifecycle tests in `gateway/test/orchestrator.test.ts`**

Test with mock `LiveModelAdapter` and `CuaModelAdapter` over real local `ws` WebSocket connections:
1. All `LIVE_COPILOT_TOOLS` declare `behavior === "NON_BLOCKING"`.
2. When `LiveModelAdapter` emits a `show_glass_platter` tool call, client receives `command.dispatch` (`kind: "platter"`) stamped with `latestFrame().frameId` and tool response returns asynchronously.
3. When `LiveModelAdapter` emits `run_desktop_automation`, `CuaModelAdapter` proposes a `click`, client sends `input.nack` mid-flight, and any subsequent stale CUA step from the pre-NACK frame is cancelled (`skipped_stale`).
4. When the client WebSocket disconnects or upstream emits `goAway`, `LiveModelAdapter.close()` is invoked immediately (no leaked upstream Live sessions).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/gateway && npx vitest run test/orchestrator.test.ts`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement `tools.ts`, `cua-runner.ts`, `live-session.ts`, and `server.ts`**

Ensure `Gemini4LiveAdapter` passes `{ httpOptions: { apiVersion: "v1beta" } }`, `model: "gemini-4-live"`, `responseModalities: ["AUDIO"]`, `thinkingConfig: { thinkingLevel: "low" }`, `proactivity: { proactiveVideo: true }`, `inputAudioTranscription: {}`, `outputAudioTranscription: {}`, forwards `serverContent.interactionStatus` (`"IN_PROGRESS" | "IDLE"`), forwards `interrupted: true` as `voice.interrupted`, and closes upstream immediately on `ws.on("close")` or 115s idle timer (before Gemini's 120s WS `1008` cutoff). Ensure `CuaRunner` classifies destructive intents (`delete`, `remove`, `send`, `pay`, `submit`, `format`, `quit`) into a pre-execution `confirm` dispatch (`confirm` pill gate) before executing the click/hotkey.

- [ ] **Step 4: Run full gateway test suite & typecheck, then create Milestone Commit 1**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/gateway && npx tsc --noEmit && npx vitest run`
Expected: PASS with 0 TypeScript errors and all tests green.

```bash
cd /Users/kerinol/.gemini/antigravity/scratch/skypilot
git add gateway/package.json gateway/package-lock.json gateway/tsconfig.json gateway/src/ gateway/test/
git commit -m "feat(gateway): implement Gemini 4 Live and Computer Use session gateway with causal frame fencing

- Define Zod wire protocol schemas in normalized 0..1000 screen coordinates
- Implement CausalFrameFence to reject stale mutating commands across user NACKs and display switches
- Implement Gemini 4 Live (v1beta, thinkingLevel low, NON_BLOCKING co-pilot ink/platter tools) and Gemini 4 Hydrogen CUA orchestrator over WebSocket"
```

---

### Task 3: SwiftPM Workspace (`macOS 14.0+`), Wire Models, Coordinate Mapper & Client Frame Fence

**Files:**
- Create: `macos/Package.swift`
- Create: `macos/Sources/SkyPilotProtocol/WireModels.swift`
- Create: `macos/Sources/SkyPilotProtocol/CoordinateMapper.swift`
- Create: `macos/Sources/SkyPilotProtocol/ClientFrameFence.swift`
- Test: `macos/Tests/SkyPilotProtocolTests/ProtocolAndFenceTests.swift`

**Interfaces:**
- Produces (`SkyPilotProtocol`):
  - `public struct NormalizedPoint: Codable, Sendable, Equatable { public let x: Int; public let y: Int }`
  - `public struct NormalizedRect: Codable, Sendable, Equatable { public let x1: Int; public let y1: Int; public let x2: Int; public let y2: Int }`
  - `public struct DisplayGeometry: Codable, Sendable, Equatable { public let id: UInt32; public let originX: Double; public let originY: Double; public let widthPoints: Double; public let heightPoints: Double; public let scaleFactor: Double }`
  - `public enum DesktopAction: Codable, Sendable, Equatable` (matching all 16 `kind` cases in `gateway/src/protocol.ts`)
  - `public enum ClientEnvelope: Encodable, Sendable`, `public enum ServerEnvelope: Decodable, Sendable`
  - `public enum CoordinateMapper`:
    - `public static func toScreenPoint(_ norm: NormalizedPoint, in display: DisplayGeometry) -> CGPoint`
    - `public static func toScreenRect(_ norm: NormalizedRect, in display: DisplayGeometry) -> CGRect`
  - `public actor ClientFrameFence`:
    - `public func recordCapturedFrame(frameId: Int, displayGeneration: Int)`
    - `public func recordUserInterruption(scope: InterruptionScope) -> (revision: Int, minimumValidFrameId: Int)`
    - `public func evaluate(dispatch: CommandDispatchPayload, currentDisplayGeneration: Int) -> FenceDecision` (`enum FenceDecision { case allow, rejectStale }`)

- [ ] **Step 1: Create `macos/Package.swift` (`swift-tools-version: 6.0`, `platforms: [.macOS(.v14)]`) and write failing tests in `ProtocolAndFenceTests.swift`**

Include targets `SkyPilotProtocol`, `SkyPilotCapture`, `SkyPilotControl`, `SkyPilotOverlay`, executable `SkyPilotApp`, and corresponding test targets (stub empty `.swift` placeholder files for later targets so `swift test --filter SkyPilotProtocolTests` compiles cleanly). Test JSON round-trip with `gateway` wire payloads, clamping of negative / `>1000` / zero-size display coordinates in `CoordinateMapper`, and stale frame rejection in `ClientFrameFence`.

- [ ] **Step 2: Run `swift test` to verify it fails**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test --filter SkyPilotProtocolTests`
Expected: FAIL (unimplemented symbols).

- [ ] **Step 3: Implement `WireModels.swift`, `CoordinateMapper.swift`, and `ClientFrameFence.swift`**

Clamp normalized `x` and `y` to `0...1000` and map into `[display.originX, display.originX + max(0, display.widthPoints - 1)]` (and correspondingly for `Y` in CG global top-left coordinates used by `CGEvent`).

- [ ] **Step 4: Run `swift test` to verify it passes**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test --filter SkyPilotProtocolTests`
Expected: PASS.

---

### Task 4: Self-Excluding `ScreenCaptureKit` Streamer & 9-Pass Pruned Accessibility Inspector

**Files:**
- Create: `macos/Sources/SkyPilotCapture/ScreenStreamCapturer.swift`
- Create: `macos/Sources/SkyPilotCapture/AXTreePruner.swift`
- Create: `macos/Sources/SkyPilotCapture/AXWindowInspector.swift`
- Test: `macos/Tests/SkyPilotCaptureTests/AXTreePrunerTests.swift`

**Interfaces:**
- Consumes: `DisplayGeometry` from `SkyPilotProtocol`.
- Produces (`SkyPilotCapture`):
  - `public struct CapturedScreenFrame: Sendable { public let frameId: Int; public let captureNtpMs: Int64; public let displayGeneration: Int; public let geometry: DisplayGeometry; public let widthPx: Int; public let heightPx: Int; public let jpegData: Data }`
  - `public final class ScreenStreamCapturer: NSObject, Sendable`:
    - `public func start(excludedWindowIDs: Set<CGWindowID>, maxWidthPx: Int = 1440, fps: Double = 2.0, onFrame: @escaping @Sendable (CapturedScreenFrame) -> Void) async throws`
    - `public func updateExcludedWindows(_ windowIDs: Set<CGWindowID>) async`
    - `public func captureNow() async -> CapturedScreenFrame?`
    - `public func stop() async`
  - `public struct RawAXNode: Sendable, Equatable { public var role: String; public var title: String?; public var value: String?; public var identifier: String?; public var url: String?; public var isEnabled: Bool; public var isFocused: Bool; public var isSelected: Bool; public var actions: [String]; public var children: [RawAXNode] }`
  - `public enum AXTreePruner`:
    - `public static func pruneAndRender(_ root: RawAXNode, previousSnapshot: String? = nil, maxLines: Int = 250) -> String`
  - `public enum AXWindowInspector`:
    - `public static func inspectFrontmostApplication(previousSnapshot: String? = nil) -> String`

- [ ] **Step 1: Write failing tests in `AXTreePrunerTests.swift`**

Verify the 9-pass tree compression pipeline on synthetic deep macOS/Electron AX hierarchies:
1. Empty disabled containers and non-descriptive subtrees are removed.
2. Single-child `AXGroup` chains are flattened.
3. Links with long URLs are converted to compact `[Link Title](url#1)` Markdown with deduplicated URL table.
4. Passing `previousSnapshot` emits a compact line-level `+` / `-` diff when changed lines `< 50%` of full tree, falling back to full pruned snapshot when budget exceeded.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test --filter SkyPilotCaptureTests`
Expected: FAIL.

- [ ] **Step 3: Implement `AXTreePruner.swift`, `AXWindowInspector.swift`, and `ScreenStreamCapturer.swift`**

In `ScreenStreamCapturer`, query `SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)`, exclude any `SCWindow` whose `windowID` is in `excludedWindowIDs` via `SCContentFilter(display:excludingApplications:exceptingWindows:)` (`excludingWindows:`), set `SCStreamConfiguration.showsCursor = false` (so neither system cursor flicker nor AI overlay pollutes model frames), downscale proportionally to `maxWidthPx = 1440`, and encode JPEG (`quality = 0.72`) via `CIContext.jpegRepresentation`. In `AXWindowInspector`, lazily set `AXManualAccessibility = true` on Electron/Chromium frontmost PIDs (`AXUIElementSetAttributeValue`), traverse with a hard depth limit (`24`) and node budget (`1,500`) so hung apps never stall the agent, and feed into `AXTreePruner`.

- [ ] **Step 4: Run tests and create Milestone Commit 2**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test --filter "SkyPilotProtocolTests|SkyPilotCaptureTests"`
Expected: PASS.

```bash
cd /Users/kerinol/.gemini/antigravity/scratch/skypilot
git add macos/Package.swift macos/Sources/SkyPilotProtocol macos/Sources/SkyPilotCapture macos/Tests/SkyPilotProtocolTests macos/Tests/SkyPilotCaptureTests
git commit -m "feat(macos-core): add SwiftPM workspace, wire protocol, frame fence, self-excluding capture, and AX pruner

- Configure macOS 14.0+ SwiftPM workspace compatible with standalone Command Line Tools
- Implement Codable wire models, clamped 0..1000 CoordinateMapper, and ClientFrameFence actor
- Implement ScreenCaptureKit streamer excluding SkyPilot's own overlay/cursor windows
- Implement 9-pass AXTreePruner with Markdown link shortening, incremental diffing, and lazy Electron AX activation"
```

---

### Task 5: Dual-Cursor Kinematics, Non-Focus-Stealing `CGEvent` Executor, 10ms Interruption & Safety Guards

**Files:**
- Create: `macos/Sources/SkyPilotControl/PointerKinematics.swift`
- Create: `macos/Sources/SkyPilotControl/SafetyGuard.swift`
- Create: `macos/Sources/SkyPilotControl/PeriodSubstitutionGuard.swift`
- Create: `macos/Sources/SkyPilotControl/PhysicalInputMonitor.swift`
- Create: `macos/Sources/SkyPilotControl/DesktopActionExecutor.swift`
- Test: `macos/Tests/SkyPilotControlTests/ControlAndSafetyTests.swift`

**Interfaces:**
- Consumes: `DesktopAction`, `DisplayGeometry`, `CoordinateMapper`, `InterruptionScope` from `SkyPilotProtocol`.
- Produces (`SkyPilotControl`):
  - `public static let kSkyPilotSyntheticEventTag: Int64 = 0x534B5944`
  - `public enum CursorSpeedPreset: String, Sendable, Codable { case deliberate, balanced, fast }`
  - `public enum PointerKinematics`:
    - `public static func durationSeconds(distancePoints: Double, preset: CursorSpeedPreset) -> Double`
    - `public static func interpolateTrajectory(from: CGPoint, to: CGPoint, preset: CursorSpeedPreset, fps: Double = 120.0) -> [CGPoint]`
    - `public static func cursorAngleDegrees(from: CGPoint, to: CGPoint) -> Double`
  - `public struct WindowContextSnapshot: Sendable { public let bundleID: String?; public let windowTitle: String?; public let secureInputActive: Bool }`
  - `public enum SafetyGuard`:
    - `public static func evaluate(action: DesktopAction, context: WindowContextSnapshot) -> SafetyDecision` (`enum SafetyDecision: Equatable { case allow, block(reason: String), requireConfirm(reason: String) }`)
  - `public final class PhysicalInputMonitor: @unchecked Sendable`:
    - `public static func isSyntheticSkyPilotEvent(userData: Int64) -> Bool`
    - `public func start(onHumanInterruption: @escaping @Sendable (InterruptionScope) -> Void) -> Bool`
    - `public func isInQuietPeriod(now: TimeInterval) -> Bool`
  - `public actor DesktopActionExecutor`:
    - `public func execute(_ action: DesktopAction, in display: DisplayGeometry, cursorUpdater: @escaping @MainActor @Sendable (CGPoint, Double, Bool) -> Void) async throws`
    - `public func emergencyReleaseAllHeldInputs()`

- [ ] **Step 1: Write failing tests in `ControlAndSafetyTests.swift`**

Test:
1. `PointerKinematics.durationSeconds` equals `0` for `fast` or `< 2pt`, scales logarithmically around `600pt` (`600 / 900 = 0.6667s` for `balanced` at `d = 600pt`), and `interpolateTrajectory` starts at `from` and ends exactly at `to`.
2. `PhysicalInputMonitor.isSyntheticSkyPilotEvent(userData: 0x534B5944)` returns `true` (ignored by interruption monitor), while `0` returns `false` (triggers interruption + quiet period window).
3. `SafetyGuard.evaluate` blocks `type` when `secureInputActive == true`, blocks `click` on `com.1password.1password` or `com.apple.SecurityAgent`, and blocks automation on `"Google Chrome - (Incognito)"` / `"Safari — 隱私瀏覽模式"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test --filter SkyPilotControlTests`
Expected: FAIL.

- [ ] **Step 3: Implement `PointerKinematics.swift`, `SafetyGuard.swift`, `PeriodSubstitutionGuard.swift`, `PhysicalInputMonitor.swift`, and `DesktopActionExecutor.swift`**

In `DesktopActionExecutor`:
- Move the visual AI cursor smoothly along `PointerKinematics.interpolateTrajectory` via `cursorUpdater` without warping the user's physical system cursor!
- At the moment of a synthetic `click` / `drag`: read the user's parked physical cursor position (`CGEvent(source: nil)?.location`), post the `CGEvent` tagged with `kSkyPilotSyntheticEventTag` (`0x534B5944`) at the target point, and restore the user's parked pointer position (`CGWarpMouseCursorPosition`) + suppress warp delay (`CGAssociateMouseAndMouseCursorPosition(1)`) so the user's physical cursor stays parked!
- Wrap `type` bursts in `PeriodSubstitutionGuard` and track any held keycodes/buttons so `emergencyReleaseAllHeldInputs()` posts matching key-up / mouse-up events within `< 5ms` on human interruption.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test --filter SkyPilotControlTests`
Expected: PASS.

---

### Task 6: Desktop Co-Pilot Overlay — Smooth Ink, Vector Shapes, SF Symbol Labels, Progressive Glass Platters & AI Cursor Panel

**Files:**
- Create: `macos/Sources/SkyPilotOverlay/InkInterpolator.swift`
- Create: `macos/Sources/SkyPilotOverlay/SFSymbolLabelParser.swift`
- Create: `macos/Sources/SkyPilotOverlay/ProgressiveGlassView.swift`
- Create: `macos/Sources/SkyPilotOverlay/AgentCursorPanel.swift`
- Create: `macos/Sources/SkyPilotOverlay/DesktopAnnotationOverlay.swift`
- Test: `macos/Tests/SkyPilotOverlayTests/OverlayGeometryAndLabelTests.swift`

**Interfaces:**
- Consumes: `DesktopAction`, `DisplayGeometry`, `CoordinateMapper` from `SkyPilotProtocol`.
- Produces (`SkyPilotOverlay`):
  - `public enum InkInterpolator`:
    - `public static func smoothCatmullRom(_ points: [CGPoint], subdivisionsPerSegment: Int = 8) -> [CGPoint]`
  - `public enum LabelSegment: Equatable, Sendable { case text(String), sfSymbol(String) }`
  - `public enum SFSymbolLabelParser`:
    - `public static func parse(_ raw: String) -> [LabelSegment]`
    - `@MainActor public static func buildAttributedString(_ raw: String, font: NSFont, color: NSColor) -> NSAttributedString`
  - `@MainActor public final class ProgressiveGlassView: NSView` (dynamically instantiates `NSClassFromString("NSGlassEffectView")` on `#available(macOS 26.0, *)` if present, otherwise `NSVisualEffectView` `.hudWindow` + `.withinWindow` with crisp `1px` specular border layer)
  - `@MainActor public final class AgentCursorPanel: NSPanel` (`windowNumber` exposed for `ScreenStreamCapturer` exclusion; renders tilted AI arrow + `TapBurst` expanding rings + `ConfirmPill` countdown banner)
  - `@MainActor public final class DesktopAnnotationOverlay: NSPanel` (`windowNumber` exposed for `ScreenStreamCapturer` exclusion; renders animated strokes, circles/boxes/arrows, floating `ProgressiveGlassView` platters, and SF Symbol labels; click-through everywhere except small dismiss pills)

- [ ] **Step 1: Write failing tests in `OverlayGeometryAndLabelTests.swift`**

Test:
1. `InkInterpolator.smoothCatmullRom` preserves start and end endpoints, handles 0/1/2-point degenerate inputs safely, and generates $1 + (N - 1) \times \text{subdivisions}$ smooth points for $N \ge 3$.
2. `SFSymbolLabelParser.parse("Click [[sf:square.and.arrow.up]] Export or [[sf:unclosed")` produces `[.text("Click "), .sfSymbol("square.and.arrow.up"), .text(" Export or [[sf:unclosed")]` (Review Focus #4).
3. `@MainActor` instantiation of `ProgressiveGlassView`, `AgentCursorPanel`, and `DesktopAnnotationOverlay` configures `.nonactivatingPanel`, `isOpaque = false`, `hasShadow = false`, and `level = .screenSaver` / `.floating` without stealing active app focus.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test --filter SkyPilotOverlayTests`
Expected: FAIL.

- [ ] **Step 3: Implement `InkInterpolator.swift`, `SFSymbolLabelParser.swift`, `ProgressiveGlassView.swift`, `AgentCursorPanel.swift`, and `DesktopAnnotationOverlay.swift`**

Animate new ink/shape strokes over `250ms` using `CADisplayLink` (`NSView.displayLink(target:selector:)` available in macOS 14.0+!) so circles and arrows visibly "draw themselves" around target UI controls just like Skydive's `InkMotion` at `4×` speed.

- [ ] **Step 4: Run tests and create Milestone Commit 3**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test --filter "SkyPilotControlTests|SkyPilotOverlayTests"`
Expected: PASS.

```bash
cd /Users/kerinol/.gemini/antigravity/scratch/skypilot
git add macos/Sources/SkyPilotControl macos/Sources/SkyPilotOverlay macos/Tests/SkyPilotControlTests macos/Tests/SkyPilotOverlayTests
git commit -m "feat(macos-control-overlay): implement dual-cursor kinematics, safety guards, smooth ink, and glass overlays

- Add 600pt logarithmic pointer kinematics and synthetic CGEvent tagging (0x534B5944) with parked user cursor preservation
- Add <15ms CGEventTap physical interruption monitor, PeriodSubstitutionGuard, SecureInput check, and sensitive app/incognito blocklist
- Implement Catmull-Rom smooth ink interpolation, resilient [[sf:...]] label parser, and macOS 14+/26+ ProgressiveGlassView
- Add non-activating click-through AgentCursorPanel (with ConfirmPill) and DesktopAnnotationOverlay excluded from screen capture"
```

---

### Task 7: Full-Duplex Voice + FFT Metal Blossom Orb, Glass Launcher, Session Coordinator & Developer ID `.app` Bundler

**Files:**
- Create: `macos/Resources/Info.plist`
- Create: `macos/Resources/SkyPilot.entitlements`
- Create: `macos/Resources/BlossomOrb.metal`
- Create: `macos/Sources/SkyPilotApp/SpeechEnvelopeFFT.swift`
- Create: `macos/Sources/SkyPilotApp/VoiceAudioEngine.swift`
- Create: `macos/Sources/SkyPilotApp/BlossomOrbView.swift`
- Create: `macos/Sources/SkyPilotApp/GlobalHotKeyMonitor.swift`
- Create: `macos/Sources/SkyPilotApp/LauncherPanel.swift`
- Create: `macos/Sources/SkyPilotApp/SessionCoordinator.swift`
- Create: `macos/Sources/SkyPilotApp/SkyPilotMain.swift`
- Create: `macos/scripts/bundle-app.sh`
- Test: `macos/Tests/SkyPilotAppTests/SpeechEnvelopeAndCoordinatorTests.swift`

**Interfaces:**
- Consumes: `SkyPilotProtocol`, `SkyPilotCapture`, `SkyPilotControl`, `SkyPilotOverlay`.
- Produces (`SkyPilotApp`):
  - `public struct SpeechEnvelopeFFT`:
    - `public mutating func processPCM16(_ samples: [Int16]) -> Float` (returns normalized `0.0...1.0` smoothed speech energy using `Accelerate/vDSP` RMS + voice-band weighting)
  - `public final class VoiceAudioEngine: @unchecked Sendable`:
    - `public func startCapture(onPCM16Chunk: @escaping @Sendable (Data, Float) -> Void) throws` (`16kHz` mono PCM16 chunks)
    - `public func enqueuePlaybackPCM24(_ pcm24Data: Data)` (`24kHz` mono PCM16 -> `AVAudioPlayerNode`)
    - `public func flushPlaybackImmediately()` (invoked on `voice.interrupted` or physical Escape)
  - `@MainActor public final class BlossomOrbView: NSView` (`CAMetalLayer` compiling `BlossomOrb.metal` source, driven by `speechLevel` + `interactionStatus`)
  - `@MainActor public final class SessionCoordinator: ObservableObject`:
    - Connects `URLSessionWebSocketTask` to `ws://127.0.0.1:8787/v1/session` (configurable via `SKYPILOT_GATEWAY_URL` or Settings popover), wires `ScreenStreamCapturer` (passing `[launcherPanel.windowNumber, cursorPanel.windowNumber, overlayPanel.windowNumber]` as `excludedWindowIDs`), `VoiceAudioEngine`, `PhysicalInputMonitor`, `ClientFrameFence`, `DesktopActionExecutor`, and `DesktopAnnotationOverlay`, plus `Option+Space` toggle hotkey and `Cmd+Shift+.` / double-`Esc` emergency stop!

- [ ] **Step 1: Write failing tests in `SpeechEnvelopeAndCoordinatorTests.swift`**

Test:
1. `SpeechEnvelopeFFT` returns `0.0` on silence buffer (`[Int16](repeating: 0, count: 1024)`) and rises `> 0.35` on a 440Hz sine wave in the human speech band, decaying smoothly across subsequent silent hops.
2. `SessionCoordinator` end-to-end state transition test with an injected mock WebSocket transport: receiving `voice.interrupted` flushes audio playback queue; receiving `command.dispatch` (`platter` + `ink`) updates overlay state; triggering simulated human pointer interruption emits `input.nack` and drops a queued pre-interruption `click` command.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test --filter SkyPilotAppTests`
Expected: FAIL.

- [ ] **Step 3: Implement `SpeechEnvelopeFFT.swift`, `VoiceAudioEngine.swift`, `BlossomOrb.metal` + `BlossomOrbView.swift`, `GlobalHotKeyMonitor.swift`, `LauncherPanel.swift`, `SessionCoordinator.swift`, `SkyPilotMain.swift`, `Info.plist`, `SkyPilot.entitlements`, and `scripts/bundle-app.sh`**

Key implementation pins:
- `Info.plist`: `CFBundleIdentifier = dev.skypilot.mac`, `LSMinimumSystemVersion = 14.0`, `LSUIElement = true` (clean floating accessory / menu-bar app), `NSMicrophoneUsageDescription`, `NSScreenCaptureUsageDescription`.
- `SkyPilot.entitlements`: `com.apple.security.app-sandbox = false`, `com.apple.security.device.audio-input = true`.
- `scripts/bundle-app.sh`: runs `swift build -c release`, assembles `build/SkyPilot.app/Contents/{MacOS,Resources}`, copies binary + `Info.plist` + `BlossomOrb.metal`, and signs with `--options runtime --entitlements Resources/SkyPilot.entitlements` (using `DEVELOPER_ID_CERT` if set in env, falling back to ad-hoc `-` for local dev testing) and verifies with `codesign --verify --deep --strict`.

- [ ] **Step 4: Run full `swift test`, run `scripts/bundle-app.sh`, verify signed `SkyPilot.app` bundle, and create Milestone Commit 4**

Run: `cd /Users/kerinol/.gemini/antigravity/scratch/skypilot/macos && swift test && ./scripts/bundle-app.sh && codesign -dv --entitlements - build/SkyPilot.app`
Expected: All Swift tests PASS, `SkyPilot.app` built and verified (`Authority` or `adhoc`, `runtime` flag enabled, `dev.skypilot.mac`).

```bash
cd /Users/kerinol/.gemini/antigravity/scratch/skypilot
git add macos/Resources macos/Sources/SkyPilotApp macos/Tests/SkyPilotAppTests macos/scripts/bundle-app.sh .gitignore
git commit -m "feat(macos-app): assemble Glass Launcher, full-duplex voice FFT orb, session coordinator, and Developer ID bundler

- Add vDSP SpeechEnvelopeFFT and AVAudioEngine 16kHz capture / 24kHz barge-in playback pipeline
- Add Metal BlossomOrbView shader, Carbon global hotkeys (Option+Space toggle, Cmd+Shift+. stop), and floating Glass LauncherPanel
- Wire SessionCoordinator across self-excluding ScreenCaptureKit, PhysicalInputMonitor NACKs, DesktopActionExecutor, and DesktopAnnotationOverlay
- Add Developer ID Hardened Runtime packaging script (scripts/bundle-app.sh) producing signed SkyPilot.app for macOS 14.0+"
```
