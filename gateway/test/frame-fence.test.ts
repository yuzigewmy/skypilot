import { describe, expect, it } from "vitest";
import { CausalFrameFence } from "../src/frame-fence.js";
import { CuaRunner } from "../src/cua-runner.js";
import {
  ClientEnvelopeSchema,
  DesktopActionSchema,
  DisplayGeometrySchema,
  NormalizedPointSchema,
  NormalizedRectSchema,
  ServerEnvelopeSchema,
  isMutatingAction,
  type DesktopAction,
} from "../src/protocol.js";

describe("Wire Protocol Schemas (gateway/src/protocol.ts)", () => {
  it("validates 0..1000 integer NormalizedPoint and NormalizedRect and rejects out-of-range or float coords", () => {
    expect(NormalizedPointSchema.safeParse({ x: 0, y: 1000 }).success).toBe(true);
    expect(NormalizedPointSchema.safeParse({ x: -1, y: 500 }).success).toBe(false);
    expect(NormalizedPointSchema.safeParse({ x: 500, y: 1001 }).success).toBe(false);
    expect(NormalizedPointSchema.safeParse({ x: 12.5, y: 500 }).success).toBe(false);

    expect(
      NormalizedRectSchema.safeParse({ x1: 0, y1: 0, x2: 1000, y2: 1000 }).success,
    ).toBe(true);
    expect(
      NormalizedRectSchema.safeParse({ x1: -5, y1: 0, x2: 100, y2: 100 }).success,
    ).toBe(false);
    expect(
      NormalizedRectSchema.safeParse({ x1: 0, y1: 0, x2: 1001, y2: 100 }).success,
    ).toBe(false);
  });

  it("validates DisplayGeometrySchema including uint32 id bound, default originX/originY, negative multi-monitor origins, and rejects non-positive sizes", () => {
    const withDefaults = DisplayGeometrySchema.safeParse({
      id: 0xffffffff,
      widthPoints: 1440,
      heightPoints: 900,
      scaleFactor: 2,
    });
    expect(withDefaults.success).toBe(true);
    if (withDefaults.success) {
      expect(withDefaults.data.originX).toBe(0);
      expect(withDefaults.data.originY).toBe(0);
    }

    expect(
      DisplayGeometrySchema.safeParse({
        id: 0xffffffff + 1,
        originX: 0,
        originY: 0,
        widthPoints: 1440,
        heightPoints: 900,
        scaleFactor: 2,
      }).success,
    ).toBe(false);

    expect(
      DisplayGeometrySchema.safeParse({
        id: 0,
        originX: -1728,
        originY: 0,
        widthPoints: 1728,
        heightPoints: 1117,
        scaleFactor: 2,
      }).success,
    ).toBe(true);

    expect(
      DisplayGeometrySchema.safeParse({
        id: -1,
        originX: 0,
        originY: 0,
        widthPoints: 1440,
        heightPoints: 900,
        scaleFactor: 2,
      }).success,
    ).toBe(false);

    expect(
      DisplayGeometrySchema.safeParse({
        id: 1,
        originX: 0,
        originY: 0,
        widthPoints: 0,
        heightPoints: 900,
        scaleFactor: 2,
      }).success,
    ).toBe(false);
  });

  it("requires a hold target and an input, bounds angle, and exempts release/wait even after Escape", () => {
    const point = { x: 100, y: 300 };
    for (const invalid of [
      { kind: "hold", keys: ["Shift"] },
      { kind: "hold", point, keys: [] },
      { kind: "hold", point, button: "invalid" },
      { kind: "angle", degrees: -361 },
      { kind: "angle", degrees: 360.1 },
    ]) expect(DesktopActionSchema.safeParse(invalid).success).toBe(false);
    const fence = new CausalFrameFence();
    fence.recordFrame({
      frameId: 5, captureNtpMs: 10, displayGeneration: 2,
      widthPx: 1440, heightPx: 900, jpegBase64: "frame",
    });
    fence.recordNack({ revision: 1, scope: "click", latestValidFrameId: 6 });
    expect(fence.validateDispatch(5, 2, { kind: "hold", point, button: "right" }).allowed).toBe(false);
    expect(fence.validateDispatch(5, 2, { kind: "angle", degrees: -360 }).allowed).toBe(true);
    fence.recordNack({ revision: 2, scope: "escape", latestValidFrameId: 6 });
    expect(fence.validateDispatch(5, 2, { kind: "angle", degrees: 360 }).allowed).toBe(false);
    expect(fence.validateDispatch(0, 1, { kind: "release" }).allowed).toBe(true);
    expect(fence.validateDispatch(0, 1, { kind: "wait", milliseconds: 10 }).allowed).toBe(true);
  });

  it("validates all 19 DesktopActionSchema variants and classifies isMutatingAction accurately", () => {
    const validActions: Array<{ action: DesktopAction; mutating: boolean }> = [
      { action: { kind: "move", point: { x: 100, y: 200 }, preset: "balanced" }, mutating: true },
      {
        action: { kind: "click", point: { x: 500, y: 500 }, button: "left", clickCount: 3 },
        mutating: true,
      },
      { action: { kind: "double_click", point: { x: 250, y: 250 } }, mutating: true },
      { action: { kind: "right_click", point: { x: 750, y: 750 } }, mutating: true },
      {
        action: {
          kind: "drag",
          from: { x: 100, y: 100 },
          to: { x: 900, y: 900 },
          waypoints: [{ x: 500, y: 400 }],
        },
        mutating: true,
      },
      { action: { kind: "scroll", point: { x: 400, y: 400 }, deltaX: 0, deltaY: -120 }, mutating: true },
      {
        action: {
          kind: "type",
          point: { x: 300, y: 300 },
          text: "hello world",
          pressEnter: true,
          clearFirst: false,
        },
        mutating: true,
      },
      { action: { kind: "hotkey", keys: ["cmd", "shift", "p"] }, mutating: true },
      { action: { kind: "hold", point: { x: 400, y: 90 }, keys: ["Command"] }, mutating: true },
      { action: { kind: "release" }, mutating: false },
      { action: { kind: "angle", degrees: -123.5 }, mutating: false },
      { action: { kind: "wait", milliseconds: 250 }, mutating: false },
      {
        action: {
          kind: "confirm",
          confirmId: "cfm_01",
          point: { x: 600, y: 700 },
          title: "Delete file?",
          timeoutMs: 15000,
        },
        mutating: true,
      },
      { action: { kind: "inspect" }, mutating: false },
      {
        action: {
          kind: "ink",
          id: "ink_1",
          tool: "pen",
          points: [
            { x: 10, y: 20 },
            { x: 30, y: 40 },
          ],
          colorHex: "#FF3B30",
          lineWidth: 3,
        },
        mutating: false,
      },
      {
        action: {
          kind: "shape",
          id: "shape_1",
          shape: "circle",
          rect: { x1: 100, y1: 100, x2: 200, y2: 200 },
          colorHex: "#0A84FF",
          fillHex: "#0A84FF22",
          lineWidth: 2,
        },
        mutating: false,
      },
      {
        action: {
          kind: "platter",
          id: "plat_1",
          rect: { x1: 600, y1: 100, x2: 920, y2: 260 },
          title: "Export Video",
          body: "Click [[sf:square.and.arrow.up]] in the top toolbar.",
          tintHex: "#FFFFFF",
          cornerRadius: 18,
        },
        mutating: false,
      },
      {
        action: {
          kind: "label",
          id: "lbl_1",
          point: { x: 640, y: 90 },
          text: "[[sf:sparkles]] Export here",
          style: "callout",
          colorHex: "#FFFFFF",
          emphasized: true,
        },
        mutating: false,
      },
      { action: { kind: "clear_annotations", targetId: "ink_1" }, mutating: false },
    ];

    expect(validActions).toHaveLength(19);
    for (const { action, mutating } of validActions) {
      const parsed = DesktopActionSchema.safeParse(action);
      expect(parsed.success, `expected ${action.kind} to parse`).toBe(true);
      expect(isMutatingAction(action), `isMutatingAction(${action.kind})`).toBe(mutating);
    }

    // Invalid action payloads
    expect(DesktopActionSchema.safeParse({ kind: "hotkey", keys: [] }).success).toBe(false);
    expect(DesktopActionSchema.safeParse({ kind: "ink", tool: "pen", points: [] }).success).toBe(false);
    expect(
      DesktopActionSchema.safeParse({
        kind: "confirm",
        confirmId: "",
        point: { x: 10, y: 10 },
        title: "Confirm",
        timeoutMs: 0,
      }).success,
    ).toBe(false);
    expect(
      DesktopActionSchema.safeParse({
        kind: "click",
        point: { x: 1050, y: 50 },
      }).success,
    ).toBe(false);
    expect(
      DesktopActionSchema.safeParse({
        kind: "click",
        point: { x: 500, y: 500 },
        clickCount: 0,
      }).success,
    ).toBe(false);
    expect(
      DesktopActionSchema.safeParse({
        kind: "click",
        point: { x: 500, y: 500 },
        clickCount: 4,
      }).success,
    ).toBe(false);
  });

  it("preserves optional visual deltas on single-display frames and accepts legacy frames", () => {
    const frame = { type: "media.frame", frameId: 1, captureNtpMs: 20, displayGeneration: 1,
      widthPx: 1280, heightPx: 800, jpegBase64: "image" };
    const changedRect = { x1: 125, y1: 100, x2: 1000, y2: 800 };
    const delta = { ...frame, changedRect, busyAnimation: false };
    expect(ClientEnvelopeSchema.parse(frame)).toEqual(frame);
    expect(ClientEnvelopeSchema.parse(delta)).toEqual(delta);
    expect(ClientEnvelopeSchema.safeParse({ ...delta, busyAnimation: 1 }).success).toBe(false);
    expect(ClientEnvelopeSchema.safeParse({ ...delta, changedRect: { ...changedRect, x2: 1001 } }).success).toBe(false);
  });

  it("validates all ClientEnvelopeSchema and ServerEnvelopeSchema message types", () => {
    const clientMessages = [
      {
        type: "session.start",
        sessionId: "sess_01",
        display: {
          id: 1,
          originX: 0,
          originY: 0,
          widthPoints: 1440,
          heightPoints: 900,
          scaleFactor: 2,
        },
        customInstructions: "Guide concisely",
        voiceName: "Aoede",
      },
      { type: "media.audio", pcm16Base64: "AAAA", sampleRate: 16000 },
      { type: "media.audio_end" },
      {
        type: "media.frame",
        frameId: 1,
        captureNtpMs: 1797916161000,
        displayGeneration: 1,
        widthPx: 1440,
        heightPx: 900,
        jpegBase64: "/9j/4AAQ",
      },
      { type: "input.text", text: "Show me how to export" },
      {
        type: "input.nack",
        revision: 1,
        scope: "pointer",
        observedAtNtpMs: 1000,
        latestValidFrameId: 5,
      },
      {
        type: "command.result",
        commandId: "cmd_01",
        status: "skipped_stale",
        detail: "Frame 4 < min 5",
        axSnapshot: "- AXWindow",
      },
      {
        type: "confirm.decision",
        confirmId: "cfm_01",
        approved: true,
      },
    ];

    for (const msg of clientMessages) {
      expect(ClientEnvelopeSchema.safeParse(msg).success, `client ${msg.type}`).toBe(true);
    }

    // Reject oversized input.text and invalid media.frame
    expect(
      ClientEnvelopeSchema.safeParse({ type: "input.text", text: "x".repeat(8193) }).success,
    ).toBe(false);
    expect(
      ClientEnvelopeSchema.safeParse({
        type: "media.frame",
        frameId: 0,
        captureNtpMs: 100,
        displayGeneration: 1,
        widthPx: 1440,
        heightPx: 900,
        jpegBase64: "",
      }).success,
    ).toBe(false);

    const serverMessages = [
      {
        type: "session.ready",
        sessionId: "sess_01",
        modelLive: "gemini-4-live",
        modelCua: "gemini-4-hydrogen",
      },
      { type: "voice.audio", pcm24Base64: "BBBB" },
      { type: "voice.transcript", role: "assistant", text: "Click here", final: true },
      { type: "voice.interrupted" },
      { type: "session.status", interactionStatus: "IN_PROGRESS", activeTask: "Export PDF" },
      {
        type: "command.dispatch",
        commandId: "cmd_01",
        basisFrameId: 42,
        basisCaptureNtpMs: 1797916161000,
        displayGeneration: 1,
        op: "ready",
        intent: "Click Export button",
        userConfirmed: true,
        action: { kind: "click", point: { x: 820, y: 120 }, button: "left", clickCount: 1 },
      },
      { type: "session.error", code: "UPSTREAM_CLOSED", message: "Live stream ended" },
    ];

    for (const msg of serverMessages) {
      expect(ServerEnvelopeSchema.safeParse(msg).success, `server ${msg.type}`).toBe(true);
    }

    // Reject out-of-range coordinates nested inside command.dispatch
    expect(
      ServerEnvelopeSchema.safeParse({
        type: "command.dispatch",
        commandId: "cmd_bad",
        basisFrameId: 1,
        basisCaptureNtpMs: 1000,
        displayGeneration: 1,
        op: "ready",
        action: { kind: "move", point: { x: -10, y: 500 } },
      }).success,
    ).toBe(false);
  });

  it("enforces session.start default origins, 16kHz non-empty audio, polyline shape rules, finite floats, and safe integers", () => {
    // session.start omitting originX / originY
    const startWithoutOrigin = ClientEnvelopeSchema.safeParse({
      type: "session.start",
      sessionId: "sess_default_origin",
      display: {
        id: 1,
        widthPoints: 1512,
        heightPoints: 982,
        scaleFactor: 2,
      },
    });
    expect(startWithoutOrigin.success).toBe(true);
    if (startWithoutOrigin.success && startWithoutOrigin.data.type === "session.start") {
      expect(startWithoutOrigin.data.display.originX).toBe(0);
      expect(startWithoutOrigin.data.display.originY).toBe(0);
    }

    // media.audio requires sampleRate 16000 and non-empty pcm16Base64; voice.audio requires non-empty pcm24Base64
    expect(
      ClientEnvelopeSchema.safeParse({
        type: "media.audio",
        pcm16Base64: "AAAA",
        sampleRate: 48000,
      }).success,
    ).toBe(false);
    expect(
      ClientEnvelopeSchema.safeParse({
        type: "media.audio",
        pcm16Base64: "",
        sampleRate: 16000,
      }).success,
    ).toBe(false);
    expect(
      ServerEnvelopeSchema.safeParse({
        type: "voice.audio",
        pcm24Base64: "",
      }).success,
    ).toBe(false);

    // polyline shape variants + CommandDispatchSchema compatibility
    expect(
      DesktopActionSchema.safeParse({
        kind: "shape",
        shape: "polyline",
        points: [
          { x: 100, y: 100 },
          { x: 300, y: 400 },
        ],
      }).success,
    ).toBe(true);
    expect(
      ServerEnvelopeSchema.safeParse({
        type: "command.dispatch",
        commandId: "cmd_poly",
        basisFrameId: 3,
        basisCaptureNtpMs: 1000,
        displayGeneration: 1,
        op: "ready",
        action: {
          kind: "shape",
          shape: "polyline",
          points: [
            { x: 10, y: 20 },
            { x: 30, y: 40 },
            { x: 50, y: 60 },
          ],
        },
      }).success,
    ).toBe(true);
    expect(
      DesktopActionSchema.safeParse({
        kind: "shape",
        shape: "polyline",
        points: [{ x: 100, y: 100 }],
      }).success,
    ).toBe(false);
    expect(
      DesktopActionSchema.safeParse({
        kind: "shape",
        shape: "polyline",
      }).success,
    ).toBe(false);
    expect(
      DesktopActionSchema.safeParse({
        kind: "shape",
        shape: "circle",
        points: [
          { x: 100, y: 100 },
          { x: 200, y: 200 },
        ],
      }).success,
    ).toBe(false);

    // Infinity floats rejected on lineWidth and cornerRadius
    expect(
      DesktopActionSchema.safeParse({
        kind: "ink",
        tool: "pen",
        points: [{ x: 10, y: 10 }],
        lineWidth: Number.POSITIVE_INFINITY,
      }).success,
    ).toBe(false);
    expect(
      DesktopActionSchema.safeParse({
        kind: "shape",
        shape: "box",
        rect: { x1: 0, y1: 0, x2: 100, y2: 100 },
        lineWidth: Number.POSITIVE_INFINITY,
      }).success,
    ).toBe(false);
    expect(
      DesktopActionSchema.safeParse({
        kind: "platter",
        rect: { x1: 0, y1: 0, x2: 100, y2: 100 },
        title: "Card",
        body: "Body",
        cornerRadius: Number.POSITIVE_INFINITY,
      }).success,
    ).toBe(false);

    // Unsafe integers rejected on unbounded integer fields
    const unsafeInt = Number.MAX_SAFE_INTEGER + 1;
    expect(
      DesktopActionSchema.safeParse({
        kind: "scroll",
        point: { x: 10, y: 10 },
        deltaX: unsafeInt,
        deltaY: 0,
      }).success,
    ).toBe(false);
    expect(
      ClientEnvelopeSchema.safeParse({
        type: "media.frame",
        frameId: unsafeInt,
        captureNtpMs: 1000,
        displayGeneration: 1,
        widthPx: 1440,
        heightPx: 900,
        jpegBase64: "AA==",
      }).success,
    ).toBe(false);
    expect(
      ServerEnvelopeSchema.safeParse({
        type: "command.dispatch",
        commandId: "cmd_unsafe",
        basisFrameId: 1,
        basisCaptureNtpMs: unsafeInt,
        displayGeneration: 1,
        op: "ready",
        action: { kind: "inspect" },
      }).success,
    ).toBe(false);
  });
});

describe("CausalFrameFence (gateway/src/frame-fence.ts)", () => {
  it("referenceAfterSwitch ignores a delayed point even after returning to the same display", async () => {
    const fence = new CausalFrameFence();
    const runner = new CuaRunner({ fence, adapter: { modelName: "test", nextTurn: async () => { throw new Error("unexpected model"); } },
      callbacks: {
        dispatchAndAwaitResult: async () => { throw new Error("unexpected action"); },
        dispatchConfirmAndAwaitDecision: async () => { throw new Error("unexpected confirmation"); },
      } });
    const capture = (id: number, display: number) => {
      const frame = { frameId: id, captureNtpMs: id * 10, displayGeneration: id, activeDisplayId: display,
        widthPx: 1200, heightPx: 800, frontmostBundleId: "test.editor", jpegBase64: "picture" + id };
      fence.recordFrame(frame);
      return frame;
    };
    const read = (frame: ReturnType<typeof capture>, x: number) => runner.inspectReference(frame, "here", Promise.resolve({
      type: "command.result", commandId: "read" + frame.frameId, status: "ok", userPoint: { x, y: 200 },
      axControls: { frameId: frame.frameId, displayGeneration: frame.displayGeneration, activeDisplayId: frame.activeDisplayId,
        bundleId: frame.frontmostBundleId, lineageId: "same-window", controls: [] },
    }));
    const first = capture(1, 1);
    const pending = read(first, 100);
    const second = capture(2, 2);
    expect((await read(second, 400)).userPoint).toEqual({ x: 400, y: 200 });
    const back = capture(3, 1);
    fence.recordFrame({ ...first, frameId: 4 });
    for (const old of [pending, read(first, 100), read(second, 400)]) {
      expect(await old).toMatchObject({ status: "skipped_stale" });
      expect((await old).userPoint).toBeUndefined();
    }
    expect((await read(back, 800)).userPoint).toEqual({ x: 800, y: 200 });
  });

  it("blocks mutating actions from frames older than latest NACK while allowing clear_annotations and inspect", () => {
    const fence = new CausalFrameFence();
    expect(fence.latestFrame()).toBeNull();

    // Before any frame arrives, clear_annotations & inspect are allowed, mutating & annotations are rejected
    expect(fence.validateDispatch(0, 1, { kind: "clear_annotations" })).toEqual({ allowed: true });
    expect(fence.validateDispatch(0, 1, { kind: "inspect" })).toEqual({ allowed: true });
    expect(
      fence.validateDispatch(1, 1, { kind: "click", point: { x: 500, y: 500 }, button: "left" }),
    ).toEqual({ allowed: false, reason: "skipped_stale" });

    fence.recordFrame({
      frameId: 10,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "AA==",
    });
    expect(fence.latestFrame()?.frameId).toBe(10);

    fence.recordNack({ revision: 1, latestValidFrameId: 11 });

    const staleClick = fence.validateDispatch(10, 1, {
      kind: "click",
      point: { x: 500, y: 500 },
      button: "left",
    });
    expect(staleClick).toEqual({ allowed: false, reason: "skipped_stale" });

    const clearRes = fence.validateDispatch(10, 1, { kind: "clear_annotations" });
    expect(clearRes).toEqual({ allowed: true });

    const inspectRes = fence.validateDispatch(10, 99, { kind: "inspect" });
    expect(inspectRes).toEqual({ allowed: true });

    fence.recordFrame({
      frameId: 11,
      captureNtpMs: 1200,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "BB==",
    });
    const freshClick = fence.validateDispatch(11, 1, {
      kind: "click",
      point: { x: 500, y: 500 },
      button: "left",
    });
    expect(freshClick).toEqual({ allowed: true });
  });

  it("blocks mutating actions across displayGeneration changes", () => {
    const fence = new CausalFrameFence();
    fence.recordFrame({
      frameId: 4,
      captureNtpMs: 2000,
      displayGeneration: 2,
      widthPx: 1920,
      heightPx: 1080,
      jpegBase64: "CC==",
    });
    expect(
      fence.validateDispatch(4, 1, { kind: "type", text: "hello", pressEnter: false }),
    ).toEqual({
      allowed: false,
      reason: "skipped_stale",
    });
    expect(
      fence.validateDispatch(4, 2, { kind: "type", text: "hello", pressEnter: false }),
    ).toEqual({
      allowed: true,
    });
  });

  it("allows passive co-pilot annotations across pointer/keyboard/click NACKs on same display, but blocks on display switch or escape NACK", () => {
    const fence = new CausalFrameFence();
    fence.recordFrame({
      frameId: 20,
      captureNtpMs: 3000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "DD==",
    });

    const platterAction: DesktopAction = {
      kind: "platter",
      rect: { x1: 100, y1: 100, x2: 400, y2: 240 },
      title: "Settings",
      body: "Open General tab",
    };

    // Pointer movement NACK advances minimumValidFrameId to 21 for mutating actions,
    // but passive teaching annotations on displayGeneration 1 remain allowed!
    fence.recordNack({ revision: 1, scope: "pointer", latestValidFrameId: 21 });
    expect(
      fence.validateDispatch(20, 1, { kind: "move", point: { x: 200, y: 200 } }),
    ).toEqual({ allowed: false, reason: "skipped_stale" });
    expect(fence.validateDispatch(20, 1, platterAction)).toEqual({ allowed: true });

    // Switching monitors (displayGeneration 1 -> 2) blocks annotations targeting old displayGeneration 1
    fence.recordFrame({
      frameId: 22,
      captureNtpMs: 3200,
      displayGeneration: 2,
      widthPx: 2560,
      heightPx: 1440,
      jpegBase64: "EE==",
    });
    expect(fence.validateDispatch(20, 1, platterAction)).toEqual({
      allowed: false,
      reason: "skipped_stale",
    });
    expect(fence.validateDispatch(22, 2, platterAction)).toEqual({ allowed: true });

    // Escape NACK explicitly cancels pre-escape visual annotations too
    fence.recordNack({ revision: 2, scope: "escape", latestValidFrameId: 25 });
    expect(fence.validateDispatch(22, 2, platterAction)).toEqual({
      allowed: false,
      reason: "skipped_stale",
    });
    expect(
      fence.validateDispatch(22, 2, {
        kind: "ink",
        tool: "highlighter",
        points: [{ x: 100, y: 100 }],
      }),
    ).toEqual({
      allowed: false,
      reason: "skipped_stale",
    });

    // Post-escape frame >= 25 on current displayGeneration 2 is allowed again
    fence.recordFrame({
      frameId: 25,
      captureNtpMs: 3500,
      displayGeneration: 2,
      widthPx: 2560,
      heightPx: 1440,
      jpegBase64: "FF==",
    });
    expect(fence.validateDispatch(25, 2, platterAction)).toEqual({ allowed: true });
  });

  it("maintains monotonic frame and NACK watermarks under out-of-order delivery", () => {
    const fence = new CausalFrameFence();
    fence.recordFrame({
      frameId: 15,
      captureNtpMs: 5000,
      displayGeneration: 2,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "15==",
    });

    // Late older frame from older generation or older frameId must not overwrite latestFrame
    fence.recordFrame({
      frameId: 16,
      captureNtpMs: 4900,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "OLD_GEN==",
    });
    fence.recordFrame({
      frameId: 14,
      captureNtpMs: 4950,
      displayGeneration: 2,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "OLD_FRAME==",
    });

    expect(fence.latestFrame()?.frameId).toBe(15);
    expect(fence.latestFrame()?.displayGeneration).toBe(2);

    // Out-of-order NACK with lower latestValidFrameId must not lower minimumValidFrameId
    fence.recordNack({ revision: 3, scope: "keyboard", latestValidFrameId: 20 });
    fence.recordNack({ revision: 2, scope: "pointer", latestValidFrameId: 12 });

    expect(
      fence.validateDispatch(18, 2, { kind: "hotkey", keys: ["cmd", "c"] }),
    ).toEqual({ allowed: false, reason: "skipped_stale" });
    expect(
      fence.validateDispatch(20, 2, { kind: "hotkey", keys: ["cmd", "c"] }),
    ).toEqual({ allowed: true });
  });

  it("rejects basisFrameId 0, pre-display-switch frameIds on new displayGeneration, and non-monotonic frameIds across generation jumps", () => {
    const fence = new CausalFrameFence();
    const platterAction: DesktopAction = {
      kind: "platter",
      rect: { x1: 100, y1: 100, x2: 400, y2: 240 },
      title: "Guide",
      body: "Step 1",
    };

    fence.recordFrame({
      frameId: 20,
      captureNtpMs: 3000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "G1_20==",
    });

    // basisFrameId 0 and fractional basisFrameId must be rejected even for annotations
    expect(fence.validateDispatch(0, 1, platterAction)).toEqual({
      allowed: false,
      reason: "skipped_stale",
    });
    expect(fence.validateDispatch(20.5, 1, platterAction)).toEqual({
      allowed: false,
      reason: "skipped_stale",
    });

    // Non-monotonic or duplicate frameId must be ignored even if displayGeneration jumps higher
    fence.recordFrame({
      frameId: 20,
      captureNtpMs: 3100,
      displayGeneration: 2,
      widthPx: 2560,
      heightPx: 1440,
      jpegBase64: "DUP_20_GEN2==",
    });
    fence.recordFrame({
      frameId: 19,
      captureNtpMs: 3100,
      displayGeneration: 2,
      widthPx: 2560,
      heightPx: 1440,
      jpegBase64: "REGRESSED_19_GEN2==",
    });
    expect(fence.getCurrentDisplayGeneration()).toBe(1);
    expect(fence.latestFrame()?.frameId).toBe(20);

    // Valid monitor switch at frameId 22 advances currentGenerationMinFrameId and minimumValidFrameId to 22
    fence.recordFrame({
      frameId: 22,
      captureNtpMs: 3200,
      displayGeneration: 2,
      widthPx: 2560,
      heightPx: 1440,
      jpegBase64: "G2_22==",
    });

    // Pre-switch frameId 20 stamped with new displayGeneration 2 MUST be rejected for both annotations and mutating actions!
    expect(fence.validateDispatch(20, 2, platterAction)).toEqual({
      allowed: false,
      reason: "skipped_stale",
    });
    expect(
      fence.validateDispatch(20, 2, { kind: "click", point: { x: 500, y: 500 } }),
    ).toEqual({
      allowed: false,
      reason: "skipped_stale",
    });

    // Post-switch frameId 22 on displayGeneration 2 is allowed
    expect(fence.validateDispatch(22, 2, platterAction)).toEqual({ allowed: true });
    expect(
      fence.validateDispatch(22, 2, { kind: "click", point: { x: 500, y: 500 } }),
    ).toEqual({ allowed: true });
  });
});
