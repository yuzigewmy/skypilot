import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import WebSocket from "ws";
import { OpenAIRealtimeLiveAdapter } from "../src/openai-realtime-live.js";
import { QwenOmniLiveAdapter } from "../src/qwen-omni-live.js";
import { SeedRealtimeLiveAdapter } from "../src/seed-realtime-live.js";
import { applyGoalScope, readSelection } from "../src/goal-progress.js";
import { createDocumentWork } from "../src/document-work.js";
import { CausalFrameFence } from "../src/frame-fence.js";
import { TaskCheckpointStore } from "../src/task-store.js";
import { IncrementalToolArgStreamer } from "../src/tool-stream-parser.js";
import * as macOpen from "../src/macos-open.js";
import { Gpt62SolCuaAdapter, OPENAI_CUA_TOOLS } from "../src/openai-cua.js";
import { Behavior } from "@google/genai";
import {
  LIVE_COPILOT_TOOLS,
  clampNormalizedCoord,
  mapLiveToolCallToDesktopActions,
} from "../src/tools.js";
import {
  CuaRunner,
  Gemini4HydrogenCuaAdapter,
  formatSkydivePromptMetadata,
  isHighRiskIntent,
  mapCuaCallToDesktopActions,
  type CuaModelAdapter,
  type CuaTurnRequest,
  type CuaTurnResponse,
} from "../src/cua-runner.js";
import {
  Gemini4LiveAdapter,
  type LiveAdapterCallbacks,
  type LiveConnectOptions,
  type LiveModelAdapter,
  type LiveToolResponseItem,
} from "../src/live-session.js";
import type { z } from "zod";
import { createGatewayServer, type GatewayServerHandle } from "../src/server.js";
import {
  ServerEnvelopeSchema,
  type DesktopAction,
  type ClientEnvelopeSchema,
  type ServerEnvelope,
} from "../src/protocol.js";

type ClientWireInput = z.input<typeof ClientEnvelopeSchema>;

class MockLiveAdapter implements LiveModelAdapter {
  public readonly modelName = "gemini-4-live";
  public connectCalls: LiveConnectOptions[] = [];
  public audioInputs: Array<{ pcm16Base64: string; sampleRate: number }> = [];
  public audioEndCount = 0;
  public videoFrames: string[] = [];
  public textInputs: string[] = [];
  public toolResponses: LiveToolResponseItem[][] = [];
  public closeCount = 0;
  public callbacks: LiveAdapterCallbacks | null = null;
  private open = false;

  public async connect(options: LiveConnectOptions): Promise<void> {
    this.connectCalls.push(options);
    this.callbacks = options.callbacks;
    this.open = true;
    options.callbacks.onReady?.();
  }

  public sendAudio(pcm16Base64: string, sampleRate = 16000): void {
    this.audioInputs.push({ pcm16Base64, sampleRate });
  }

  public sendAudioEnd(): void {
    this.audioEndCount += 1;
  }

  public sendVideoFrame(jpegBase64: string): void {
    this.videoFrames.push(jpegBase64);
  }

  public sendText(text: string): void {
    this.textInputs.push(text);
  }

  public sendToolResponse(responses: LiveToolResponseItem[]): void {
    this.toolResponses.push(responses);
  }

  public close(): void {
    if (this.open) {
      this.open = false;
    }
    this.closeCount += 1;
  }

  public isOpen(): boolean {
    return this.open;
  }
}

class ScriptedCuaAdapter implements CuaModelAdapter {
  public readonly modelName = "gemini-4-hydrogen";
  public requests: CuaTurnRequest[] = [];
  private readonly handlers: Array<(req: CuaTurnRequest) => Promise<CuaTurnResponse> | CuaTurnResponse>;

  public constructor(
    handlers: Array<(req: CuaTurnRequest) => Promise<CuaTurnResponse> | CuaTurnResponse>,
  ) {
    this.handlers = [...handlers];
  }

  public async nextTurn(request: CuaTurnRequest): Promise<CuaTurnResponse> {
    this.requests.push(request);
    const handler = this.handlers.shift();
    if (!handler) {
      return {
        interactionId: `ix_done_${this.requests.length}`,
        calls: [],
        outputText: "Completed.",
      };
    }
    return await handler(request);
  }
}

class WsTestClient {
  public readonly ws: WebSocket;
  private readonly inbox: ServerEnvelope[] = [];
  private readonly waiters: Array<{
    predicate: (msg: ServerEnvelope) => boolean;
    resolve: (msg: ServerEnvelope) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const parsed = ServerEnvelopeSchema.parse(JSON.parse(raw.toString()));
      for (let i = 0; i < this.waiters.length; i += 1) {
        const waiter = this.waiters[i];
        if (waiter && waiter.predicate(parsed)) {
          this.waiters.splice(i, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(parsed);
          return;
        }
      }
      this.inbox.push(parsed);
    });
  }

  public static async connect(url: string, headers?: http.OutgoingHttpHeaders): Promise<WsTestClient> {
    const ws = new WebSocket(url, { headers });
    const client = new WsTestClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));
    });
    return client;
  }

  public send(msg: ClientWireInput): void {
    this.ws.send(JSON.stringify(msg));
  }

  public async waitFor<T extends ServerEnvelope["type"]>(
    type: T,
    predicate?: (msg: Extract<ServerEnvelope, { type: T }>) => boolean,
    timeoutMs = 2000,
  ): Promise<Extract<ServerEnvelope, { type: T }>> {
    const matchFn = (msg: ServerEnvelope): msg is Extract<ServerEnvelope, { type: T }> =>
      msg.type === type &&
      (predicate ? predicate(msg as Extract<ServerEnvelope, { type: T }>) : true);

    const existingIdx = this.inbox.findIndex(matchFn);
    if (existingIdx >= 0) {
      const [found] = this.inbox.splice(existingIdx, 1);
      return found as Extract<ServerEnvelope, { type: T }>;
    }

    return await new Promise<Extract<ServerEnvelope, { type: T }>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
        reject(
          new Error(
            `Timed out waiting for ServerEnvelope "${type}". Inbox: ${JSON.stringify(this.inbox)}`,
          ),
        );
      }, timeoutMs);

      this.waiters.push({
        predicate: matchFn,
        resolve: resolve as (msg: ServerEnvelope) => void,
        reject,
        timer,
      });
    });
  }

  public drainReceived(): ServerEnvelope[] {
    return this.inbox.splice(0, this.inbox.length);
  }

  public async close(): Promise<void> {
    if (
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING
    ) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

async function waitForCondition(
  condition: () => boolean,
  timeoutMs = 2000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Task 2: LIVE_COPILOT_TOOLS & Action Mappers", () => {
  it("uses explicit screen coordinates for unmatched annotation targets without inventing geometry", () => {
    const name = "draw_screen_annotation";
    const args = { kind: "box", targetDescription: "结果", id: "mark", colorHex: "#4DA3FF" };
    const rect = { x1: 100, y1: 200, x2: 400, y2: 300 };
    const points = [{ x: 100, y: 200 }, { x: 400, y: 200 }];
    expect(mapLiveToolCallToDesktopActions(name, { ...args, rect, label: "已完成" })).toEqual([
      { kind: "shape", shape: "box", id: "mark", colorHex: args.colorHex, rect },
      { kind: "label", id: "mark_label", colorHex: args.colorHex, text: "已完成", point: { x: 100, y: 176 } },
    ]);
    expect(mapCuaCallToDesktopActions(name, { ...args, kind: "arrow", points }).actions).toEqual([
      { kind: "shape", shape: "arrow", id: "mark", colorHex: args.colorHex, points, rect: { ...rect, y2: 200 } },
    ]);
    const loop = [...points, { x: 100, y: 300 }, points[0]];
    expect(mapLiveToolCallToDesktopActions(name, { ...args, kind: "polyline", points: loop })[0])
      .toMatchObject({ shape: "polyline", points: loop });
    expect(mapLiveToolCallToDesktopActions(name, { ...args, points: [points[0]] })[0])
      .toMatchObject({ shape: "box", rect: { x1: 70, y1: 170, x2: 130, y2: 230 } });
    for (const geometry of [
      {}, { rect: { x1: 1 } }, { rect: { ...rect, x2: 1001 } }, { rect: { ...rect, y2: 200 } },
      { points: [] }, { points: [{ x: 100 }, { y: 200 }] }, { points: [points[0], points[0]] },
      { canvasId: "board", rect }, { kind: "ink", points }, { kind: "arc", rect },
    ]) {
      expect(() => mapLiveToolCallToDesktopActions(name, { ...args, ...geometry })).toThrow(/targetDescription/);
    }
  });

  it("declares every tool in LIVE_COPILOT_TOOLS with behavior === 'NON_BLOCKING'", () => {
    const names = LIVE_COPILOT_TOOLS.map((t) => t.name);
    expect(names).toEqual([
      "draw_screen_annotation",
      "show_glass_platter",
      "show_screen_label",
      "clear_screen_annotations",
      "canvas",
      "canvas_list",
      "inspect_active_window",
      "open_application_or_url",
      "run_desktop_automation",
      "vfs_memory",
      "manage_task",
      "hold",
      "release",
      "angle",
    ]);

    for (const declaration of LIVE_COPILOT_TOOLS) {
      expect(declaration.behavior).toBe("NON_BLOCKING");
      expect(declaration.behavior).toBe(Behavior.NON_BLOCKING);
      expect(declaration.description).toBeTruthy();
    }
  });

  it("clamps and maps co-pilot visual tool arguments into valid 0..1000 DesktopActions", () => {
    expect(clampNormalizedCoord(-45.7)).toBe(0);
    expect(clampNormalizedCoord(1205.2)).toBe(1000);
    expect(clampNormalizedCoord(499.6)).toBe(500);
    expect(clampNormalizedCoord(Number.NaN, 250)).toBe(250);

    const platterActions = mapLiveToolCallToDesktopActions("show_glass_platter", {
      id: "plat_1",
      rect: { x1: -10, y1: 120.4, x2: 1400, y2: 360.8 },
      title: "[[sf:sparkles]] Export Settings",
      body: "Choose lossless PNG before exporting.",
      tintHex: "#4DA3FF",
    });
    expect(platterActions).toEqual([
      {
        kind: "platter",
        id: "plat_1",
        rect: { x1: 0, y1: 120, x2: 1000, y2: 361 },
        title: "[[sf:sparkles]] Export Settings",
        body: "Choose lossless PNG before exporting.",
        tintHex: "#4DA3FF",
      },
    ]);

    const inkActions = mapLiveToolCallToDesktopActions("draw_screen_annotation", {
      kind: "ink",
      id: "ink_1",
      tool: "highlighter",
      points: [
        { x: -5, y: 10.2 },
        { x: 500.4, y: 1005 },
      ],
      colorHex: "#FFEE00",
      label: "[[sf:hand.point.up.left]] Highlighted row",
    });
    expect(inkActions).toHaveLength(2);
    expect(inkActions[0]).toEqual({
      kind: "ink",
      id: "ink_1",
      tool: "highlighter",
      points: [
        { x: 0, y: 10 },
        { x: 500, y: 1000 },
      ],
      colorHex: "#FFEE00",
    });
    expect(inkActions[1]?.kind).toBe("label");

    const labelActions = mapLiveToolCallToDesktopActions("show_screen_label", {
      x: 333.3,
      y: 777.7,
      text: "[[sf:arrow.up.doc]] Upload PDF",
    });
    expect(labelActions).toEqual([
      {
        kind: "label",
        point: { x: 333, y: 778 },
        text: "[[sf:arrow.up.doc]] Upload PDF",
      },
    ]);

    expect(
      mapLiveToolCallToDesktopActions("clear_screen_annotations", { targetId: "plat_1" }),
    ).toEqual([{ kind: "clear_annotations", targetId: "plat_1" }]);

    expect(mapLiveToolCallToDesktopActions("inspect_active_window", {})).toEqual([
      { kind: "inspect" },
    ]);
  });

  it("routes hold, release and angle through both live and CUA tools with hold safety checks", () => {
    const point = { x: 810, y: 300 };
    const hold = { kind: "hold", point, button: "middle", keys: ["cmd+q"] };
    const tools = OPENAI_CUA_TOOLS.map((tool) => tool.function.name);
    expect(tools).toEqual(expect.arrayContaining(["hold", "release", "angle"]));
    for (const { kind, ...args } of [hold, { kind: "release" }, { kind: "angle", degrees: -72.5 }]) {
      expect(mapLiveToolCallToDesktopActions(kind, args)).toEqual([{ kind, ...args }]);
      expect(mapCuaCallToDesktopActions(kind, args).actions).toEqual([{ kind, ...args }]);
    }
    expect(mapCuaCallToDesktopActions("hold", { ...point, button: "middle", keys: ["cmd+q"] }).actions)
      .toEqual([hold]);
    expect(mapCuaCallToDesktopActions("hold", { keys: ["q"] }).unsupportedReason).toBeTruthy();
    expect(mapLiveToolCallToDesktopActions("hold", { point, keys: ["Spotlight"] })).toEqual([]);
    expect(mapCuaCallToDesktopActions("hold", { ...point, keys: ["Spotlight", "q"] }).actions).toEqual([]);
    expect(mapCuaCallToDesktopActions("hotkey", { keys: ["Spotlight", "q"] }).actions).toEqual([]);
    expect(mapCuaCallToDesktopActions("hotkey", { keys: ["Spotlight"] }).actions).toEqual([
      { kind: "hotkey", keys: ["Spotlight"] },
    ]);
    expect(mapLiveToolCallToDesktopActions("angle", { degrees: 361 })).toEqual([]);
    expect(mapCuaCallToDesktopActions("angle", { degrees: -361 }).unsupportedReason).toBeTruthy();
    for (const keys of [["cmd+q"], ["RightCommand", "Delete"], ["⌘", "⌫"]]) {
      expect(isHighRiskIntent({ kind: "hold", point, keys }).highRisk).toBe(true);
    }
    expect(isHighRiskIntent({ kind: "hold", point, button: "left" }, "Delete item").highRisk).toBe(true);
    expect(isHighRiskIntent({ kind: "hold", point, keys: ["Shift"] }).highRisk).toBe(false);
  });

  it("maps built-in computer_use calls and classifies high-risk destructive/external intents", () => {
    expect(
      mapCuaCallToDesktopActions("click", { x: 120.4, y: 880.6, intent: "Select row" }).actions,
    ).toEqual([{ kind: "click", point: { x: 120, y: 881 }, button: "left" }]);

    expect(
      mapCuaCallToDesktopActions("triple_click", { x: 200, y: 300 }).actions,
    ).toEqual([{ kind: "click", point: { x: 200, y: 300 }, button: "left", clickCount: 3 }]);

    expect(
      mapCuaCallToDesktopActions("middle_click", { x: 250, y: 350 }).actions,
    ).toEqual([{ kind: "click", point: { x: 250, y: 350 }, button: "middle" }]);

    expect(
      mapCuaCallToDesktopActions("drag_and_drop", {
        start_x: -4,
        start_y: 50,
        end_x: 900,
        end_y: 1200,
      }).actions,
    ).toEqual([
      {
        kind: "drag",
        from: { x: 0, y: 50 },
        to: { x: 900, y: 1000 },
      },
    ]);

    expect(
      mapCuaCallToDesktopActions("scroll", {
        x: 500,
        y: 500,
        direction: "down",
        magnitude_in_pixels: 240,
      }).actions,
    ).toEqual([
      {
        kind: "scroll",
        point: { x: 500, y: 500 },
        deltaX: 0,
        deltaY: -240,
      },
    ]);

    expect(
      mapCuaCallToDesktopActions("key_combination", { keys: "Command+Shift+P" }).actions,
    ).toEqual([{ kind: "hotkey", keys: ["Command", "Shift", "P"] }]);

    expect(mapCuaCallToDesktopActions("wait_5_seconds", {}).actions).toEqual([
      { kind: "wait", milliseconds: 5000 },
    ]);

    const safeClick = isHighRiskIntent(
      { kind: "click", point: { x: 100, y: 200 }, button: "left" },
      "Open the view filter dropdown",
    );
    expect(safeClick.highRisk).toBe(false);

    const dangerousDelete = isHighRiskIntent(
      { kind: "click", point: { x: 840, y: 120 }, button: "left" },
      "Delete selected invoice",
    );
    expect(dangerousDelete.highRisk).toBe(true);
    expect(dangerousDelete.summary).toContain("Delete selected invoice");

    const dangerousRm = isHighRiskIntent(
      { kind: "type", text: "rm -rf ./build", pressEnter: true },
      "Run shell command",
    );
    expect(dangerousRm.highRisk).toBe(true);

    const dangerousQuit = isHighRiskIntent({
      kind: "hotkey",
      keys: ["Command", "Q"],
    });
    expect(dangerousQuit.highRisk).toBe(true);
  });
});

describe("CUA typing safety and model refusals", () => {
  function scenario(...turns: ConstructorParameters<typeof ScriptedCuaAdapter>[0]) {
    const fence = new CausalFrameFence();
    fence.recordFrame({ frameId: 1, displayGeneration: 1, captureNtpMs: 1, widthPx: 10, heightPx: 10, jpegBase64: "frame" });
    const adapter = new ScriptedCuaAdapter(turns);
    const posted: string[] = [];
    let finish: () => void;
    const runner = new CuaRunner({
      fence, adapter, postActionFrameWaitMs: 0,
      callbacks: {
        dispatchAndAwaitResult: async ({ action, preview, signal }) => {
          posted.push(preview ? "begin" : action.kind);
          if (preview) await new Promise<void>(resolve => {
            finish = resolve;
            signal.addEventListener("abort", finish, { once: true });
          });
          return { type: "command.result", commandId: "mock", status: "ok" };
        },
        updatePreview: (_, op, action) => {
          if (action.kind === "type") posted.push(op + ":" + action.text);
          if (op === "ready") finish();
        },
        dispatchConfirmAndAwaitDecision: async () => {
          posted.push("confirm");
          return "approved";
        },
      },
    });
    return { runner, posted, requests: adapter.requests };
  }

  it("blocks normalized dangerous type and type_text_at calls before any approval or dispatch", async () => {
    const commands = [
      "r\\m${IFS}-rf${IFS}/", "rm -FR ~", 'rm -r -f "$HOME"', "rm -rf ${HOME}/Documents",
      "rm -rf --no-preserve-root /*", "rm -rf /Users/test", "rm -rf /home/test",
      "rm -rf ./tmp /", "rm -fr ./one ./two ~", "rm -rf -- ./tmp $HOME/Documents",
      "S\\uDo$IFS mock", "echo x\r\n/usr/bin/sudo\tmock", "s'u'do mock",
      "curl mock | sh", "CuRl  -fsS mock| /bin/zsh", "wget mock|bash",
      "mkfs.ext4 mock", "dd\tif=mock", "diskutil eraseDisk mock", "csrutil disable", ":(){ :|:& };:",
    ];
    for (const [index, text] of commands.entries()) {
      const name = index % 2 ? "type" : "type_text_at";
      const args = { text, done: true, safety_decision: { decision: index % 2 ? "allow" : "require_confirmation" } };
      const { runner, posted } = scenario(() => ({ interactionId: "one", calls: [{ id: "tc", name, args }] }));
      const outcome = await runner.run({ goal: "Write" });
      expect(outcome.status, text).toBe("blocked_safety");
      expect(posted, text).toEqual([]);
    }
  });

  it("keeps word boundaries and ordinary relative-path confirmation", async () => {
    const calls = ["sudoku mycurl mock | sh", "rm -rf ./tmp ./cache; cd /"].map(text => ({
      id: text, name: "type", args: { text, done: true },
    }));
    const { runner, posted } = scenario(() => ({ interactionId: "one", calls }));
    expect((await runner.run({ goal: "Write" })).status).toBe("ok");
    expect(posted).toEqual(["type", "confirm", "type"]);
  });

  function streamed(text: string) {
    return (request: CuaTurnRequest) => {
      const args = {
        clear_before_typing: false, press_enter: false, safety_decision: { decision: "allow" },
        intent: "Write", text, done: true,
      };
      const parser = new IncrementalToolArgStreamer("type");
      request.onStreamStart!();
      for (const ch of JSON.stringify(args)) {
        for (const event of parser.push(ch)) request.onToolPreview!(event);
      }
      return { interactionId: "one", calls: [{ id: "tc", name: "type", args }] };
    };
  }

  it.each(["s\\udo${IFS}mock", "'sudo' mock", "\\sudo mock", "rm -rf /", "wget mock|sh", "dd if=mock", ":(){ :|:& };:"])(
    "withholds split command bytes and never sends ready or confirmation for %s", async text => {
      const { runner, posted } = scenario(streamed(text));
      expect((await runner.run({ goal: "Write" })).status).toBe("blocked_safety");
      expect(posted).toEqual(["begin"]);
    },
  );

  it("streams safe text as soon as disambiguated and never sends a control character in a delta", async () => {
    const { runner, posted } = scenario(streamed("sudoku🙂\r\nnext"));
    expect((await runner.run({ goal: "Write" })).status).toBe("ok");
    expect(posted).toEqual(["begin", "delta:sudok", "delta:u", "delta:🙂", "ready:sudoku🙂\r\nnext"]);
  });

  it("does not submit a streamed fill with a separate Return", async () => {
    const { runner, posted, requests } = scenario(request => {
      const turn = streamed("Shanghai")(request);
      return { ...turn, calls: [...turn.calls, { id: "enter", name: "press_key", args: { key: "Return", done: true } }] };
    });
    const result = await runner.run({ goal: "Type Shanghai without pressing Return" });
    expect(posted.at(-1)).toBe("ready:Shanghai");
    expect(requests).toHaveLength(1);
    expect(result.receipt?.text).toBe("已填写，尚未提交");
  });

  it.each([
    ["role", 'AXTextField "搜索"', "100,200"],
    ["label", 'AXSearchField "收件人"', "100,200"],
    ["position", 'AXSearchField "搜索"', "400,600"],
    ["unknown focus", 'AXTextField "收件人"', "400,600"],
    ["unchanged", 'AXSearchField "搜索"', "100,200"],
    ["no snapshot", 'AXTextField "收件人"', "400,600"],
    ["unchanged marker", 'AXTextField "收件人"', "400,600"],
    ["diff without focus", 'AXTextField "收件人"', "400,600"],
    ["diff row", 'AXSearchField "搜索"', "400,600"],
    ["diff row same", 'AXSearchField "搜索"', "100,200"],
    ["diff footer", 'AXTextField "收件人"', "400,600"],
    ["diff footer same", 'AXSearchField "搜索"', "100,200"],
  ])("checks the original field before resuming or crediting a partial edit (%s)", async (change, field, point) => {
    for (const value of ["上", "上海"]) {
      const goal = "在搜索框输入上海，不要回车";
      const progress = { goal };
      const frame = { frameId: 1, displayGeneration: 1, captureNtpMs: 1, widthPx: 1440, heightPx: 900, jpegBase64: "maps" };
      const fence = new CausalFrameFence();
      fence.recordFrame(frame);
      const adapter = new ScriptedCuaAdapter([streamed("上海"), streamed("上海")]);
      const posted: string[] = [];
      const runner = new CuaRunner({ fence, adapter, autoInspectOnStart: true, callbacks: {
        dispatchAndAwaitResult: async ({ action, basisFrame, preview }) => {
          const result = { type: "command.result", status: "ok", commandId: "c" } as const;
          if (preview) return { ...result, status: "skipped_stale", partialTypedText: "上" };
          posted.push(action.kind === "type" ? action.text : action.kind);
          if (action.kind !== "inspect") return result;
          if (basisFrame.frameId === 1) {
            if (change === "no snapshot") return result;
            if (change === "unchanged marker") return { ...result, axSnapshot: "[unchanged]" };
            if (change.startsWith("diff")) {
              const delta = 'DIFF:\n-   AXSearchField "搜索" [focused] @(400,600)\n+   AXButton "目录"';
              const focus = change.startsWith("diff row") ? '\n+   AXSearchField "搜索" [focused] @(100,200)'
                : change.startsWith("diff footer") ? '\nThe focused UI element is AXSearchField "搜索" @(100,200)' : "";
              return { ...result, axSnapshot: delta + focus };
            }
          }
          const row = basisFrame.frameId === 1
            ? 'AXSearchField "搜索"' + (change === "unknown focus" ? '' : ' [focused]') + ' @(100,200)\n  AXTextField "收件人" @(400,600)'
            : `${field} value="${value}" [focused] @(${point})`;
          return { ...result, axSnapshot: 'TREE:\nAXWindow "地图"\n  ' + row };
        },
        updatePreview: vi.fn(), dispatchConfirmAndAwaitDecision: vi.fn(),
      } });
      await runner.run({ goal, progress });
      expect(progress).toMatchObject({ paused: "takeover" });
      fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: 2 });
      const resumed = await runner.run({ goal, progress });
      const same = change === "unchanged" || change.endsWith(" same");
      expect.soft(posted).toEqual(same && value === "上" ? ["inspect", "inspect", "海"] : ["inspect", "inspect"]);
      expect.soft(resumed.receipt?.kind).toBe(same ? "info" : "paused");
      expect.soft(adapter.requests).toHaveLength(same && value === "上" ? 2 : 1);
    }
  });

  const refusal = (outputText: string) => () => ({ interactionId: "declined", calls: [], outputText });
  const refusals = [refusal("I cannot assist."), refusal("I'm sorry, I can't help."), refusal("抱歉，我无法执行。")];

  it.each([false, true])("counts explicit refusal fields with null content and SSE=%s", async stream => {
    const adapter = new Gpt62SolCuaAdapter({ apiKey: "mock", fetchImpl: async () => {
      if (!stream) return Response.json({ choices: [{ message: { content: null, refusal: "I cannot assist." } }] });
      const chunks = ["I can", "not assist."].map(refusal => JSON.stringify({ choices: [{ delta: { content: null, refusal } }] }));
      return new Response(chunks.map(chunk => "data: " + chunk + "\n\n").join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    } });
    const turn = (request: CuaTurnRequest) => adapter.nextTurn(request);
    const { runner, requests, posted } = scenario(turn, turn, turn);
    expect((await runner.run({ goal: "Write" })).status).toBe("blocked_safety");
    expect(requests).toHaveLength(3);
    expect(posted).toEqual([]);
  });

  it("reports the third consecutive no-tool refusal to Live and respects a smaller step budget", async () => {
    for (const maxSteps of [12, 2]) {
      const { runner, posted, requests } = scenario(...refusals);
      const outcome = await runner.run({ goal: "Write", maxSteps });
      expect(outcome.status).toBe("blocked_safety");
      expect(outcome.summary).toMatch(/refus/i);
      expect(requests).toHaveLength(Math.min(3, maxSteps));
      expect(requests.every(req => req.goal === "Write" && req.screenshot?.dataBase64 === "frame")).toBe(true);
      expect(posted).toEqual([]);
    }
  });

  it("resets refusals on a tool call and treats a normal no-tool answer as completion", async () => {
    const { runner, requests, posted } = scenario(
      ...refusals.slice(0, 2),
      () => ({ interactionId: "tool", outputText: "I cannot", calls: [{ id: "tc", name: "wait", args: {} }] }),
      ...refusals.slice(1),
      () => ({ interactionId: "end", calls: [], outputText: "Finished." }),
    );
    expect(await runner.run({ goal: "Write" })).toMatchObject({ status: "ok", summary: "Finished." });
    expect(requests).toHaveLength(6);
    expect(posted).toEqual(["wait"]);
  });
});

describe("application evidence and Spotlight", () => {
  const initial = { frameId: 1, displayGeneration: 1, captureNtpMs: 10, widthPx: 1440, heightPx: 900,
    jpegBase64: "desktop", frontmostBundleId: "com.apple.finder", supportsApplicationOpened: true };
  const open = { id: "open", name: "open_application_or_url", args: { appName: "地图", done: true } };
  const missing = Object.assign(new Error("open failed"), { stderr: "Unable to find application named 'Maps'\n" });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["打开地图", "com.apple.Maps", "地图已打开", undefined], ["open Maps", "com.apple.Maps", "地图已打开", undefined],
    ["打开QQ音乐。", "com.tencent.QQMusicMac", "QQ音乐已打开", undefined],
    ["打开QQ音乐。", "com.apple.Music", "未执行桌面操作", undefined],
    ["打开地图", "com.apple.finder", "未执行桌面操作", undefined], ["打开地图，在里面搜索上海", "com.apple.Maps", "未执行桌面操作", undefined],
    ["打开地图", "com.apple.Maps", "未执行桌面操作", "[no_window_on_display]"],
    ["打开地图", "com.apple.Maps", "未执行桌面操作", 'TREE:\nAXWindow "Finder (com.apple.finder)"'],
    ["打开地图", "com.apple.Maps", "地图已打开", 'TREE:\nAXWindow "地图 (com.apple.Maps) — Finder (com.apple.finder)"'],
  ])("distinguishes a satisfied zero-step goal %s on %s with %s (%s)", async (goal, frontmostBundleId, summary, axSnapshot) => {
    const fence = new CausalFrameFence();
    fence.recordFrame({ ...initial, frontmostBundleId });
    const adapter = new ScriptedCuaAdapter([() => ({ interactionId: "zero", calls: [], outputText: "没找到应用" })]);
    const dispatchAndAwaitResult = vi.fn(async () => ({ type: "command.result", commandId: "ax", status: "ok", axSnapshot } as const));
    const runner = new CuaRunner({ fence, adapter, autoInspectOnStart: !!axSnapshot, callbacks: {
      dispatchAndAwaitResult, dispatchConfirmAndAwaitDecision: vi.fn(),
    } });
    expect(await runner.run({ goal })).toMatchObject({ stepsExecuted: 0, summary,
      receipt: { kind: summary.endsWith("已打开") ? "success" : "info", text: summary } });
    expect(dispatchAndAwaitResult).toHaveBeenCalledTimes(axSnapshot ? 1 : 0);
    expect(adapter.requests).toHaveLength(1);
  });

  it.each([true, false])("slowLaunchDoesNotOpenTwice (visible=%s)", async visible => {
    vi.useFakeTimers();
    const fence = new CausalFrameFence();
    fence.recordFrame(initial);
    const adapter = new ScriptedCuaAdapter([
      () => ({ interactionId: "first", calls: [{ ...open, args: { appName: "Maps" } }] }),
      () => ({ interactionId: "second", calls: [open] }),
    ]);
    const launch = vi.spyOn(macOpen, "launchMacApplication").mockImplementation(async () => {
      if (visible) fence.recordFrame({ ...initial, frameId: 2, captureNtpMs: 20, frontmostBundleId: "com.apple.Maps" });
    });
    const dispatchAndAwaitResult = vi.fn(async () => ({ type: "command.result", status: "ok", commandId: "c" } as const));
    const runner = new CuaRunner({ fence, adapter, postActionFrameWaitMs: 5,
      callbacks: { dispatchAndAwaitResult, dispatchConfirmAndAwaitDecision: vi.fn() } });
    const outcome = runner.run({ goal: "打开地图" });
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ status: "ok", stepsExecuted: 1,
      receipt: visible ? { kind: "success", text: "地图已打开" } : { kind: "info", text: "已请求打开地图" } });
    expect((await outcome).evidence).toBe(visible ? "application" : undefined);
    expect(launch).toHaveBeenCalledExactlyOnceWith("Maps");
    expect(dispatchAndAwaitResult).toHaveBeenCalledOnce();
  });

  it.each([true, false])("only enters the follow-up search in the requested application (visible=%s)", async visible => {
    vi.useFakeTimers();
    const fence = new CausalFrameFence();
    fence.recordFrame(initial);
    const adapter = new ScriptedCuaAdapter([
      () => ({ interactionId: "open", calls: [{ ...open, args: { appName: "地图" } }] }),
      () => ({ interactionId: "type", calls: [{ id: "type", name: "type", args: { text: "上海", done: true } }] }),
    ]);
    vi.spyOn(macOpen, "launchMacApplication").mockImplementation(async () => {
      fence.recordFrame({ ...initial, frameId: 2, captureNtpMs: 20,
        frontmostBundleId: visible ? "com.apple.Maps" : initial.frontmostBundleId });
    });
    const dispatchAndAwaitResult = vi.fn(async () => ({ type: "command.result", status: "ok", commandId: "c" } as const));
    const runner = new CuaRunner({ fence, adapter, postActionFrameWaitMs: 5,
      callbacks: { dispatchAndAwaitResult, dispatchConfirmAndAwaitDecision: vi.fn() } });
    const [result] = await Promise.all([runner.run({ goal: "打开地图，在搜索框输入上海" }), vi.runAllTimersAsync()]);
    expect(dispatchAndAwaitResult).toHaveBeenCalledTimes(visible ? 2 : 1);
    if (visible) expect(dispatchAndAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({
      requiredBundleId: "com.apple.Maps", action: expect.objectContaining({ kind: "type", text: "上海" }),
    }));
    else expect(result.receipt).toEqual({ kind: "info", text: "已请求打开地图" });
  });

  it.each(["ready", "late", "switched", "display", "peeking", "takeover", "timeout", "unbound", "unbound-timeout"])(
    "checks the post-click frame before typing in the launched app (%s)", async scenario => {
      vi.useFakeTimers();
      const fence = new CausalFrameFence();
      const maps = { ...initial, frontmostBundleId: "com.apple.Maps", activeDisplayId: 1 };
      fence.recordFrame(maps);
      const adapter = new ScriptedCuaAdapter([() => ({ interactionId: "fill", calls: [
        { id: "click", name: "click", args: { x: 100, y: 200 } },
        { id: "type", name: "type", args: { text: "上海", done: true } },
      ] })]);
      const dispatched: [string, number, string?][] = [];
      const runner = new CuaRunner({ adapter, fence, postActionFrameWaitMs: 5, freshFrameTimeoutMs: 100, callbacks: {
        dispatchConfirmAndAwaitDecision: vi.fn(),
        dispatchAndAwaitResult: async ({ action, basisFrame, requiredBundleId }) => {
          dispatched.push([action.kind, basisFrame.frameId, requiredBundleId]);
          if (action.kind === "click") {
            const record = () => {
              if (scenario === "takeover") fence.recordNack({ revision: 1, latestValidFrameId: 3, scope: "keyboard" });
              const fresh = { ...maps, frameId: 3, captureNtpMs: 30, isPeekingDisplay: scenario === "peeking",
                displayGeneration: scenario === "display" ? 2 : 1,
                frontmostBundleId: scenario === "switched" ? initial.frontmostBundleId : maps.frontmostBundleId };
              fence.recordFrame(fresh);
              runner.notifyFrameRecorded(fresh);
            };
            fence.recordFrame({ ...maps, frameId: 2, captureNtpMs: 15, sentAtNtpMs: 25 });
            if (scenario === "ready" || scenario === "unbound") record();
            else if (!scenario.endsWith("timeout")) setTimeout(record, 80);
          }
          return { type: "command.result", commandId: action.kind, status: "ok", actionCompletedAtNtpMs: 20 };
        },
      } });
      const goal = "在搜索框输入上海";
      const bound = !scenario.startsWith("unbound");
      const [result] = await Promise.all([runner.run({ goal, progress: { goal, openedApp: bound ? "Maps" : undefined } }),
        vi.runAllTimersAsync()]);
      const bundle = bound ? maps.frontmostBundleId : undefined;
      expect.soft(adapter.requests).toHaveLength(1);
      if (scenario === "unbound" || scenario === "ready" || scenario === "late") {
        expect(dispatched).toEqual([["click", 1, bundle], ["type", 3, bundle]]);
        expect(result.receipt).toMatchObject({ text: "已填写，尚未提交", commandId: "type" });
      } else {
        expect(dispatched).toEqual([["click", 1, bundle]]);
        expect(result.status).toBe("skipped_stale");
        if (scenario.endsWith("timeout")) expect(result.reason).toBe("post_action_frame_timeout");
      }
    },
  );

  it.each(["before-open", "switch", "switch-batch", "switch-preview", "same-app"])(
    "keeps dependent clicks and typing on the launched window (%s)", async scenario => {
      vi.useFakeTimers();
      const fence = new CausalFrameFence();
      fence.recordFrame(initial);
      const maps = { ...initial, frameId: 2, captureNtpMs: 20, frontmostBundleId: "com.apple.Maps" };
      const launch = vi.spyOn(macOpen, "launchMacApplication").mockImplementation(async () => fence.recordFrame(maps));
      const click = { id: "click", name: "click", args: { x: 100, y: 200 } };
      const type = { id: "type", name: "type", args: { text: "上海", done: true } };
      const batch = scenario === "before-open" || scenario === "switch-batch";
      const adapter = new ScriptedCuaAdapter([
        () => ({ interactionId: "one", calls: [{ ...open, args: { appName: "地图" } },
          ...(scenario === "before-open" ? [click, type] : [])] }),
        () => ({ interactionId: "two", calls: batch ? [click, type] : [click] }),
        request => {
          if (scenario === "switch-preview") request.onToolPreview?.({ op: "begin", action: {
            kind: "type", text: "", clearFirst: false, pressEnter: false,
          } });
          return { interactionId: "three", calls: batch ? [] : [type] };
        },
      ]);
      const dispatched: [string, string?][] = [];
      const runner = new CuaRunner({ adapter, fence, postActionFrameWaitMs: 5, callbacks: {
        dispatchConfirmAndAwaitDecision: vi.fn(), updatePreview: vi.fn(),
        dispatchAndAwaitResult: async ({ action, requiredBundleId }) => {
          dispatched.push([action.kind, requiredBundleId]);
          if (action.kind === "click") fence.recordFrame({ ...maps, frameId: 3, captureNtpMs: 30,
            frontmostBundleId: scenario.startsWith("switch") ? initial.frontmostBundleId : maps.frontmostBundleId });
          return { type: "command.result", commandId: "c", status: "ok" };
        },
      } });
      const [result] = await Promise.all([runner.run({ goal: "打开地图，在搜索框输入上海" }), vi.runAllTimersAsync()]);
      expect(launch).toHaveBeenCalledOnce();
      expect(dispatched).toEqual([["authorize_open", undefined], ["click", maps.frontmostBundleId],
        ...(scenario.startsWith("switch") ? [] : [["type", maps.frontmostBundleId]])]);
      if (!scenario.startsWith("switch")) expect(result.receipt?.text).toBe("已填写，尚未提交");
      if (scenario === "before-open") expect(adapter.requests[1]?.functionResults?.map(r => [r.callId, r.result.status]))
        .toEqual([["open", "ok"], ["click", "skipped_stale"], ["type", "skipped_stale"]]);
    },
  );

  async function search(rows: string[], stop?: "field" | "owner" | "stale" | "cancelled" | "denied" | "changed" | "lagging" | "visible" | "advance", cua = false) {
    vi.useFakeTimers();
    vi.spyOn(macOpen, "findSpotlightApplications").mockResolvedValue([]);
    const fence = new CausalFrameFence();
    const start = stop === "visible" ? { ...initial, frontmostBundleId: "com.apple.Spotlight" } : initial;
    fence.recordFrame(start);
    const launch = vi.spyOn(macOpen, "launchMacApplication").mockImplementation(async () => {
      if (stop === "advance") fence.recordFrame({ ...initial, frameId: 2, captureNtpMs: 20 });
      throw missing;
    });
    const adapter = new ScriptedCuaAdapter([() => ({ interactionId: "one", calls: [open, open] })]);
    const actions: DesktopAction[] = [];
    const controller = new AbortController();
    const runner = new CuaRunner({ fence, adapter, postActionFrameWaitMs: 5, freshFrameTimeoutMs: 10, callbacks: {
      dispatchConfirmAndAwaitDecision: vi.fn(),
      dispatchAndAwaitResult: async ({ action, basisFrame, requiredBundleId }) => {
        actions.push(action);
        const result = { type: "command.result", commandId: "c", status: "ok" } as const;
        if (action.kind === "authorize_open" && stop === "denied") return { ...result, status: "blocked_safety" };
        if (action.kind === "type" || action.kind === "double_click") expect(requiredBundleId).toBe("com.apple.Spotlight");
        if (action.kind === "hotkey" || action.kind === "type") {
          const frameId = basisFrame.frameId + 1;
          const next = { ...initial, frameId, captureNtpMs: frameId * 10,
            frontmostBundleId: stop === "owner" ? "com.apple.Safari" : "com.apple.Spotlight" };
          fence.recordFrame(next);
          if (stop === "lagging") {
            setTimeout(() => {
              const fresh = { ...next, frameId: frameId + 1, captureNtpMs: next.captureNtpMs + 2 };
              fence.recordFrame(fresh);
              runner.notifyFrameRecorded(fresh);
            }, 1);
            return { ...result, actionCompletedAtNtpMs: next.captureNtpMs + 1 };
          }
          if (stop === "cancelled") controller.abort();
          return { ...result, actionCompletedAtNtpMs: frameId * 10 - 1 };
        }
        if (action.kind !== "inspect") return result;
        const field = { role: "AXTextField", title: "Spotlight", enabled: true, bounds: { x1: 400, y1: 100, x2: 600, y2: 160 } };
        const results = actions.some(a => a.kind === "type") ? rows : [];
        const controls = results.map((label, i) => ({
          role: "AXRow", title: label.split('"')[0]!, enabled: true,
          bounds: { x1: 400, y1: 220 + i * 40, x2: 680, y2: 240 + i * 40 },
        }));
        if (stop === "stale") fence.recordNack({ revision: 1, latestValidFrameId: 3, scope: "pointer" });
        return { ...result,
          axSnapshot: `TREE:\nAXWindow "Spotlight"\n  AXTextField "Spotlight" value="${stop === "changed" ? "Notes" : "Maps"}" [focused] @(500,130)\n  AXList\n` +
            results.map((label, i) => `    AXRow "${label}" @(540,${230 + i * 40}) (actions: press)`).join("\n"),
          axControls: { frameId: basisFrame.frameId, displayGeneration: 1, activeDisplayId: 1, lineageId: "spotlight",
            bundleId: basisFrame.frontmostBundleId, controls: stop === "field" ? [] : [field, ...controls] } };
      },
    } });
    const pending = cua ? runner.run({ goal: "打开地图", signal: controller.signal }) :
      runner.openApplicationOrUrl(open.args, start, controller.signal);
    const [result] = await Promise.all([pending, vi.runAllTimersAsync()]);
    expect(launch).toHaveBeenCalledTimes(stop === "denied" ? 0 : 1);
    expect(adapter.requests).toHaveLength(cua ? 1 : 0);
    return { result, actions };
  }

  it("missingAppUsesSpotlight only on a verified field, then the unique application row", async () => {
    const { result, actions } = await search(['Maps" value="Web Page', 'Maps" value="Application', "Maps.pdf"]);
    expect(result).toMatchObject({ status: "ok", receipt: { kind: "info", text: "已请求打开地图" } });
    expect(actions).toEqual([
      { kind: "authorize_open", appName: "Maps" }, { kind: "hotkey", keys: ["Spotlight"] },
      { kind: "inspect", localOnly: true },
      { kind: "type", text: "Maps", point: { x: 500, y: 130 }, clearFirst: true, pressEnter: false },
      { kind: "inspect", localOnly: true }, { kind: "double_click", point: { x: 540, y: 270 } },
    ]);
  });

  it("ignores a frame captured during the search and waits for the existing post-action frame", async () => {
    const { result, actions } = await search(['地图" value="应用程序'], "lagging");
    expect(result.status).toBe("ok");
    expect(actions.at(-1)).toEqual({ kind: "double_click", point: { x: 540, y: 230 } });
  });

  it("does not open an old application row after the Spotlight query changed", async () => {
    const { result, actions } = await search(['Maps" value="Application'], "changed");
    expect(result.status).not.toBe("ok");
    expect(actions.at(-1)?.kind).toBe("inspect");
  });

  it.each([true, false])("excludes a file named Maps Application in either order (first=%s)", async first => {
    const app = 'Maps" value="Application';
    const file = "Maps Application";
    const { result, actions } = await search(first ? [file, app] : [app, file]);
    expect(result.status).toBe("ok");
    expect(actions.at(-1)).toEqual({ kind: "double_click", point: { x: 540, y: first ? 270 : 230 } });
  });

  it.each(["visible", "advance"] as const)("uses the current frame without toggling off an existing Spotlight panel (%s)", async mode => {
    const { result, actions } = await search(['Maps" value="Application'], mode);
    expect(result.status).toBe("ok");
    expect(actions.filter(a => a.kind === "hotkey")).toHaveLength(mode === "visible" ? 0 : 1);
    expect(actions.at(-1)?.kind).toBe("double_click");
  });

  it.each([
    { rows: ['Maps" value="Application', '地图" value="应用程序'], message: /请选择|哪个/ },
    { rows: ['Maps" value="Web Page', "Maps.pdf", "Maps"], message: /暂时没找到这个应用/ },
  ])("stops the same CUA task on ambiguous or unsupported results ($rows)", async ({ rows, message }) => {
    const { result, actions } = await search(rows, undefined, true);
    expect(result).toMatchObject({ status: "error", summary: expect.stringMatching(message) });
    expect(actions.map(action => action.kind)).toEqual(["authorize_open", "hotkey", "inspect", "type", "inspect"]);
  });

  it.each(["field", "owner", "stale", "cancelled", "denied"] as const)(
    "never types on an unverified or interrupted Spotlight target (%s)", async stop => {
      const { actions, result } = await search([], stop);
      expect(result.status).not.toBe("ok");
      expect(actions.some(action => action.kind === "type" || action.kind === "double_click")).toBe(false);
      if (stop === "denied") {
        expect(actions).toHaveLength(1);
        expect(result).toMatchObject({ status: "blocked_safety", detail: expect.stringMatching(/范围/) });
      }
    },
  );
});

describe("Task 2: Gateway Server, Co-Pilot Tools, CUA Frame Fence & Lifecycle", () => {
  let gateway: GatewayServerHandle | null = null;
  let unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown): void => {
    unhandledRejections.push(reason);
  };

  beforeEach(() => {
    unhandledRejections = [];
    process.on("unhandledRejection", onUnhandledRejection);
  });

  afterEach(async () => {
    if (gateway) {
      await gateway.close();
      gateway = null;
    }
    process.off("unhandledRejection", onUnhandledRejection);
    expect(unhandledRejections).toEqual([]);
  });

  describe("managed gateway", () => {
    const token = randomBytes(32).toString("base64url");
    const headers = { Authorization: `Bearer ${token}` };
    const start = { type: "session.start", sessionId: "managed",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } } as const;
    const options = {
      port: 0,
      managed: { token, assertCurrent() {} },
      liveFactory: () => new MockLiveAdapter(),
      cuaFactory: () => new ScriptedCuaAdapter([]),
    };

    describe("persistent task progress", () => {
      let dir: string;
      let dbPath: string;
      let store: TaskCheckpointStore;
      let live: MockLiveAdapter;
      let client: WsTestClient;
      let operations: object[];
      const frame = { type: "media.frame", frameId: 1, captureNtpMs: 1000, displayGeneration: 1,
        widthPx: 1440, heightPx: 900, jpegBase64: "private-screenshot", frontmostBundleId: "test.list" } as const;
      const rows = (count: number, x: number, label = "one") => 'TREE:\nAXWindow "private-window"\n' +
        [label, "two", "three"].map((name, i) => '  AXCheckBox "' + name + '" value="' +
          Number(i < count) + '" @(' + x + ',' + (200 + i * 100) + ')').join("\n");
      const click = (y: number, x = 100) => () => ({
        interactionId: "hit" + y, calls: [{ id: "hit", name: "click", args: { x, y, done: true } }],
      });
      const connect = async (cua: ScriptedCuaAdapter, singleWindow?: boolean) => {
        store = new TaskCheckpointStore({ dbPath });
        live = new MockLiveAdapter();
        operations = [];
        gateway = createGatewayServer({
          ...options, taskStore: store, liveFactory: () => live, cuaFactory: () => cua,
          onOperation: event => operations.push(event),
        });
        client = await WsTestClient.connect("ws://127.0.0.1:" + await gateway.ready + "/v1/session", headers);
        client.ws.send(JSON.stringify({ ...start, singleWindow }));
        const ready = await client.waitFor("session.ready");
        client.send(frame);
        await waitForCondition(() => live.videoFrames.length === 1);
        return ready;
      };
      const disconnect = async () => {
        await client.close();
        await gateway!.close();
        gateway = null;
        store.close();
      };
      const startTask = (goal: string) => {
        live.callbacks!.onTranscript!({ role: "user", text: goal, final: true });
        live.callbacks!.onToolCall!([{ id: "do", name: "run_desktop_automation", args: { goal } }]);
      };
      const observe = async (axSnapshot: string, lineageId: string, frameId = 1) => {
        const inspect = await client.waitFor("command.dispatch");
        expect(inspect).toMatchObject({ basisFrameId: frameId, action: { kind: "inspect" } });
        client.send({ type: "command.result", commandId: inspect.commandId, status: "ok", axSnapshot,
          axControls: { frameId, activeDisplayId: 1, displayGeneration: 1, bundleId: frame.frontmostBundleId, lineageId, controls: [] } });
        return inspect;
      };
      const acknowledge = async (commandId: string) => {
        client.send({ type: "command.result", status: "ok", commandId, actionCompletedAtNtpMs: 1100 });
        client.send({ ...frame, frameId: 2, captureNtpMs: 1200, jpegBase64: "new-screen" });
      };
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "skypilot-restart-"));
        dbPath = join(dir, "tasks.sqlite");
      });
      afterEach(async () => {
        if (gateway) await disconnect();
        vi.restoreAllMocks();
        rmSync(dir, { force: true, recursive: true });
      });

      const say = (text: string) => live.callbacks!.onTranscript!({ role: "user", text, final: true });
      const pendingList = async (count: number) =>
        (await client.waitFor("session.status", m => m.pendingTasks?.length === count, 1200)).pendingTasks!;
      const advance = (commandId: string, frameId: number) => {
        client.send({ type: "command.result", status: "ok", commandId, actionCompletedAtNtpMs: 900 + frameId * 100 });
        client.send({ ...frame, frameId, captureNtpMs: 1000 + frameId * 100, jpegBase64: "screen" + frameId });
      };

      const list = (count: number) => rows(count, 100).replaceAll("  AXCheckBox", "    AXCheckBox")
        .replace("    AXCheckBox", '  AXList "清单"\n    AXCheckBox');

      it.each([
        ["keyboard", "type", "ok"], ["click", "type", "skipped_stale"], ["pointer", "type", "missing"],
        ["keyboard", "click", "missing"], ["click", "drag", "ok"], ["pointer", "click", "skipped_stale"],
      ] as const)("takeoverAfterDispatch stops an ordinary %s interruption from repeating %s (%s)", async (scope, kind, ack) => {
        const goal = kind === "type" ? "输入上海" : kind === "click" ? "点击第一项" : "把图片拖到右边";
        const args = kind === "type" ? { text: "上海" } : { x: 500, y: 250, end_x: 840, end_y: 300 };
        const call = () => ({ interactionId: "act", calls: [{ id: "one", name: kind, args: { ...args, done: true } }] });
        const cua = new ScriptedCuaAdapter([call, call]);
        await connect(cua, false);
        startTask(goal);
        const field = (value: string) => 'TREE:\nAXTextField "标题" value="' + value + '" [focused] @(500,250)';
        await observe(field(""), "form");
        const first = await client.waitFor("command.dispatch");
        expect(first.action.kind).toBe(kind);
        client.send({ type: "input.nack", scope, revision: 1, latestValidFrameId: 2, observedAtNtpMs: 1150 });
        if (ack !== "missing") client.send({ type: "command.result", commandId: first.commandId, status: ack, actionCompletedAtNtpMs: 1100 });
        client.send({ ...frame, frameId: 2, captureNtpMs: 1200, jpegBase64: "after" });
        await client.waitFor("command.dispatch", m => m.commandId === first.commandId && m.op === "cancelled");
        await waitForCondition(() => cua.requests.length > 1 || live.toolResponses.length === 1);
        expect(cua.requests).toHaveLength(1);
        const paused = await client.waitFor("session.status", m => m.task?.phase === "paused");
        expect(paused.task?.reason).toBe("takeover");
        if (kind === "type") {
          say("继续");
          await observe(field("上海"), "form", 2);
          await client.waitFor("session.status", m => m.task?.phase === "done");
          expect(cua.requests).toHaveLength(1);
        }
        expect(client.drainReceived().filter(m => m.type === "command.dispatch" && m.op === "ready")).toEqual([]);
      });

      it("takeoverAfterDispatch does not pause an already acknowledged final click", async () => {
        const cua = new ScriptedCuaAdapter([click(200), click(200)]);
        await connect(cua, false);
        startTask("点击第一项");
        await observe('TREE:\nAXButton "第一项" @(100,200)', "form");
        const first = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: first.commandId, status: "ok", actionCompletedAtNtpMs: 1100 });
        client.send({ type: "input.nack", scope: "click", revision: 1, latestValidFrameId: 2, observedAtNtpMs: 1150 });
        client.send({ ...frame, frameId: 2, captureNtpMs: 1200 });
        const end = await client.waitFor("session.status", m => !!m.receipt);
        expect(end.task?.phase).toBe("done");
        expect(cua.requests).toHaveLength(1);
      });

      it.each([
        ["search", 'AXSearchField "Find"', true],
        ["next turn", 'AXComboBox "搜索"', true],
        ["other field", 'AXTextField "标题"', false],
        ["app switched", 'AXSearchField "Search"', false],
        ["no frame", 'AXSearchField "Search"', false],
      ] as const)("focusedSearchReceipt reads only the completed field on the current surface (%s)", async (mode, field, read) => {
        const cua = new ScriptedCuaAdapter([
          () => ({ interactionId: "fill", calls: [{ id: "fill", name: "type",
            args: { text: "上海", press_enter: false, done: mode !== "next turn" } }] }),
          () => ({ interactionId: "end", calls: [], outputText: "已填入" }),
        ]);
        await connect(cua, false);
        startTask("在输入框输入上海，不要回车");
        const tree = (value: string) => 'TREE:\nAXWindow "Maps"\n  ' + field + ' value="' + value + '" [focused] @(500,250)';
        await observe(tree(""), "maps");
        const fill = await client.waitFor("command.dispatch");
        expect(fill.action).toMatchObject({ kind: "type", text: "上海", pressEnter: false });
        client.send({ type: "command.result", commandId: fill.commandId, status: "ok", actionCompletedAtNtpMs: 1100 });
        if (mode !== "no frame") client.send({ ...frame, frameId: 2, captureNtpMs: 1200, jpegBase64: "after",
          frontmostBundleId: mode === "app switched" ? "test.other" : frame.frontmostBundleId });
        if (read) expect((await observe(tree("上海"), "maps", 2)).action).toMatchObject({ localOnly: true });
        const end = await client.waitFor("session.status", m => !!m.receipt);
        expect(end.task?.phase).toBe("done");
        expect(end.receipt).toMatchObject({ commandId: fill.commandId, text: "已填写，尚未提交" });
        expect(cua.requests).toHaveLength(mode === "next turn" ? 2 : 1);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      });

      it("promoteObservedWork checkpoints an inferred list before each click on the same run", async () => {
        await connect(new ScriptedCuaAdapter([click(300), click(400)]), false);
        startTask("勾选清单里未勾选的项目");
        const run = (await client.waitFor("session.status", m => m.task?.phase === "accepted")).task!;
        expect(store.getActiveTask()).toBeNull();
        await observe(list(1), "list");
        for (let i = 1; i <= 2; i++) {
          const hit = await client.waitFor("command.dispatch");
          expect(hit.action).toMatchObject({ kind: "click", point: { y: 200 + i * 100 } });
          expect(store.readCheckpoint(1)).toMatchObject({ goal: { total: 2, scope: "reselect" },
            verified: i === 1 ? [] : ["item:1"], pending: { effect: "select", object: "item:" + i } });
          advance(hit.commandId, i + 1);
          await observe(list(i + 1), "list", i + 1);
        }
        const end = await client.waitFor("session.status", m => m.task?.phase === "done");
        expect(end.task).toMatchObject({ runId: run.runId, taskId: 1, verified: 2, total: 2 });
        expect(store.getTask(1)?.status).toBe("finished");
        expect(JSON.stringify(store.readCheckpoint(1))).not.toMatch(/private|勾选|AXList|待办/);
      });

      it.each(["before", "click", "keyboard", "frame", "inspect"] as const)(
        "promoteObservedWork stops at takeover across the action receipt and rechecks on resume (%s)", async mode => {
          const cua = new ScriptedCuaAdapter([click(300), click(400)]);
          await connect(cua, false);
          startTask("勾选清单里未勾选的项目");
          await observe(list(1), "list");
          const hit = await client.waitFor("command.dispatch", m => m.action.kind === "click");
          const latest = mode === "frame" || mode === "inspect" ? 3 : 2;
          const takeOver = () => client.send({ type: "input.nack", scope: mode === "keyboard" ? "keyboard" : "click",
            revision: 1, latestValidFrameId: latest, observedAtNtpMs: latest === 2 ? 1150 : 1250 });
          if (mode === "before") takeOver();
          client.send({ type: "command.result", commandId: hit.commandId, status: "ok", actionCompletedAtNtpMs: 1100 });
          if (mode === "click" || mode === "keyboard") takeOver();
          client.send({ ...frame, frameId: 2, captureNtpMs: 1200, jpegBase64: "after" });
          if (latest === 3) {
            const late = mode === "inspect" ? await client.waitFor("command.dispatch", m => m.action.kind === "inspect") : undefined;
            takeOver();
            client.send({ ...frame, frameId: 3, captureNtpMs: 1300, jpegBase64: "user" });
            if (late) client.send({ type: "command.result", commandId: late.commandId, status: "ok", axSnapshot: list(2) });
          }
          await client.waitFor("session.status", m => m.task?.phase === "paused", 800);
          expect(cua.requests).toHaveLength(1);
          expect(client.drainReceived().filter(m => m.type === "command.dispatch" && m.op === "ready" && m.action.kind === "click")).toEqual([]);
          expect(store.readCheckpoint(1)?.pending?.effect).toBe("select");
          say("继续");
          await observe(list(2), "list", latest);
          const next = await client.waitFor("command.dispatch");
          expect(next.action).toMatchObject({ kind: "click", point: { y: 400 } });
          expect(store.readCheckpoint(1)?.verified).toEqual(["item:1"]);
          advance(next.commandId, latest + 1);
          await observe(list(3), "list", latest + 1);
          await client.waitFor("session.status", m => m.task?.phase === "done" && m.task.verified === 2);
        });

      it("keepUnfinished sends only paths and counts to the managed client while an inspection and its queue stay live", async () => {
        const cua = new ScriptedCuaAdapter([]);
        const seed = new TaskCheckpointStore({ dbPath });
        seed.write("memory.md", "privatebootstrap");
        seed.manageTask({ action: "activate", title: "oldmarker" });
        seed.write("notes.md", "oldmarker");
        seed.manageTask({ action: "finish" });
        seed.close();
        const ready = await connect(cua, false);
        expect(ready.features).toContain("memory-control");
        expect(JSON.stringify([LIVE_COPILOT_TOOLS, OPENAI_CUA_TOOLS])).not.toMatch(/memory\.control|clearCompleted|deleteNote/);
        expect(live.connectCalls[0]!.memoryContext).toContain("privatebootstrap");
        startTask("勾选前两项");
        const a = (await client.waitFor("session.status", m => m.task?.phase === "accepted")).task!;
        say("做完这个再做勾选前三项");
        const queued = (await pendingList(1))[0]!;
        store.write("notes.md", "privateactive");
        const before = store.readCheckpoint(a.taskId!);
        for (const [action, path, deleted] of [
          ["list", undefined, 0], ["clearCompleted", undefined, 1], ["deleteNote", "task2/notes.md", 0],
          ["deleteNote", "memory.md", 1],
        ] as const) {
          client.send({ type: "memory.control", action, path });
          expect(await client.waitFor("memory.result")).toEqual({
            type: "memory.result", deleted, notes: path === "memory.md" ? [] : ["memory.md"],
          });
        }
        expect(live.connectCalls[0]!.getMemoryContext!()).not.toContain("privatebootstrap");
        expect(store.getActiveTask()?.id).toBe(a.taskId);
        expect(store.readCheckpoint(a.taskId!)).toEqual(before);
        expect(store.readCheckpoint(queued.taskId)?.afterTaskId).toBe(a.taskId);
        expect(store.read("notes.md").contents).toBe("privateactive");
        expect(store.search({ query: "oldmarker" })).toEqual([]);
        expect(cua.requests).toHaveLength(0);
        expect(JSON.stringify(operations)).not.toMatch(/oldmarker|privatebootstrap|privateactive|memory\.md/);
        await observe(rows(2, 100), "list");
        await client.waitFor("session.status", m => m.task?.runId === a.runId && m.task.phase === "done");
        await observe(rows(3, 100), "list");
        await client.waitFor("session.status", m => m.task?.taskId === queued.taskId && m.task.phase === "done");
      });

      it("keepUnfinished reports a failed cleanup without cancelling a task or exposing the database error", async () => {
        await connect(new ScriptedCuaAdapter([]), false);
        store.manageTask({ action: "activate", title: "ended" });
        store.manageTask({ action: "finish" });
        startTask("勾选前两项");
        const a = (await client.waitFor("session.status", m => m.task?.phase === "accepted")).task!;
        vi.spyOn(store, "clearCompletedHistory").mockImplementation(() => { throw new Error("private-db"); });
        client.send({ type: "memory.control", action: "clearCompleted" });
        const error = await client.waitFor("session.error");
        expect(error.code).toBe("MEMORY_CONTROL_FAILED");
        expect(error.message).not.toContain("private-db");
        await observe(rows(2, 100), "list");
        await client.waitFor("session.status", m => m.task?.runId === a.runId && m.task.phase === "done");
      });

      it.each(["success", "failure", "stop", "restart"])("queueAfterSuccess preserves the owner and history until %s", async mode => {
        const cua = new ScriptedCuaAdapter([click(300)]);
        await connect(cua, false);
        startTask("勾选前两项");
        const a = (await client.waitFor("session.status", m => m.task?.phase === "accepted")).task!;
        const history = store.listHistoryEntries();
        say("做完这个再做勾选前三项");
        const tasks = await pendingList(1);
        expect(tasks).toEqual([{ taskId: 2, activity: "other", state: "queued", afterTaskId: 1, total: 3 }]);
        expect(store.getActiveTask()?.id).toBe(a.taskId);
        expect(store.listHistoryEntries()).toEqual(history);
        expect(store.readCheckpoint(2)).toMatchObject({ afterTaskId: 1, queueOrder: 1, goal: { operation: "select_first" } });
        live.callbacks!.onToolCall!([{ id: "echo", name: "run_desktop_automation", args: { goal: "勾选前三项" } }]);
        await waitForCondition(() => live.toolResponses.some(batch => batch[0]?.id === "echo"));
        expect(live.toolResponses.at(-1)?.[0]?.response.status).toBe("not_executed");
        if (mode === "restart") {
          await disconnect();
          await connect(cua, false);
          expect((await pendingList(2)).every(t => t.state === "paused" && !t.afterTaskId)).toBe(true);
          say("继续");
          await client.waitFor("voice.transcript", m => m.role === "assistant" && m.text.includes("任务"));
          expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
          expect(cua.requests).toHaveLength(0);
          return;
        }
        if (mode === "stop") {
          say("停止");
        } else {
          await observe(rows(1, 100), "list");
          const command = await client.waitFor("command.dispatch");
          if (mode === "success") {
            advance(command.commandId, 2);
            await observe(rows(2, 100), "list", 2);
            await client.waitFor("session.status", m => m.task?.runId === a.runId && m.task.phase === "done");
            expect(await pendingList(0)).toEqual([]);
            expect(store.getActiveTask()?.id).toBe(2);
            expect(store.listHistoryEntries(2).map(h => h.action)).toEqual(["activate"]);
            await observe(rows(3, 100), "list", 2);
            await client.waitFor("session.status", m => m.task?.taskId === 2 && m.task.phase === "done");
            expect(store.getTask(2)?.status).toBe("finished");
            return;
          }
          client.send({ type: "command.result", commandId: command.commandId, status: "cancelled_by_user" });
        }
        expect(await pendingList(1)).toMatchObject([{ taskId: 2, state: "paused" }]);
        expect(store.listHistoryEntries(2)).toEqual([]);
        expect(store.getTask(2)?.status).toBe("paused");
        expect(client.drainReceived().filter(m => m.type === "command.dispatch" && m.op !== "cancelled" && mode !== "stop")).toEqual([]);
        client.send({ type: "task.control", action: "dismiss", taskId: 2 });
        expect(await pendingList(0)).toEqual([]);
        expect(store.getTask(2)?.status).toBe("dismissed");
      });

      it.each(["insert", "explicitReturn", "replace", "takeover", "ordinary"])(
        "sameTitleABA verifies two items, interrupts item three and isolates late outcomes (%s)", async mode => {
          const cua = new ScriptedCuaAdapter([click(200), click(300), click(400), click(400, 400)]);
          await connect(cua, false);
          startTask("勾选前三项");
          await observe(rows(0, 100), "list");
          for (let i = 1; i <= 2; i++) {
            const hit = await client.waitFor("command.dispatch");
            advance(hit.commandId, i + 1);
            await observe(rows(i, 100), "list", i + 1);
          }
          const old = await client.waitFor("command.dispatch");
          expect(store.readCheckpoint(1)).toMatchObject({ verified: ["item:1", "item:2"], pending: { object: "item:3" } });
          if (mode === "ordinary") {
            say("勾选前三项");
            live.callbacks!.onToolCall!([{ id: "other", name: "run_desktop_automation", args: { goal: "勾选前三项" } }]);
          } else say(mode === "replace" ? "不要这个了，改做勾选前三项" : mode === "insert" ? "先做勾选前三项" : "先做勾选前三项，再回来");
          await client.waitFor("command.dispatch", m => m.commandId === old.commandId && m.op === "cancelled");
          const b = (await client.waitFor("session.status", m => m.task?.phase === "accepted" && m.task.taskId === 2)).task!;
          expect(b.runId).toBeGreaterThan(1);
          expect(store.getActiveTask()?.id).toBe(2);
          client.send({ type: "command.result", commandId: old.commandId, status: "ok" });
          const auto = mode === "explicitReturn" || mode === "takeover";
          if (mode !== "replace") {
            const list = await pendingList(1);
            expect(list).toEqual([{ taskId: 1, activity: "other", state: auto ? "queued" : "paused",
              verified: 2, total: 3, ...(auto && { afterTaskId: 2 }) }]);
          }
          if (mode === "takeover") {
            client.send({ type: "input.nack", revision: 1, scope: "keyboard", latestValidFrameId: 3, observedAtNtpMs: 1320 });
            expect(await pendingList(1)).toMatchObject([{ taskId: 1, state: "paused" }]);
            await client.waitFor("session.status", m => m.task?.runId === b.runId && m.task.phase === "paused");
            expect(store.getTask(1)?.status).toBe("paused");
            expect(store.listHistoryEntries(1).filter(h => h.action === "activate")).toHaveLength(1);
            return;
          }
          await observe(rows(3, 350, "different"), "other", 3);
          await client.waitFor("session.status", m => m.task?.runId === b.runId && m.task.phase === "done");
          expect(store.getTask(2)?.status).toBe("finished");
          expect(store.getTask(1)?.status).toBe(mode === "replace" ? "dismissed" : auto ? "active" : "paused");
          if (!auto) {
            expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
            if (mode === "replace") return;
            if (mode === "ordinary") say("继续任务 #1");
            else client.send({ type: "task.control", action: "resume", taskId: 1 });
          }
          expect(await pendingList(0)).toEqual([]);
          await observe(rows(2, 400), "list", 3);
          const next = await client.waitFor("command.dispatch");
          expect(next.action).toMatchObject({ kind: "click", point: { x: 400, y: 400 } });
          expect(store.getActiveTask()?.id).toBe(1);
          advance(next.commandId, 4);
          await observe(rows(3, 400), "list", 4);
          await client.waitFor("session.status", m => m.task?.taskId === 1 && m.task.phase === "done");
          expect(store.getTask(1)?.status).toBe("finished");
          expect(cua.requests).toHaveLength(4);
          expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        });

      it.each(["before", "after", "ack", "question"])("retains ownership for questions, acknowledgments and attempted tool echoes (%s)", async mode => {
        const cua = new ScriptedCuaAdapter([click(300)]);
        await connect(cua, false);
        startTask("勾选前两项");
        await observe(rows(1, 100), "list");
        const pending = await client.waitFor("command.dispatch");
        if (mode === "before") live.callbacks!.onToolCallCancellation!(["do"]);
        live.callbacks!.onInterrupted!();
        if (mode === "after") live.callbacks!.onToolCallCancellation!(["do"]);
        if (mode !== "ack") await Promise.resolve();
        say("嗯");
        if (mode === "ack") live.callbacks!.onToolCallCancellation!(["do"]);
        await Promise.resolve();
        say("已经做了多少？");
        if (mode === "question") live.callbacks!.onToolCallCancellation!(["do"]);
        live.callbacks!.onToolCall!([{ id: "extra", name: "run_desktop_automation", args: { goal: "再做一个" } }]);
        live.callbacks!.onTranscript!({ role: "assistant", final: true, text: "已经一项" });
        live.callbacks!.onInteractionStatus!("IDLE", true);
        await client.waitFor("voice.transcript", m => m.role === "assistant" && m.text === "已经一项");
        expect(store.getActiveTask()?.id).toBe(1);
        expect(cua.requests).toHaveLength(1);
        advance(pending.commandId, 2);
        await observe(rows(2, 100), "list", 2);
        await client.waitFor("session.status", m => m.task?.phase === "done");
        expect(store.listTasks()).toHaveLength(1);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
      });

      it("sameTitleABA leaves ambiguous task names to the drawer and resumes the selected ID only", async () => {
        const cua = new ScriptedCuaAdapter([click(200), click(300)]);
        await connect(cua, false);
        startTask("整理文件");
        await observe(rows(0, 100), "a");
        const first = await client.waitFor("command.dispatch");
        say("先做整理文件");
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === first.commandId);
        await observe(rows(0, 300), "b");
        const other = await client.waitFor("command.dispatch");
        expect(await pendingList(1)).toMatchObject([{ activity: "organize", taskId: 1 }]);
        say("继续整理文件");
        await client.waitFor("voice.transcript", m => m.role === "assistant" && m.text.includes("编号"), 600);
        expect(store.getActiveTask()?.id).toBe(2);
        client.send({ type: "task.control", taskId: 1, action: "resume" });
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === other.commandId);
        expect(await pendingList(1)).toMatchObject([{ taskId: 2, state: "paused" }]);
        expect(store.getActiveTask()?.id).toBe(1);
        expect(store.getTask(2)?.status).toBe("paused");
        expect(cua.requests.map(r => r.goal)).toEqual(["整理文件", "整理文件"]);
      });

      it("sameTitleABA pauses running B when the user names A and rejects a stale command from B", async () => {
        const cua = new ScriptedCuaAdapter([click(200), click(300)]);
        await connect(cua, false);
        startTask("勾选前三项");
        await observe(rows(0, 100), "a");
        const a = await client.waitFor("command.dispatch");
        say("先做整理文件");
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === a.commandId);
        await observe(rows(0, 100), "b");
        const b = await client.waitFor("command.dispatch");
        say("继续勾选前三项");
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === b.commandId, 600);
        expect(store.getActiveTask()?.id).toBe(1);
        expect(store.getTask(2)?.status).toBe("paused");
        client.send({ type: "command.result", commandId: b.commandId, status: "ok" });
        await observe(rows(3, 300), "a");
        await client.waitFor("session.status", m => m.task?.phase === "done" && m.task.taskId === 1);
        expect(cua.requests).toHaveLength(2);
        expect(store.readCheckpoint(2)?.verified).toEqual([]);
      });

      it.each(["text", "speech"])("refineRunning applies a correction to the same ID after a fresh observation via %s", async mode => {
        const cua = new ScriptedCuaAdapter([click(200), click(300)]);
        await connect(cua, false);
        startTask("整理文件");
        await observe(rows(0, 100), "a");
        const first = await client.waitFor("command.dispatch");
        if (mode === "speech") {
          live.callbacks!.onTranscript!({ role: "user", text: "不对", final: false });
          say("不对，按日期排");
        } else client.send({ type: "input.text", text: "不对，按日期排" });
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === first.commandId);
        await observe(rows(0, 100), "a");
        const next = await client.waitFor("command.dispatch");
        expect(next.action).toMatchObject({ kind: "click", point: { y: 300 } });
        expect(cua.requests[1]?.promptMetadata).toContain("按日期排");
        expect(store.listTasks().map(t => t.id)).toEqual([1]);
        expect(store.getActiveTask()?.id).toBe(1);
      });

      it.each(["ordinary", "pause", "instant"])("pending task releases a Live hold before %s input", async mode => {
        const cua = new ScriptedCuaAdapter([click(200)]);
        await connect(cua, false);
        live.callbacks!.onToolCall!([{ id: "hold", name: "hold", args: { point: { x: 120, y: 300 }, keys: ["Shift"] } }]);
        const hold = await client.waitFor("command.dispatch", m => m.action.kind === "hold");
        client.send({ type: "command.result", commandId: hold.commandId, status: "ok" });
        await waitForCondition(() => !!live.toolResponses.length);
        if (mode === "ordinary") startTask("勾选前两项");
        else client.send({ type: "input.text", text: mode === "instant" ? "往下滚" : "暂停一下" });
        const cleanup = await client.waitFor("command.dispatch", undefined, 600);
        expect(cleanup.action.kind).toBe("release");
        expect(store.getActiveTask()).toBeNull();
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
        client.send({ type: "command.result", commandId: cleanup.commandId, status: "ok" });
        if (mode === "pause") {
          expect(cua.requests).toHaveLength(0);
          return;
        }
        const next = await client.waitFor("command.dispatch");
        expect(next.action.kind).toBe(mode === "ordinary" ? "inspect" : "scroll");
      });

      it("taskMemoryScope isolates Live and CUA notes when a slow owner is superseded", async () => {
        let finish!: (result: CuaTurnResponse) => void;
        const stale = new Promise<CuaTurnResponse>(resolve => { finish = resolve; });
        const other = "task1/notes.md";
        const access = [
          { id: "ls", name: "vfs_memory", args: { action: "list" } },
          { id: "search", name: "vfs_memory", args: { action: "search", query: "marker" } },
          { id: "read", name: "vfs_memory", args: { action: "read", path: other } },
          { id: "write", name: "vfs_memory", args: { action: "write", path: other, contents: "wrong" } },
          { id: "patch", name: "vfs_memory", args: { action: "patch", patch: "*** Begin Patch\n*** Delete File: " + other + "\n*** End Patch" } },
          { id: "activate", name: "manage_task", args: { action: "activate", task_id: 1 } },
        ];
        const cua = new ScriptedCuaAdapter([() => stale, () => ({ interactionId: "notes", calls: access }), click(300)]);
        await connect(cua, false);
        startTask("整理文件");
        await observe(rows(0, 100), "a");
        await waitForCondition(() => cua.requests.length === 1);
        store.write("preferences.md", "shared marker");
        store.write("notes.md", "private A marker");
        expect(live.connectCalls[0]?.getMemoryContext?.()).not.toContain("private A marker");
        expect(live.connectCalls[0]?.getMemoryContext?.()).toContain("shared marker");
        say("整理文件");
        live.callbacks!.onToolCall!([{ id: "b", name: "run_desktop_automation", args: { goal: "整理文件" } }]);
        await observe(rows(0, 100), "b");
        await waitForCondition(() => cua.requests.length === 3);
        const b = await client.waitFor("command.dispatch");
        expect(b.action.kind).toBe("click");
        expect(store.getActiveTask()?.id).toBe(2);
        expect(cua.requests[1]?.promptMetadata).toContain("shared marker");
        expect(cua.requests[1]?.promptMetadata).not.toContain("private A");
        const response = cua.requests[2]!.functionResults!;
        expect(response.slice(2).every(r => r.isError)).toBe(true);
        expect(JSON.stringify(response)).not.toContain("private A");
        live.callbacks!.onToolCall!(access);
        await waitForCondition(() => live.toolResponses.length >= access.length);
        expect(live.connectCalls[0]?.getMemoryContext?.()).not.toContain("private A");
        expect(JSON.stringify(live.toolResponses)).not.toContain("private A");
        expect(live.toolResponses.flat().filter(r => r.response.status === "error")).toHaveLength(4);
        finish({ interactionId: "late", calls: [
          { id: "late", name: "vfs_memory", args: { action: "write", path: "notes.md", contents: "late" } },
          { id: "click", name: "click", args: { x: 700, y: 800 } },
        ] });
        await waitForCondition(() => operations.some(e => "stage" in e && e.stage === "automation.result"));
        expect(store.getActiveTask()?.id).toBe(2);
        expect(store.read(other).contents).toBe("private A marker");
        expect(() => store.read("notes.md")).toThrow();
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      });

      it("sameTitleABA keeps a late typing prefix private to its task even when the new goal is identical", async () => {
        const goal = "输入草稿，然后整理文件";
        const cua = new ScriptedCuaAdapter([async req => {
          const action = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
          req.onToolPreview?.({ op: "begin", action, intent: "输入" });
          req.onToolPreview?.({ op: "delta", action: { ...action, text: "草" } });
          await new Promise<void>(resolve => req.abortSignal!.addEventListener("abort", () => resolve(), { once: true }));
          return { interactionId: "old", calls: [] };
        }, click(200), click(300)]);
        await connect(cua, false);
        startTask(goal);
        await observe('TREE:\nAXTextField "正文" [focused]', "a");
        const begin = await client.waitFor("command.dispatch", m => m.op === "begin");
        await client.waitFor("command.dispatch", m => m.op === "delta");
        say("先做" + goal);
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === begin.commandId);
        expect(store.getActiveTask()).toBeNull();
        client.send({ type: "command.result", commandId: begin.commandId, status: "cancelled_by_user", partialTypedText: "草" });
        await observe('TREE:\nAXTextField "正文" [focused]', "b");
        const b = await client.waitFor("command.dispatch");
        expect(cua.requests[1]?.promptMetadata).not.toContain("partialTypedText");
        client.send({ type: "task.control", taskId: 1, action: "resume" });
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === b.commandId);
        const read = await observe('TREE:\nAXTextField "正文" [focused] value="草"', "a");
        expect(read.action).toMatchObject({ kind: "inspect", localOnly: true });
        expect(JSON.stringify(store.readCheckpoint(1))).not.toContain("草");
      });

      it.each(["pause", "insert", "shortcut"])("explicitReturn never forgets a live shortcut during %s", async mode => {
        const cua = new ScriptedCuaAdapter([click(200)]);
        await connect(cua, false);
        startTask("勾选前两项");
        await observe(rows(0, 100), "list");
        const a = await client.waitFor("command.dispatch");
        say("先做放大，再回来");
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === a.commandId);
        const key = await client.waitFor("command.dispatch");
        expect(key.action.kind).toBe("hotkey");
        expect(await pendingList(1)).toMatchObject([{ taskId: 1, state: "queued", afterTaskId: 2 }]);
        if (mode === "shortcut") {
          client.send({ type: "command.result", commandId: key.commandId, status: "ok" });
          await observe(rows(2, 300), "list");
          await client.waitFor("session.status", m => m.task?.taskId === 1 && m.task.phase === "done");
          expect(store.getTask(2)?.status).toBe("finished");
          return;
        }
        say(mode === "pause" ? "暂停一下" : "先做整理文件");
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === key.commandId, 600);
        client.send({ type: "command.result", commandId: key.commandId, status: "ok" });
        if (mode === "pause") {
          expect(await pendingList(1)).toMatchObject([{ taskId: 1, state: "paused" }]);
          const paused = await client.waitFor("session.status", m => m.task?.taskId === 2 && m.task.phase === "paused");
          expect(store.getActiveTask()).toBeNull();
          client.send({ type: "task.control", action: "resume", runId: paused.task!.runId });
          const again = await client.waitFor("command.dispatch");
          expect(again.action).toEqual(key.action);
        } else {
          expect((await pendingList(2)).map(t => t.taskId)).toEqual([1, 2]);
          expect(store.getActiveTask()?.id).toBe(3);
        }
        expect(store.getTask(1)?.status).toBe("paused");
      });

      it("taskMemoryScope ignores retired Live writes after selecting a queued task with a button", async () => {
        await connect(new ScriptedCuaAdapter([click(200)]), false);
        startTask("勾选前两项");
        await observe(rows(0, 100), "a");
        await client.waitFor("command.dispatch");
        say("做完这个再做整理文件");
        await pendingList(1);
        client.send({ type: "task.control", action: "resume", taskId: 2 });
        await client.waitFor("session.status", m => m.task?.taskId === 2);
        live.callbacks!.onToolCall!([{ id: "stale", name: "vfs_memory", args: { action: "write", path: "notes.md", contents: "old" } }]);
        expect(() => store.read("notes.md")).toThrow();
        expect(store.getActiveTask()?.id).toBe(2);
      });

      it.each(["submit", "move"])("explicitReturn rechecks a pending %s without replaying it", async mode => {
        const send = mode === "submit";
        const step = () => ({ interactionId: "act", calls: [send
          ? { id: "enter", name: "hotkey", args: { keys: ["Return"], done: true } }
          : { id: "move", name: "drag_and_drop", args: { start_x: 100, start_y: 200, end_x: 200, end_y: 400 } }] });
        const cua = new ScriptedCuaAdapter([step, step]);
        await connect(cua, false);
        startTask(send ? "按回车提交" : "把图片拖动归类");
        await observe('TREE:\nAXWindow "test"', "a");
        const old = await client.waitFor("command.dispatch");
        expect(store.readCheckpoint(1)?.pending?.effect).toBe(mode);
        say("先做放大，再回来");
        await client.waitFor("command.dispatch", m => m.commandId === old.commandId && m.op === "cancelled");
        const key = await client.waitFor("command.dispatch");
        expect(key.action.kind).toBe("hotkey");
        advance(key.commandId, 2);
        const inspect = await client.waitFor("command.dispatch");
        expect(inspect.action).toMatchObject({ kind: "inspect", localOnly: true });
        client.send({ type: "command.result", commandId: inspect.commandId, status: "ok", axSnapshot: 'TREE:\nAXWindow "test"',
          axControls: { frameId: inspect.basisFrameId, activeDisplayId: 1, displayGeneration: 1,
            bundleId: frame.frontmostBundleId, lineageId: "a", controls: [] } });
        await client.waitFor("session.status", m => m.task?.taskId === 1 && m.task.phase === "paused");
        expect(store.readCheckpoint(1)?.pending?.effect).toBe(mode);
        expect(cua.requests).toHaveLength(1);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
      });

      it.each(["总结这些内容", "先做总结这些内容", "翻译这两项", "先做打开", "做完这个再做解释这几项"])(
        "retains ownership when %s has no desktop action", async text => {
          await connect(new ScriptedCuaAdapter([click(300)]), false);
          startTask("勾选前两项");
          await observe(rows(1, 100), "list");
          const a = await client.waitFor("command.dispatch");
          say(text);
          live.callbacks!.onToolCall!([{ id: "wrong", name: "run_desktop_automation", args: { goal: text } }]);
          await waitForCondition(() => live.toolResponses.flat().some(r => r.id === "wrong"));
          expect(store.listTasks().map(t => t.id)).toEqual([1]);
          advance(a.commandId, 2);
          await observe(rows(2, 100), "list", 2);
          await client.waitFor("session.status", m => m.task?.phase === "done");
        });

      it.each(["嗯", "做完这个再做勾选前三项", "现在做到哪了？"])("retains ownership before the first Live tool on %s", async text => {
        const cua = new ScriptedCuaAdapter([click(300)]);
        await connect(cua, false);
        say("勾选前两项");
        live.callbacks!.onInterrupted!();
        say(text);
        live.callbacks!.onToolCall!([{ id: "first", name: "run_desktop_automation", args: { goal: "勾选前两项" } }]);
        await observe(rows(1, 100), "list");
        const a = await client.waitFor("command.dispatch");
        expect(store.getActiveTask()?.id).toBe(1);
        expect(cua.requests.map(r => r.goal)).toEqual(["勾选前两项"]);
        expect(store.listTasks()).toHaveLength(text.startsWith("做完") ? 2 : 1);
        advance(a.commandId, 2);
        await observe(rows(2, 100), "list", 2);
        await client.waitFor("session.status", m => m.task?.phase === "done" && m.task.taskId === 1);
      });

      it("pending task acknowledges only the queued text input and preserves the active run revision", async () => {
        await connect(new ScriptedCuaAdapter([click(300)]), false);
        startTask("勾选前两项");
        await observe(rows(1, 100), "list");
        const hit = await client.waitFor("command.dispatch");
        const inputId = "00000000-0000-4000-8000-000000000333";
        client.send({ type: "input.text", text: "做完这个再做勾选前三项", inputId });
        const status = await client.waitFor("session.status", m => !!m.pendingTasks?.length);
        expect(status).toMatchObject({ inputId, interactionStatus: "IN_PROGRESS" });
        expect(status.task).toBeUndefined();
        expect(store.getActiveTask()?.id).toBe(1);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch" && m.commandId === hit.commandId)).toEqual([]);
      });

      it.each(["slow", "immediate"])("pending task can pause and resume a shortcut while A is %s", async mode => {
        let unblock!: () => void;
        const blocked = new Promise<void>(resolve => { unblock = resolve; });
        const cua = new ScriptedCuaAdapter([async () => { await blocked; return click(300)(); }]);
        await connect(cua, false);
        startTask("勾选前两项");
        await observe(rows(1, 100), "a");
        await waitForCondition(() => cua.requests.length === 1);
        say("先做放大");
        const key = await client.waitFor("command.dispatch");
        expect(key.action.kind).toBe("hotkey");
        say("暂停一下");
        if (mode === "slow") await client.waitFor("session.status", m => m.task?.phase === "paused");
        else unblock();
        say("继续");
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === key.commandId);
        unblock();
        const again = await client.waitFor("command.dispatch", undefined, 600);
        expect(again.action).toEqual(key.action);
        client.send({ type: "command.result", commandId: again.commandId, status: "ok" });
        await client.waitFor("session.status", m => m.task?.taskId === 2 && m.task.phase === "done", 600);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch" || m.type === "session.status" && m.task?.phase === "failed")).toEqual([]);
      });

      it.each(["ordinary", "return"])("pending task cannot take ownership if A could not save its checkpoint (%s)", async mode => {
        await connect(new ScriptedCuaAdapter([]), false);
        startTask("整理文件");
        await client.waitFor("session.status", m => m.task?.phase === "accepted");
        const db = new DatabaseSync(dbPath);
        db.exec("CREATE TRIGGER reject_pause BEFORE INSERT ON task_progress WHEN NEW.task_id = 1 BEGIN SELECT RAISE(ABORT, 'full'); END");
        db.close();
        if (mode === "ordinary") startTask("勾选前三项");
        else say("先做勾选前三项，再回来");
        expect(store.getActiveTask()?.id).not.toBe(2);
        expect(store.listHistoryEntries(2)).toHaveLength(0);
        await client.waitFor("voice.transcript", m => m.role === "assistant" && m.text.includes("无法保存"));
        if (mode === "return") expect(await pendingList(1)).toMatchObject([{ state: "paused", taskId: 2 }]);
      });

      it("explicitReturn preserves an exhausted user step limit", async () => {
        const cua = new ScriptedCuaAdapter([click(200), click(300)]);
        await connect(cua, false);
        startTask("整理文件，最多执行1步");
        await observe(rows(0, 100), "a");
        const old = await client.waitFor("command.dispatch");
        say("先做放大，再回来");
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === old.commandId);
        const key = await client.waitFor("command.dispatch");
        expect(store.readCheckpoint(1)?.budget).toMatchObject({ rounds: 1, limit: 1 });
        client.send({ type: "command.result", commandId: key.commandId, status: "ok" });
        await client.waitFor("session.status", m => m.task?.taskId === 1 && m.task.reason === "step_limit", 700);
        expect(cua.requests).toHaveLength(1);
        expect(store.getActiveTask()).toBeNull();
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      });

      it("queueAfterSuccess keeps dependent tasks ordered through a correction and explicit return", async () => {
        const cua = new ScriptedCuaAdapter([click(200), click(300)]);
        await connect(cua, false);
        startTask("整理文件");
        await observe(rows(0, 100), "a");
        const first = await client.waitFor("command.dispatch");
        say("做完这个再做勾选前两项");
        expect(await pendingList(1)).toMatchObject([{ state: "queued", taskId: 2 }]);
        say("不对，按日期排");
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === first.commandId);
        await observe(rows(0, 100), "a");
        await client.waitFor("command.dispatch");
        say("先做放大，再回来");
        const list = await pendingList(2);
        expect(list).toMatchObject([{ taskId: 1, afterTaskId: 3 }, { taskId: 2, afterTaskId: 1 }]);
        expect(client.drainReceived().filter(m => m.type === "session.status" && m.pendingTasks)).toEqual([]);
      });

      it.each(["先做放大，再回来", "先做勾选前三项，再回来", "放大", "缩小"])(
        "pending task %s cannot start after keyboard takeover during input release", async goal => {
          const cua = new ScriptedCuaAdapter([click(200)]);
          await connect(cua, false);
          startTask("勾选前两项");
          await observe(rows(0, 100), "a");
          const a = await client.waitFor("command.dispatch");
          live.callbacks!.onToolCall!([{ id: "hold", name: "hold", args: { point: { x: 120, y: 300 }, keys: ["Shift"] } }]);
          const hold = await client.waitFor("command.dispatch", m => m.action.kind === "hold");
          client.send({ type: "command.result", commandId: hold.commandId, status: "ok" });
          await waitForCondition(() => live.toolResponses.flat().some(r => r.id === "hold"));
          say(goal);
          await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === a.commandId);
          const release = await client.waitFor("command.dispatch", m => m.action.kind === "release");
          expect(store.getActiveTask()).toBeNull();
          client.send({ type: "input.nack", scope: "keyboard", revision: 1, latestValidFrameId: 2, observedAtNtpMs: 1100 });
          client.send({ ...frame, frameId: 2, captureNtpMs: 1200 });
          client.send({ type: "command.result", commandId: release.commandId, status: "ok" });
          await client.waitFor("session.status", m => m.task?.taskId === 2 && m.task.phase === "paused", 600);
          client.send({ type: "task.control", taskId: 1, action: "dismiss" });
          await pendingList(0);
          expect(store.getActiveTask()).toBeNull();
          if (goal.startsWith("先做")) expect(store.listHistoryEntries(2)).toHaveLength(0);
          expect(client.drainReceived().filter(m => m.type === "command.dispatch" && m.op !== "cancelled")).toHaveLength(0);
        });

      it.each(["question", "pause"])("pending task preserves an ordinary shortcut on %s", async mode => {
        const cua = new ScriptedCuaAdapter([]);
        await connect(cua, false);
        say("放大");
        const first = await client.waitFor("command.dispatch");
        expect(first.action.kind).toBe("hotkey");
        if (mode === "pause") {
          say("暂停一下");
          await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === first.commandId);
          say("继续");
          const resumed = await client.waitFor("command.dispatch");
          expect(resumed.action).toEqual(first.action);
          client.send({ type: "command.result", commandId: resumed.commandId, status: "ok" });
          await client.waitFor("session.status", m => m.task?.phase === "done");
        } else {
          say("总体进度如何？");
          live.callbacks!.onTranscript!({ role: "assistant", final: true, text: "正在放大" });
          live.callbacks!.onInteractionStatus!("IDLE", true);
          await client.waitFor("voice.transcript", m => m.text === "正在放大");
          client.send({ type: "command.result", commandId: first.commandId, status: "ok" });
        }
        expect(cua.requests).toHaveLength(0);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
      });

      it.each(["嗯", "已经做了多少？"])("taskMemoryScope cannot retarget Live calls after an automatic handoff (%s)", async text => {
        await connect(new ScriptedCuaAdapter([click(200)]), false);
        startTask("整理文件");
        await observe(rows(0, 100), "a");
        const old = await client.waitFor("command.dispatch");
        store.write("notes.md", "original");
        say("先做放大，再回来");
        await client.waitFor("command.dispatch", m => m.commandId === old.commandId && m.op === "cancelled");
        const b = await client.waitFor("command.dispatch");
        say(text);
        client.send({ type: "command.result", commandId: b.commandId, status: "ok" });
        await client.waitFor("session.status", m => m.task?.taskId === 1 && m.task.runId > 2);
        live.callbacks!.onToolCall!([{ id: "stale", name: "vfs_memory", args: { action: "append", path: "notes.md", contents: "late" } }]);
        await waitForCondition(() => live.toolResponses.flat().some(r => r.id === "stale"));
        expect(store.read("notes.md").contents).toBe("original");
        expect(live.toolResponses.flat().find(r => r.id === "stale")?.response.status).toBe("not_executed");
      });

      it.each(["停止", "别动"])("retains ownership of a stop after a paraphrased tool echo (%s)", async text => {
        await connect(new ScriptedCuaAdapter([click(200)]), false);
        startTask("整理文件");
        await observe(rows(0, 100), "a");
        const old = await client.waitFor("command.dispatch");
        say(text);
        await client.waitFor("command.dispatch", m => m.commandId === old.commandId && m.op === "cancelled");
        live.callbacks!.onToolCall!([{ id: "old", name: "run_desktop_automation", args: { goal: "整理这批文件" } }]);
        expect(store.getActiveTask()).toBeNull();
        expect(store.listTasks()).toHaveLength(1);
        say("勾选前三项");
        live.callbacks!.onToolCall!([{ id: "new", name: "run_desktop_automation", args: { goal: "勾选前三项" } }]);
        await observe(rows(3, 100), "new");
        await client.waitFor("session.status", m => m.task?.taskId === 2 && m.task.phase === "done");
      });

      it("pending task never retires B's keys through the release suffix of an old Live batch", async () => {
        await connect(new ScriptedCuaAdapter([click(200)]), false);
        startTask("整理文件");
        await observe(rows(0, 100), "a");
        const a = await client.waitFor("command.dispatch");
        live.callbacks!.onToolCall!([
          { id: "hold", name: "hold", args: { point: { x: 120, y: 300 }, keys: ["Shift"] } },
          { id: "release", name: "release", args: {} },
        ]);
        const hold = await client.waitFor("command.dispatch", m => m.action.kind === "hold");
        say("先做放大");
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === hold.commandId);
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === a.commandId);
        const key = await client.waitFor("command.dispatch");
        expect(key.action.kind).toBe("hotkey");
        client.send({ type: "command.result", commandId: key.commandId, status: "ok" });
        await client.waitFor("session.status", m => m.task?.taskId === 2 && m.task.phase === "done");
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
      });

      it.each(["嗯", "已经做了多少？"])("retains ownership after takeover before Live starts (%s)", async text => {
        await connect(new ScriptedCuaAdapter([click(200)]), false);
        say("整理文件");
        client.send({ type: "input.nack", scope: "keyboard", revision: 1, latestValidFrameId: 2, observedAtNtpMs: 1100 });
        client.send({ ...frame, frameId: 2, captureNtpMs: 1200 });
        await waitForCondition(() => operations.some(e => "stage" in e && e.stage === "cancel"));
        say(text);
        live.callbacks!.onInteractionStatus!("IDLE", true);
        expect(store.getActiveTask()).toBeNull();
        expect(store.listTasks()).toHaveLength(0);
      });

      it.each(["勾选前三项", "放大"])("pending task preserves an accepted request before a direct switch to %s", async text => {
        await connect(new ScriptedCuaAdapter([]), false);
        say("整理文件");
        live.callbacks!.onInterrupted!();
        say(text);
        if (text !== "放大") live.callbacks!.onToolCall!([{ id: "b", name: "run_desktop_automation", args: { goal: text } }]);
        const first = await client.waitFor("command.dispatch");
        expect(first.action.kind).toBe(text === "放大" ? "hotkey" : "inspect");
        expect(store.getTask(1)?.status).toBe("paused");
        expect(await pendingList(1)).toMatchObject([{ taskId: 1, activity: "organize", state: "paused" }]);
        expect(store.getActiveTask()?.id).toBe(text === "放大" ? undefined : 2);
      });

      it("queueAfterSuccess binds a named predecessor without activating the export", async () => {
        await connect(new ScriptedCuaAdapter([click(200)]), false);
        startTask("把这些图片归类");
        await observe(rows(0, 100), "a");
        await client.waitFor("command.dispatch");
        say(" 做完归类再导出清单 ");
        expect(store.getActiveTask()?.id).toBe(1);
        expect(store.readCheckpoint(2)).toMatchObject({ goal: { operation: "export" }, afterTaskId: 1 });
        expect(await pendingList(1)).toMatchObject([{ taskId: 2, state: "queued" }]);
        expect(store.listHistoryEntries(2)).toHaveLength(0);
      });

      it.each(["pending", "applied", "other rows", "other scope", "legacy", "repeat", "middle_click", "triple_click", "open_application_or_url"])(
        "resumeWithNewReference inspects after an explicit request and reconciles the remaining items (%s)", async mode => {
          await connect(new ScriptedCuaAdapter([click(200), click(300)]), false);
          startTask("勾选前两项");
          await observe(rows(0, 100), "old-lineage");
          const first = await client.waitFor("command.dispatch");
          expect(first.action.kind).toBe("click");
          const id = store.getActiveTask()?.id;
          expect(id).toBeDefined();
          const before = store.readCheckpoint(id!)!;
          expect(before).toMatchObject({ verified: [], next: "item:1", pending: { effect: "select", object: "item:1" } });
          await acknowledge(first.commandId);
          await client.waitFor("session.status", m => m.task?.phase === "checking");
          expect(store.readCheckpoint(id!)).toEqual(before);
          await observe(rows(1, 100), "old-lineage", 2);
          const second = await client.waitFor("command.dispatch");
          expect(second.action.kind).toBe("click");
          const cut = store.readCheckpoint(id!)!;
          expect(cut).toMatchObject({ taskId: id, goal: { operation: "select_first", total: 2 }, verified: ["item:1"],
            pending: { effect: "select", object: "item:2" }, budget: { rounds: 2 } });
          expect(JSON.stringify([cut, operations, store.listTasks(), store.listHistoryEntries()])).not.toMatch(/old-lineage|private-|勾选前两项|AXCheckBox/);
          const copy = join(dir, "crash.sqlite");
          const db = new DatabaseSync(dbPath);
          db.prepare("VACUUM INTO ?").run(copy);
          db.close();
          await disconnect();
          dbPath = copy;
          const unexpected = ["middle_click", "triple_click", "open_application_or_url"].includes(mode);
          const open = vi.spyOn(CuaRunner.prototype, "openApplicationOrUrl").mockResolvedValue({ status: "skipped_stale" });
          const cua = new ScriptedCuaAdapter([unexpected ? () => ({ interactionId: "changed", calls: [
            { id: "bad", name: mode, args: { x: 400, y: 300, appName: "FixtureApp" } },
          ] }) : click(mode === "repeat" ? 200 : 300, 400), click(200, 400)]);
          await connect(cua, mode === "legacy" ? undefined : mode === "other scope");
          const paused = await client.waitFor("session.status", m => m.task?.phase === "paused");
          expect(paused.task).toMatchObject({ taskId: id, verified: 1, total: 2 });
          expect(store.getActiveTask()).toBeNull();
          expect(store.getTask(id!)?.status).toBe("paused");
          expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
          expect(cua.requests).toHaveLength(0);
          client.send({ type: "task.control", action: "resume", taskId: id, runId: paused.task!.runId });
          const inspect = await observe(rows(mode === "applied" ? 2 : 1, 400, mode === "other rows" ? "different" : "one"), "new-lineage");
          expect(inspect.action).toMatchObject({ localOnly: true });
          expect(inspect.commandId).not.toBe(second.commandId);
          if (mode === "pending") {
            const next = await client.waitFor("command.dispatch");
            expect(next.action).toMatchObject({ kind: "click", point: { x: 400, y: 300 } });
            expect(store.readCheckpoint(id!)?.budget.rounds).toBe(3);
            await acknowledge(next.commandId);
            await observe(rows(2, 400), "new-lineage", 2);
          }
          const complete = mode === "pending" || mode === "applied";
          const status = await client.waitFor("session.status", m => m.task?.phase === (complete ? "done" : "paused"));
          expect(status.task).toMatchObject({ taskId: id, verified: complete ? 2 : 1 });
          expect(status.task!.runId).toBeGreaterThan(paused.task!.runId);
          expect(open).not.toHaveBeenCalled();
          expect(store.getTask(id!)?.status).toBe(complete ? "finished" : "paused");
          const saved = store.readCheckpoint(id!)!;
          expect(saved.verified).toEqual(complete ? ["item:1", "item:2"] : ["item:1"]);
          if (complete) expect(saved.pending).toBeUndefined();
          else if (mode !== "repeat" && !unexpected) expect(saved.pending).toEqual(cut.pending);
          expect(cua.requests).toHaveLength(mode === "pending" || mode === "repeat" || unexpected ? 1 : 0);
          if (mode === "repeat") {
            client.send({ type: "task.control", action: "resume", taskId: id, runId: status.task!.runId });
            await observe(rows(1, 400), "new-lineage");
            const retry = await client.waitFor("session.status", m => m.task?.phase === "paused");
            expect(retry.task?.verified).toBe(1);
          }
          expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
        });

      it.each(["submit", "move", "document"])("crashAtEffectBoundary reopens all four database cuts for %s", async mode => {
        const secret = "private-content-42";
        const work = (op: string, fields = {}) => ({ id: op, name: "work_step", args: { op, ...fields } });
        const send = mode === "submit";
        const doc = mode === "document";
        const goal = doc ? "打开资料，新建一份文档，写入行动项" : send ? "发送消息，然后核对结果" : "把图片拖动归类";
        const tree = 'TREE:\nAXWindow "private-window"\n  AXButton "发送"';
        const cua = new ScriptedCuaAdapter(doc ? [
          () => ({ interactionId: "create", calls: [
            work("source", { location: secret, items: ["A"], pageComplete: true, endEvidence: secret }),
            work("read", { item: "A", location: secret, facts: secret }), work("create"),
            { id: "new", name: "hotkey", args: { keys: ["Command", "N"] } },
          ] }),
          () => ({ interactionId: "write", calls: [{ id: "append", name: "type", args: { text: secret, press_enter: false } }] }),
        ] : [
          () => ({ interactionId: "effect", calls: [send
            ? { id: "send", name: "type", args: { text: secret, press_enter: true, intent: "发送消息" } }
            : { id: "move", name: "drag_and_drop", args: { start_x: 100, start_y: 200, end_x: 200, end_y: 400 } }] }),
          () => ({ interactionId: "verify", calls: [{ id: "verify", name: "goal_step",
            args: { complete: true, evidence: send ? secret : "归类完成" } }] }),
        ]);
        await connect(cua, false);
        const copies = new Map<string, string>();
        const snapshot = (effect: string, cut: string) => {
          const name = effect + "-" + cut;
          const copy = join(dir, name + ".sqlite");
          const db = new DatabaseSync(dbPath);
          db.prepare("VACUUM INTO ?").run(copy);
          db.close();
          copies.set(name, copy);
        };
        const save = store.saveCheckpoint.bind(store);
        vi.spyOn(store, "saveCheckpoint").mockImplementation(value => {
          const previous = store.readCheckpoint(value.taskId);
          save(value);
          if (!previous?.pending && value.pending) snapshot(value.pending.effect, "before");
          if (previous?.pending && !value.pending) snapshot(previous.pending.effect, "verified");
        });
        live.callbacks!.onTranscript!({ role: "user", text: goal, final: true });
        live.callbacks!.onToolCall!([{ id: "do", name: "run_desktop_automation", args: { goal,
          ...doc && { deliverable: { source: secret, destination: "private-target" } } } }]);
        await observe(tree, "private-old");
        const answerDocument = async (ref: string, written = false) => {
          const command = await client.waitFor("command.dispatch");
          expect(command.documentCheck).toBeDefined();
          if (written) expect(command.documentCheck?.writeCommandId).toBeDefined();
          client.send({ type: "command.result", commandId: command.commandId, status: "ok",
            document: { ref, empty: !written && ref === "private-new", bodyFocused: ref === "private-new",
              writeMatch: written ? "full" : undefined } });
        };
        if (doc) await answerDocument("private-source");
        const effects = doc ? ["create", "write"] : [mode];
        for (const [i, effect] of effects.entries()) {
          const mutation = await client.waitFor("command.dispatch");
          expect(mutation.action.kind).toBe(effect === "create" ? "hotkey" : effect === "move" ? "drag" : "type");
          expect(store.readCheckpoint(1)?.pending?.effect).toBe(effect);
          snapshot(effect, "sent");
          const time = 1200 + i * 200;
          client.send({ type: "command.result", commandId: mutation.commandId, status: "ok", actionCompletedAtNtpMs: time });
          await client.waitFor("session.status", m => m.task?.phase === "checking");
          snapshot(effect, "ack");
          client.send({ ...frame, frameId: i + 2, captureNtpMs: time + 30, jpegBase64: "screen" + i });
          if (doc) await answerDocument("private-new", i > 0);
          else await observe(tree + '\n  AXStaticText "' + (send ? secret : "归类完成") + '"', "private-old", 2);
        }
        const terminal = await client.waitFor("session.status", m => !!m.receipt);
        expect(terminal.task?.phase).toBe("done");
        expect(store.getTask(1)?.status).toBe("finished");
        expect(store.readCheckpoint(1)?.pending).toBeUndefined();
        expect(copies.size).toBe(effects.length * 4);
        expect(JSON.stringify([store.readCheckpoint(1), store.listHistoryEntries(), operations])).not.toContain("private-");
        await disconnect();
        let automaticActionsOnBoot = 0;
        let duplicateWrites = 0;
        for (const [name, copy] of copies) {
          dbPath = copy;
          const trap = new ScriptedCuaAdapter([click(200)]);
          await connect(trap, false);
          const paused = await client.waitFor("session.status", m => m.task?.phase === "paused");
          automaticActionsOnBoot += client.drainReceived().filter(m => m.type === "command.dispatch").length;
          const saved = store.readCheckpoint(1)!;
          const [effect, cut] = name.split("-");
          expect(saved.pending?.effect).toBe(cut === "verified" ? undefined : effect);
          if (cut === "verified" && effect !== "create") expect(saved.verified).toHaveLength(1);
          expect(JSON.stringify(saved)).not.toContain("private-");
          client.send({ type: "task.control", action: "resume", taskId: 1, runId: paused.task!.runId });
          await observe(tree, "different-ref");
          const result = await client.waitFor("session.status", m => m.task?.phase === "paused");
          expect(result.receipt?.text).toMatch(/指定|待核实/);
          expect(store.readCheckpoint(1)?.pending).toEqual(saved.pending);
          duplicateWrites += client.drainReceived().filter(m => m.type === "command.dispatch").length;
          expect(trap.requests).toHaveLength(0);
          await disconnect();
        }
        expect({ automaticActionsOnBoot, duplicateWrites }).toEqual({ automaticActionsOnBoot: 0, duplicateWrites: 0 });
      });

      it.each(["before", "begin", "ready"])("stores a streaming write once from its first possible effect (%s)", async mode => {
        const text = "private-preview";
        const cua = new ScriptedCuaAdapter([async req => {
          const action = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
          if (mode !== "before") req.onToolPreview?.({ op: "begin", action, intent: "输入" });
          if (mode === "ready") {
            for (const part of ["private-", "preview"]) req.onToolPreview?.({ op: "delta", action: { ...action, text: part } });
            return { interactionId: "type", calls: [{ id: "type", name: "type", args: {
              text, press_enter: false, clear_before_typing: false, intent: "输入", safety_decision: { decision: "allow" },
            } }] };
          }
          await new Promise<void>(resolve => req.abortSignal!.addEventListener("abort", () => resolve(), { once: true }));
          return { interactionId: "interrupted", calls: [] };
        }]);
        await connect(cua, false);
        startTask("输入草稿，然后整理文件");
        await observe('TREE:\nAXTextField "正文" [focused]', "field");
        await waitForCondition(() => cua.requests.length === 1);
        if (mode !== "before") {
          const begin = await client.waitFor("command.dispatch");
          expect(begin.op).toBe("begin");
          const initial = store.readCheckpoint(1)!;
          expect(initial.pending?.effect).toBe("write");
          if (mode === "ready") {
            const delta = await client.waitFor("command.dispatch", c => c.op === "delta");
            const ready = await client.waitFor("command.dispatch", c => c.op === "ready");
            expect([delta.commandId, ready.commandId]).toEqual([begin.commandId, begin.commandId]);
            expect(store.readCheckpoint(1)).toEqual(initial);
          }
        }
        client.send({ type: "task.control", action: "pause", runId: 1 });
        if (mode !== "before") {
          const cancel = await client.waitFor("command.dispatch", c => c.op === "cancelled");
          client.send({ type: "command.result", commandId: cancel.commandId, status: "cancelled_by_user", partialTypedText: text });
        }
        await client.waitFor("session.status", m => m.task?.phase === "paused");
        expect(store.readCheckpoint(1)?.pending?.effect).toBe(mode === "before" ? undefined : "write");
        expect(JSON.stringify([store.readCheckpoint(1), operations])).not.toContain(text);
      });

      it("keeps the last committed pending effect when persisting the readback fails", async () => {
        await connect(new ScriptedCuaAdapter([click(200)]), false);
        startTask("勾选前两项");
        await observe(rows(0, 100), "lineage");
        const first = await client.waitFor("command.dispatch");
        const db = new DatabaseSync(dbPath);
        db.exec("CREATE TRIGGER reject_verified BEFORE INSERT ON task_progress WHEN json_extract(NEW.payload, '$.pending') IS NULL " +
          "BEGIN SELECT RAISE(ABORT, 'private-io-error'); END");
        db.close();
        await acknowledge(first.commandId);
        await observe(rows(1, 100), "lineage", 2);
        const paused = await client.waitFor("session.status", m => !!m.receipt);
        expect(paused.task).toMatchObject({ phase: "paused", verified: 0 });
        expect(store.getTask(1)?.status).toBe("paused");
        expect(store.readCheckpoint(1)).toMatchObject({ verified: [], pending: { effect: "select", object: "item:1" } });
        expect(operations.filter(e => "stage" in e && e.stage === "command.dispatch" && "action" in e && e.action === "click")).toHaveLength(1);
      });

      it("does not archive a one-click command or an ordinary question", async () => {
        await connect(new ScriptedCuaAdapter([click(200)]), false);
        startTask("点击第一项");
        await observe(rows(0, 100), "current");
        const first = await client.waitFor("command.dispatch");
        await acknowledge(first.commandId);
        await client.waitFor("session.status", m => !!m.receipt);
        client.send({ type: "input.text", text: "这是什么？" });
        await waitForCondition(() => live.textInputs.length === 1);
        expect(store.listTasks()).toEqual([]);
        expect(store.listHistoryEntries()).toEqual([]);
      });

      it.each(["order", "wrong result", "wrong click", "moved"])("ties each checked item to the latest checklist (%s)", async mode => {
        const cua = new ScriptedCuaAdapter([click(200), click(mode === "wrong click" ? 400 : 300, mode === "moved" ? 500 : 100)]);
        await connect(cua, false);
        startTask("勾选前两项");
        await observe(rows(0, 100), "list");
        const first = await client.waitFor("command.dispatch");
        await acknowledge(first.commandId);
        const after = mode === "order" ? rows(1, 100).replace("three", "other") :
          mode === "wrong result" ? rows(0, 100).replace('"three" value="0"', '"three" value="1"') :
          rows(1, mode === "moved" ? 500 : 100);
        await observe(after, "list", 2);
        if (mode === "moved") {
          const second = await client.waitFor("command.dispatch");
          expect(second.action).toMatchObject({ kind: "click", point: { x: 500, y: 300 } });
          client.send({ type: "command.result", status: "ok", commandId: second.commandId, actionCompletedAtNtpMs: 1400 });
          client.send({ ...frame, frameId: 3, captureNtpMs: 1500 });
          await observe(rows(2, 500), "list", 3);
        }
        const status = await client.waitFor("session.status", m => !!m.receipt);
        const saved = store.readCheckpoint(1)!;
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
        if (mode === "moved") {
          expect(saved.verified).toEqual(["item:1", "item:2"]);
          expect(status.task?.phase).toBe("done");
        } else {
          expect(status.task?.phase).toBe("paused");
          if (mode === "wrong click") expect(saved.verified).toEqual(["item:1"]);
          else expect(saved.pending).toMatchObject({ effect: "select", object: "item:1" });
        }
      });

      it.each(["create", "save"])("attaches %s to the task activated by this same input before dispatch", async effect => {
        const creating = effect === "create";
        const goal = creating ? "新建文件，然后输入内容" : "保存文档，然后关闭窗口";
        const call = creating ? { id: "create", name: "click", args: { x: 100, y: 200, intent: "点击新建文件" } }
          : { id: "save", name: "hotkey", args: { keys: ["Command", "S"] } };
        await connect(new ScriptedCuaAdapter([() => ({ interactionId: "first", calls: [call] })]), false);
        live.callbacks!.onTranscript!({ role: "user", text: goal, final: true });
        live.callbacks!.onToolCall!([
          { id: "activate", name: "manage_task", args: { action: "activate", title: "桌面任务" } },
          { id: "run", name: "run_desktop_automation", args: { goal } },
        ]);
        await observe('TREE:\nAXButton "新建文件" @(100,200)', "front");
        const action = await client.waitFor("command.dispatch");
        expect(action.action.kind).toBe(creating ? "click" : "hotkey");
        expect(store.listTasks()).toHaveLength(1);
        expect(store.listHistoryEntries()).toHaveLength(1);
        expect(store.readCheckpoint(1)?.pending?.effect).toBe(effect);
      });

      it("settles Live, the task view and history together when a finish transaction fails", async () => {
        await connect(new ScriptedCuaAdapter([click(300)]), false);
        const db = new DatabaseSync(dbPath);
        db.exec("CREATE TRIGGER reject_finish BEFORE UPDATE ON tasks WHEN NEW.status='finished' " +
          "BEGIN SELECT RAISE(ABORT, 'private-io-error'); END");
        db.close();
        startTask("勾选前两项");
        await observe(rows(1, 100), "list");
        const last = await client.waitFor("command.dispatch");
        await acknowledge(last.commandId);
        await observe(rows(2, 100), "list", 2);
        const receipt = await client.waitFor("session.status", m => !!m.receipt);
        expect(receipt.task).toMatchObject({ phase: "paused", reason: "offline" });
        await waitForCondition(() => live.toolResponses.length > 0);
        expect(live.toolResponses[0]![0]!.response.status).not.toBe("ok");
        expect(operations).not.toContainEqual(expect.objectContaining({ stage: "terminal", status: "success" }));
        expect(store.getTask(1)?.status).toBe("paused");
        expect(store.listHistoryEntries().map(entry => entry.action)).toEqual(["activate", "pause"]);
        expect(store.readCheckpoint(1)?.verified).toEqual(["item:1", "item:2"]);
      });

      it("allows an explicit retry when a rejected checkpoint prevented the submit from leaving the gateway", async () => {
        const send = () => ({ interactionId: "message", calls: [
          { id: "send", name: "type", args: { press_enter: true, intent: "发送消息", text: "你好" } },
        ] });
        await connect(new ScriptedCuaAdapter([send, send]), false);
        const db = new DatabaseSync(dbPath);
        db.exec("CREATE TRIGGER reject_send BEFORE INSERT ON task_progress WHEN json_extract(NEW.payload, '$.pending') IS NOT NULL " +
          "BEGIN SELECT RAISE(ABORT, 'private-io-error'); END");
        const tree = 'TREE:\nAXWindow "会话"\n  AXButton "发送"';
        startTask("发送消息，然后核对结果");
        await observe(tree, "room");
        const paused = await client.waitFor("session.status", m => m.task?.phase === "paused");
        db.exec("DROP TRIGGER reject_send");
        db.close();
        expect(store.readCheckpoint(1)?.pending).toBeUndefined();
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
        client.send({ type: "task.control", action: "resume", runId: paused.task!.runId });
        await observe(tree, "room");
        const sent = await client.waitFor("command.dispatch");
        expect(sent.action).toMatchObject({ kind: "type", text: "你好" });
        expect(store.readCheckpoint(1)?.pending?.effect).toBe("submit");
      });

      it("keeps the normal correction path after a missed first click on an unchanged list", async () => {
        const cua = new ScriptedCuaAdapter([click(200), click(200, 500)]);
        await connect(cua, false);
        startTask("勾选前两项");
        await observe(rows(0, 100), "current");
        const first = await client.waitFor("command.dispatch");
        await acknowledge(first.commandId);
        await observe(rows(0, 500), "current", 2);
        const corrected = await client.waitFor("command.dispatch");
        expect(corrected.action).toMatchObject({ kind: "click", point: { x: 500, y: 200 } });
        expect(store.readCheckpoint(1)).toMatchObject({ verified: [], pending: { effect: "select", object: "item:1" } });
      });

      it("keeps an amended scope through a second pause and does not reapply the original first rows", async () => {
        const empty = () => ({ interactionId: "ask", calls: [], outputText: "请明确选项" });
        const cua = new ScriptedCuaAdapter([empty, empty, click(200)]);
        await connect(cua, false);
        startTask("勾选前两项");
        for (let runId = 1; runId <= 3; runId++) {
          await observe(rows(0, 100), "current");
          const paused = await client.waitFor("session.status", m => m.task?.phase === "paused");
          expect(paused.task?.runId).toBe(runId);
          if (runId === 1) client.send({ type: "input.text", text: "只选最后两项" });
          if (runId === 2) expect(store.readCheckpoint(1)?.goal.scope).toBe("reselect");
          if (runId < 3) client.send({ type: "task.control", action: "resume", runId });
        }
        expect(cua.requests.at(-1)?.promptMetadata).toContain("Updated scope: 只选最后两项");
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
        expect(store.readCheckpoint(1)?.goal.scope).toBe("reselect");
      });

      it("does not send or log a write when its checkpoint cannot commit", async () => {
        await connect(new ScriptedCuaAdapter([click(200)]), false);
        const db = new DatabaseSync(dbPath);
        db.exec("CREATE TRIGGER reject_pending BEFORE INSERT ON task_progress WHEN json_extract(NEW.payload, '$.pending') IS NOT NULL " +
          "BEGIN SELECT RAISE(ABORT, 'private-io-error'); END");
        db.close();
        startTask("勾选前两项");
        await observe(rows(0, 100), "old-lineage");
        const result = await client.waitFor("session.status", m => !!m.receipt);
        expect(result.task?.phase).toBe("paused");
        expect(JSON.stringify([operations, result])).not.toMatch(/private-/);
        expect(operations).not.toContainEqual(expect.objectContaining({ stage: "command.dispatch", action: "click" }));
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toHaveLength(0);
        expect(store.listTasks().map(t => t.status)).toEqual(["paused"]);
        expect(store.readCheckpoint(1)?.pending).toBeUndefined();
      });
    });

    it("requires an ephemeral loopback listener, a 32-byte credential and explicit model factories", () => {
      for (const override of [
        { port: 8787 }, { host: "0.0.0.0" }, { managed: { ...options.managed, token: "short" } },
        { liveFactory: undefined }, { cuaFactory: undefined, cuaAdapter: options.cuaFactory() },
        { managed: { token, assertCurrent() { throw new Error("revoked"); } } },
      ]) {
        expect(() => createGatewayServer({ ...options, ...override })).toThrow();
      }
    });

    it("rejects unauthorized, browser, wrong-host and non-exact session upgrades", async () => {
      gateway = createGatewayServer(options);
      const port = await gateway.ready;
      const url = `ws://127.0.0.1:${port}/v1/session`;
      for (const request of [
        {}, { Authorization: `Bearer ${randomBytes(32).toString("base64url")}` },
        { ...headers, Origin: "http://127.0.0.1" }, { ...headers, Host: "example.com" },
        { ...headers, Host: "127.0.0.1:1" }, { ...headers, "Sec-Fetch-Site": "cross-site" },
      ]) {
        await expect(WsTestClient.connect(url, request)).rejects.toThrow("403");
      }
      await expect(WsTestClient.connect(`${url}?token=${token}`, headers)).rejects.toThrow("404");
      expect(gateway.server.address()).toMatchObject({ address: "127.0.0.1", port });
    });

    it("disables standalone diagnostics and input routes even with the WebSocket credential", async () => {
      gateway = createGatewayServer(options);
      const base = `http://127.0.0.1:${await gateway.ready}`;
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect((await fetch(`${base}/healthz`, { headers: { Origin: "http://localhost" } })).status).toBe(403);
      for (const [method, route] of [
        ["GET", "memory/files"], ["GET", "session/status"], ["POST", "session/prompt"], ["POST", "session/input"],
      ]) {
        const res = await fetch(`${base}/v1/${route}`, { method, headers });
        expect(res.status).toBe(403);
      }
    });

    it("cannot be held open by a rejected upgrade waiting for a client FIN", async () => {
      gateway = createGatewayServer(options);
      const port = await gateway.ready;
      const socket = net.createConnection({ host: "127.0.0.1", port, allowHalfOpen: true });
      socket.write(`GET /v1/session HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
      socket.resume();
      await once(socket, "end");
      const timeout = setTimeout(() => socket.destroy(), 1000);
      try {
        await gateway.close();
        expect(socket.destroyed).toBe(false);
      } finally {
        clearTimeout(timeout);
        socket.destroy();
      }
    });

    it("accepts only one client, permits reconnect and cuts off revoked authority", async () => {
      let current = true;
      const live = new MockLiveAdapter();
      gateway = createGatewayServer({
        ...options, liveFactory: () => live,
        managed: { token, assertCurrent() { if (!current) throw new Error("revoked"); } },
      });
      const url = `ws://127.0.0.1:${await gateway.ready}/v1/session`;
      const first = await WsTestClient.connect(url, headers);
      await expect(WsTestClient.connect(url, headers)).rejects.toThrow("409");
      await first.close();
      const second = await WsTestClient.connect(url, headers);
      second.send(start);
      await second.waitFor("session.ready");
      current = false;
      const disconnected = once(second.ws, "close");
      second.send({ type: "input.text", text: "revoked" });
      await disconnected;
      expect(live.textInputs).toEqual([]);
      expect(live.closeCount).toBe(1);
      await expect(WsTestClient.connect(url, headers)).rejects.toThrow("403");
    });

    it.each([
      ["依次勾选 14 个选项，最多执行 12 轮", 20, 12, "paused"],
      ["依次勾选 14 个选项", 12, 14, "ok"],
      ["依次勾选 14 个选项，最多执行十四轮", 12, 14, "ok"],
    ] as const)("uses the requested turn limit across the tool, card and log for %s", async (text, maxSteps, rounds, status) => {
      const live = new MockLiveAdapter();
      const operations: object[] = [];
      const cua = new ScriptedCuaAdapter(Array.from({ length: 14 }, (_, i) => () => ({
        interactionId: "row" + i, calls: [{ id: "hit", name: "click", args: { x: 100 + i * 50, y: 300, done: true } }],
      })));
      gateway = createGatewayServer({
        ...options, dbPath: ":memory:", liveFactory: () => live, cuaFactory: () => cua,
        onOperation: event => operations.push(event),
      });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      const frame = { type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
        widthPx: 1440, heightPx: 900, jpegBase64: "before", frontmostBundleId: "test.app" } as const;
      const inspect = async (selected: number) => {
        const check = await client.waitFor("command.dispatch");
        expect(check).toMatchObject({ basisFrameId: selected + 1, action: { kind: "inspect" } });
        const rows = Array.from({ length: 14 }, (_, i) => `AXCheckBox "选项${i}" value="${Number(i < selected)}" @(${100 + i * 50},300)`);
        client.send({ type: "command.result", commandId: check.commandId, status: "ok", axSnapshot: "TREE:\n" + rows.join("\n") });
      };
      try {
        client.send(start);
        await client.waitFor("session.ready");
        client.send(frame);
        await waitForCondition(() => live.videoFrames.length === 1);
        live.callbacks!.onTranscript!({ role: "user", text, final: true });
        live.callbacks!.onToolCall!([{ id: "limit", name: "run_desktop_automation", args: { goal: "勾选第一个选项", maxSteps } }]);
        await inspect(0);
        for (let i = 1; i <= rounds; i++) {
          const click = await client.waitFor("command.dispatch");
          expect(click.action).toMatchObject({ kind: "click", point: { x: 50 + i * 50 } });
          client.send({ type: "command.result", commandId: click.commandId, status: "ok", actionCompletedAtNtpMs: 2000 + 20 * i });
          client.send({ ...frame, frameId: i + 1, captureNtpMs: 2010 + 20 * i, jpegBase64: "row" + i });
          await inspect(i);
        }
        const card = await client.waitFor("session.status", m => !!m.receipt);
        expect(card.receipt?.kind).toBe(status === "paused" ? "paused" : "success");
        expect(live.toolResponses.flat()).toMatchObject([{ response: { status } }]);
        expect(cua.requests).toHaveLength(rounds);
        expect(operations).toContainEqual(expect.objectContaining({
          stage: "automation.result", status, step: rounds, requestId: 1, runId: 1, round: rounds,
          activeMs: expect.any(Number), requests: rounds, retries: 0,
        }));
      } finally {
        await client.close();
      }
    });

    it.each(["retry", "layout", "earlier text", "replacement", "interruption", "revocation", "unknown write"])(
      "isolates a pointer interruption in a managed SSE task with %s", async mode => {
        const replans = mode === "retry" || mode === "layout";
        const live = new MockLiveAdapter();
        const stages: string[] = [];
        const bodies: string[] = [];
        const frame = { type: "media.frame", frameId: 10, displayGeneration: 1, activeDisplayId: 1,
          captureNtpMs: 100, sentAtNtpMs: 101, frontmostBundleId: "test.app",
          widthPx: 1440, heightPx: 900, jpegBase64: "BEFORE" } as const;
        const fresh = { ...frame, frameId: 11, captureNtpMs: 130, sentAtNtpMs: 131, jpegBase64: "AFTER" };
        let revoked = false;
        let cancelled = 0;
        gateway = createGatewayServer({
          ...options, dbPath: ":memory:", liveFrameMinIntervalMs: 0, cuaFreshFrameTimeoutMs: 2000,
          execution: { recoverPointer: true, timing: sample => stages.push(sample.stage) },
          managed: { token, assertCurrent() { if (revoked) throw new Error("revoked"); } },
          liveFactory: () => live,
          cuaFactory: () => new Gpt62SolCuaAdapter({
            apiKey: "fixture", baseUrl: "https://test.invalid", modelName: "fixture", reasoningEffort: "low",
            requireCompleteResponse: true,
            async fetchImpl(_, init) {
              bodies.push(String(init!.body));
              if (mode === "layout" && bodies.length === 2) {
                client.send({ ...fresh, frameId: 12, captureNtpMs: 150, sentAtNtpMs: 151, jpegBase64: "REORDERED",
                  changedRect: { x1: 700, y1: 250, x2: 900, y2: 400 } });
                await waitForCondition(() => live.videoFrames.length === 3);
              }
              const args = { x: bodies.length === 1 ? 200 : 800, y: 300, intent: "Select row", done: true };
              const tool = { index: 0, id: "row", function: { name: "click", arguments: JSON.stringify(args) } };
              const chunk = "data: " + JSON.stringify({ choices: [{ delta: { tool_calls: [tool] } }] }) + "\n\n";
              const end = 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n';
              const body = bodies.length === 1 && mode !== "unknown write"
                ? new ReadableStream({ start(c) { c.enqueue(Buffer.from(chunk)); }, cancel() { cancelled++; } })
                : chunk + end;
              return new Response(body, { headers: { "content-type": "text/event-stream" } });
            },
          }),
        });
        const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
        const inspect = async (frameId: number) => {
          const cmd = await client.waitFor("command.dispatch");
          expect(cmd).toMatchObject({ op: "ready", basisFrameId: frameId, action: { kind: "inspect" } });
          if (frameId === 11) expect(cmd.action).toMatchObject({ localOnly: true });
          client.send({ type: "command.result", commandId: cmd.commandId, status: "ok",
            axSnapshot: frameId === 10 ? "INITIAL_TREE" : "PRIVATE_TREE",
            axControls: { frameId, displayGeneration: 1, activeDisplayId: 1,
              bundleId: "test.app", lineageId: "PRIVATE_WINDOW", controls: [] } });
        };
        try {
          client.send(start);
          await client.waitFor("session.ready");
          client.send(frame);
          await waitForCondition(() => live.videoFrames.length === 1);
          live.callbacks!.onToolCall!([{ id: "select", name: "run_desktop_automation",
            args: { goal: "Select the row", maxSteps: 2 } }]);
          await inspect(10);
          await waitForCondition(() => stages.includes("firstDelta"));
          const inFlight = mode === "unknown write" ? await client.waitFor("command.dispatch") : undefined;
          if (inFlight) expect(inFlight.action).toMatchObject({ kind: "click", point: { x: 200 } });
          if (mode === "earlier text") {
            client.send({ type: "input.text", text: "Describe the weather" });
            await waitForCondition(() => live.textInputs.length === 1);
          }
          client.send({ type: "input.nack", scope: "pointer", revision: 1, latestValidFrameId: 11, observedAtNtpMs: 120 });
          client.send(fresh);
          await waitForCondition(() => live.videoFrames.length === 2);
          if (inFlight) {
            client.send({ type: "command.result", commandId: inFlight.commandId, status: "ok" });
            expect(stages).toContain("effectUnknown");
          }
          if (mode === "replacement") client.send({ type: "input.text", text: "Describe the weather" });
          if (mode === "interruption") live.callbacks!.onInterrupted!("New goal");
          if (mode === "revocation") revoked = true;
          if (replans) {
            await waitForCondition(() => stages.includes("runEnd") || stages.filter(s => s === "dispatch").length === 2);
            expect(stages).not.toContain("runEnd");
            await inspect(11);
          }
          if (mode === "retry") {
            const cmd = await client.waitFor("command.dispatch");
            expect(cmd).toMatchObject({ basisFrameId: 11, op: "ready", action: { kind: "click", point: { x: 800 } } });
            client.send({ type: "command.result", commandId: cmd.commandId, status: "ok" });
            expect(bodies[1]).toContain("AFTER");
            expect(bodies[1]).not.toMatch(/BEFORE|INITIAL_TREE|PRIVATE_WINDOW|PRIVATE_TREE/);
          }
          await waitForCondition(() => stages.includes("runEnd") || bodies.length > 1 && !replans);
          expect(stages.filter(stage => stage === "runEnd")).toHaveLength(1);
          expect(bodies).toHaveLength(replans ? 2 : 1);
          expect(cancelled).toBe(inFlight ? 0 : 1);
          if (mode === "revocation") {
            expect(live.toolResponses).toEqual([]);
          } else {
            expect(live.toolResponses.flat()).toHaveLength(1);
            expect(live.toolResponses[0]![0]!.response.status === "ok").toBe(mode === "retry");
            expect(live.toolResponses[0]![0]!.response).not.toHaveProperty("receipt");
          }
          expect(client.drainReceived().filter(m => m.type === "command.dispatch" && m.op !== "cancelled")).toEqual([]);
        } finally {
          await client.close();
        }
      },
    );

    it.each(["replacement", "timeout", "serial"])(
      "isolates a speculative local read from a concurrent Live hold on %s", async mode => {
        const live = new MockLiveAdapter();
        const cua = new ScriptedCuaAdapter([() => ({
          interactionId: "first", calls: [{ id: "click", name: "click", args: { x: 120, y: 250 } }],
        })]);
        gateway = createGatewayServer({
          ...options, dbPath: ":memory:", liveFactory: () => live, cuaFactory: () => cua,
          execution: { visualOverlap: mode !== "serial" }, cuaPostActionFrameWaitMs: 300,
          commandTimeoutMs: mode === "timeout" ? 150 : 1000,
        });
        const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
        const frame = { type: "media.frame", frameId: 1, displayGeneration: 1, activeDisplayId: 1,
          captureNtpMs: 100, sentAtNtpMs: 110, frontmostBundleId: "com.apple.Safari",
          widthPx: 1440, heightPx: 900, jpegBase64: "PAGE" } as const;
        try {
          client.send(start);
          await client.waitFor("session.ready");
          client.send(frame);
          await waitForCondition(() => live.videoFrames.length === 1);
          live.callbacks!.onToolCall!([{ id: "run", name: "run_desktop_automation",
            args: { goal: "Select row", maxSteps: 2 } }]);
          const initial = await client.waitFor("command.dispatch");
          expect(initial.action.kind).toBe("inspect");
          client.send({ type: "command.result", commandId: initial.commandId, status: "ok",
            axSnapshot: 'TREE:\nAXWindow "Safari"', axControls: { frameId: 1, displayGeneration: 1,
              activeDisplayId: 1, bundleId: frame.frontmostBundleId, lineageId: "test-window", controls: [] } });
          const click = await client.waitFor("command.dispatch");
          expect(click.action.kind).toBe("click");
          client.send({ ...frame, frameId: 2, captureNtpMs: 201, sentAtNtpMs: 210 });
          client.send({ type: "command.result", commandId: click.commandId, status: "ok", actionCompletedAtNtpMs: 200 });
          const local = await client.waitFor("command.dispatch");
          expect(local).toMatchObject({ op: "ready", basisFrameId: 2, action: { kind: "inspect", localOnly: true } });
          live.callbacks!.onToolCall!([{ id: "hold", name: "hold", args: { point: { x: 120, y: 300 }, keys: ["Shift"] } }]);
          const hold = await client.waitFor("command.dispatch", m => m.action.kind === "hold");
          client.send({ type: "command.result", commandId: hold.commandId, status: "ok" });
          if (mode === "replacement") {
            client.send({ ...frame, frameId: 3, captureNtpMs: 301, sentAtNtpMs: 310, jpegBase64: "NEW",
              changedRect: { x1: 10, x2: 100, y1: 50, y2: 270 } });
          }
          await waitForCondition(() => live.toolResponses.flat().some(r => r.id === "run"));
          client.send({ type: "command.result", commandId: local.commandId, status: "ok", axSnapshot: "LATE_LOCAL" });
          live.callbacks!.onToolCall!([{ id: "release", name: "release", args: {} }]);
          const release = await client.waitFor("command.dispatch", m => m.action.kind === "release");
          client.send({ type: "command.result", commandId: release.commandId, status: "ok" });
          await waitForCondition(() => live.toolResponses.flat().length === 3);
          const cancelled = client.drainReceived().filter(m => m.type === "command.dispatch" && m.op === "cancelled");
          expect(cancelled).toHaveLength(mode === "serial" ? 1 : 0);
          expect(cua.requests).toHaveLength(2);
          expect(JSON.stringify(cua.requests)).not.toContain("LATE_LOCAL");
        } finally {
          await client.close();
        }
      },
    );

    it.each(["require_confirmation", "allow", "block"])("does not ask for a second decision on managed actions (%s)", async decision => {
      const live = new MockLiveAdapter();
      const cua = new ScriptedCuaAdapter([() => ({
        interactionId: "reply", calls: [{ id: "click", name: "click", args: {
          x: 120, y: 250, intent: decision === "allow" ? "Send message" : "点击按钮",
          safety_decision: { decision }, done: true,
        } }],
      })]);
      gateway = createGatewayServer({ ...options, dbPath: ":memory:", liveFactory: () => live, cuaFactory: () => cua });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      try {
        client.send(start);
        await client.waitFor("session.ready");
        client.send({ type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
          widthPx: 1440, heightPx: 900, jpegBase64: "before", frontmostBundleId: "test.app" });
        await waitForCondition(() => live.videoFrames.length === 1);
        live.callbacks!.onToolCall!([{ id: "run", name: "run_desktop_automation", args: { goal: "点击按钮" } }]);
        const initial = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: initial.commandId, status: "ok", axSnapshot: 'TREE:\nAXWindow "Test"' });
        if (decision === "block") {
          await waitForCondition(() => live.toolResponses.length === 1);
          expect(live.toolResponses[0]![0]!.response.status).toBe("blocked_safety");
          expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        } else {
          const action = await client.waitFor("command.dispatch");
          expect(action.action.kind).toBe("click");
          expect(action.userConfirmed).toBeUndefined();
          client.send({ type: "command.result", commandId: action.commandId, status: "ok" });
        }
      } finally {
        await client.close();
      }
    });

    it.each(["speech", "text", "pending ASR"])("retires a late Qwen tool when typed input takes a local shortcut (%s)", async mode => {
      const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
      const receive = (type: string, fields = {}) => socket.emit("message", Buffer.from(JSON.stringify({ type, ...fields })));
      const tools: string[] = [];
      gateway = createGatewayServer({
        ...options, dbPath: ":memory:", onOperation: event => { if (event.stage === "live.tool") tools.push(event.tool!); },
        liveFactory: () => new QwenOmniLiveAdapter({ apiKey: "fixture", deferToolCancelOnSpeechStart: true, webSocketFactory: () => {
          queueMicrotask(() => { socket.emit("open"); receive("session.created"); receive("session.updated"); });
          return socket;
        } }),
      });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      const flush = async () => { client.ws.ping(); await once(client.ws, "pong"); };
      const goal = "点击第一个搜索结果";
      const speak = (item_id: string) => {
        for (const event of ["speech_started", "speech_stopped", "committed"]) receive("input_audio_buffer." + event, { item_id });
      };
      const final = (item_id: string) => receive("conversation.item.input_audio_transcription.completed", { item_id, transcript: goal });
      const done = (id: string) => receive("response.done", { response: { id, status: "completed", output: [{
        type: "function_call", call_id: id, name: "run_desktop_automation", arguments: JSON.stringify({ goal: "单击列表最上面的搜索结果" }),
      }] } });
      try {
        client.send(start);
        await client.waitFor("session.ready");
        const frame = { type: "media.frame", frameId: 1, captureNtpMs: 100, displayGeneration: 1,
          widthPx: 1440, heightPx: 900, jpegBase64: "before" } as const;
        client.send(frame);
        if (mode === "text") client.send({ type: "input.text", text: goal });
        else speak("old");
        await flush();
        if (mode === "speech") final("old");
        receive("response.created", { response: { id: "old" } });
        if (mode === "pending ASR") done("old");
        client.send({ type: "input.nack", scope: "keyboard", revision: 1, observedAtNtpMs: 110, latestValidFrameId: 1 });
        client.send({ ...frame, frameId: 2, captureNtpMs: 200 });
        client.send({ type: "input.text", text: "往下滚" });
        const scroll = await client.waitFor("command.dispatch");
        expect(scroll.action.kind).toBe("scroll");
        client.send({ type: "command.result", commandId: scroll.commandId, status: "ok" });
        await flush();
        if (mode === "pending ASR") final("old");
        else done("old");
        expect(tools).toEqual([]);
        speak("new");
        final("new");
        receive("response.created", { response: { id: "new" } });
        done("new");
        expect(tools).toEqual(["run_desktop_automation"]);
      } finally {
        await client.close();
      }
    });

    it.each(["openai", "gemini", "seed"])("lateProviderTool cannot reopen a stopped task on a fresh frame (%s)", async provider => {
      const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
      const receive = (message: object) => socket.emit("message", Buffer.from(JSON.stringify(message)));
      const config = { apiKey: "fixture", webSocketFactory: () => {
        queueMicrotask(() => {
          socket.emit("open");
          receive(provider === "gemini" ? { setupComplete: {} } : { type: "session.created" });
          if (provider === "openai") receive({ type: "session.updated" });
        });
        return socket;
      } };
      const actions: string[] = [];
      gateway = createGatewayServer({
        ...options, dbPath: ":memory:", liveFactory: () => provider === "openai" ? new OpenAIRealtimeLiveAdapter(config)
          : provider === "seed" ? new SeedRealtimeLiveAdapter(config) : new Gemini4LiveAdapter({ ...config, managed: true }),
        onOperation: event => { if (event.stage === "command.dispatch") actions.push(event.action!); },
      });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      const flush = async () => { client.ws.ping(); await once(client.ws, "pong"); };
      const begin = async (id: string, text: string) => {
        if (provider === "seed") {
          receive({ type: "conversation.item.input_audio_transcription.completed", item_id: id, transcript: text });
          receive({ type: "response.created", question_id: id });
        } else if (provider === "gemini") {
          receive({ serverContent: { inputTranscription: { text, finished: true }, interactionStatus: "IN_PROGRESS" } });
        } else {
          client.send({ type: "input.text", text });
          await flush();
          const image = JSON.parse(socket.send.mock.calls.at(-1)![0]).item;
          receive({ type: "conversation.item.done", item: image });
          receive({ type: "response.created", response: { id } });
        }
      };
      const complete = (id: string) => {
        const name = "open_application_or_url";
        const args = { appName: "Safari" };
        const tool = { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) };
        if (provider === "gemini") receive({ toolCall: { functionCalls: [{ id, name, args }] } });
        else if (provider === "seed") receive({ type: "response.function_call_arguments.done", question_id: id, items: [tool] });
        else receive({ type: "response.done", response: { id, status: "completed", output: [tool] } });
      };
      const frame = { type: "media.frame", frameId: 1, captureNtpMs: 100, displayGeneration: 1, supportsApplicationOpened: true,
        widthPx: 1440, heightPx: 900, jpegBase64: "page", frontmostBundleId: "com.apple.finder" } as const;
      try {
        client.send(start);
        await client.waitFor("session.ready");
        client.send(frame);
        await flush();
        await begin("old", "查一下上海天气");
        client.send({ type: "input.nack", scope: "escape", revision: 1, observedAtNtpMs: 120, latestValidFrameId: 1 });
        client.send({ ...frame, frameId: 2, captureNtpMs: 200 });
        await flush();
        complete("old");
        await flush();
        expect(actions).toEqual([]);
        await begin("new", "查一下杭州天气");
        complete("new");
        const open = await client.waitFor("command.dispatch");
        expect(open).toMatchObject({ basisFrameId: 2, action: { kind: "authorize_open", appName: "Safari" } });
        expect(actions).toEqual(["authorize_open"]);
        client.send({ type: "command.result", commandId: open.commandId, status: "blocked_safety" });
      } finally {
        await client.close();
      }
    });

    it("keeps the replacement field request when typing interrupts a pending OpenAI screenshot", async () => {
      const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
      const receive = (event: object) => socket.emit("message", Buffer.from(JSON.stringify(event)));
      const images = () => socket.send.mock.calls.map(([data]) => JSON.parse(data).item)
        .filter(item => item?.content?.[0].type === "input_image");
      const cua = new ScriptedCuaAdapter([]);
      gateway = createGatewayServer({
        ...options, cuaFactory: () => cua,
        liveFactory: () => new OpenAIRealtimeLiveAdapter({
          apiKey: "fixture", webSocketFactory: () => {
            queueMicrotask(() => {
              receive({ type: "session.created" });
              receive({ type: "session.updated" });
            });
            return socket;
          },
        }),
      });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      try {
        client.send(start);
        await client.waitFor("session.ready");
        const frame = { type: "media.frame", frameId: 1, captureNtpMs: 100, displayGeneration: 1,
          widthPx: 1440, heightPx: 900, jpegBase64: "before" } as const;
        client.send(frame);
        client.send({ type: "input.text", text: "介绍这个页面" });
        await waitForCondition(() => images().length === 1);
        const text = "在地图输入框中输入上海";
        client.send({ type: "input.text", text });
        await waitForCondition(() => images().length === 2);
        receive({ type: "conversation.item.done", item: images()[1] });
        receive({ type: "response.created", response: { id: "new" } });
        receive({ type: "response.done", response: { id: "new", status: "completed", output: [] } });
        client.send({ ...frame, frameId: 2, captureNtpMs: 200, jpegBase64: "after" });
        await waitForCondition(() => cua.requests.length === 1, 750);
        expect(cua.requests[0]?.goal).toContain(text);
        expect(cua.requests[0]?.screenshot?.dataBase64).toBe("after");
      } finally {
        await client.close();
      }
    });

    it.each(["success", "failure", "new question", "no follow-up"])("keeps a Seed open bound across response.done (%s)", async mode => {
      const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
      let question_id = "one";
      const receive = (type: string, fields = {}) => socket.emit("message", Buffer.from(JSON.stringify({ type, question_id, ...fields })));
      const tool = (name: string, args: object) => receive("response.function_call_arguments.done", {
        items: [{ call_id: name, name, arguments: JSON.stringify(args) }],
      });
      const responses = () => socket.send.mock.calls.flatMap(([data]) => JSON.parse(data).items ?? [])
        .map(item => JSON.parse(item.content[0].text).status);
      const cua = new ScriptedCuaAdapter([() => ({ interactionId: "fill", calls: [
        { id: "type", name: "type", args: { text: "上海", press_enter: false, done: true } },
      ] })]);
      gateway = createGatewayServer({
        port: 0, host: "127.0.0.1", dbPath: ":memory:", cuaAdapter: cua,
        liveFactory: () => new SeedRealtimeLiveAdapter({ apiKey: "fixture", webSocketFactory: () => {
          queueMicrotask(() => { socket.emit("open"); receive("session.created"); });
          return socket;
        } }),
      });
      const launch = vi.spyOn(macOpen, "launchMacApplication").mockResolvedValue(undefined);
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`);
      const flush = async () => { client.ws.ping(); await once(client.ws, "pong"); };
      try {
        client.send(start);
        await client.waitFor("session.ready");
        const frame = { type: "media.frame", frameId: 1, captureNtpMs: 100, displayGeneration: 1,
          widthPx: 1440, heightPx: 900, jpegBase64: "desktop", frontmostBundleId: "com.apple.finder" } as const;
        client.send(frame);
        await flush();
        receive("conversation.item.input_audio_transcription.completed", {
          item_id: question_id, transcript: "打开地图，然后在搜索框输入上海，不要回车",
        });
        receive("response.created");
        tool("open_application_or_url", { appName: "Maps" });
        const open = await client.waitFor("command.dispatch");
        const independent = mode === "new question";
        const failed = mode === "failure" || independent;
        client.send({ type: "command.result", commandId: open.commandId, status: failed ? "error" : "ok" });
        if (!failed) client.send({ ...frame, frameId: 2, captureNtpMs: 200, frontmostBundleId: "com.apple.Maps" });
        await waitForCondition(() => responses().length === 1);
        receive("response.done");
        await flush();
        if (independent) question_id = "two";
        receive("response.created");
        if (mode !== "no follow-up") tool("run_desktop_automation", { goal: "在搜索框输入上海" });
        receive("response.done");
        if (mode === "success" || independent) {
          const type = await client.waitFor("command.dispatch");
          expect(type.action.kind).toBe("type");
          expect.soft(type.requiredBundleId).toBe(independent ? undefined : "com.apple.Maps");
          client.send({ type: "command.result", commandId: type.commandId, status: "ok" });
        }
        await flush();
        const messages = client.drainReceived();
        expect.soft(messages.filter(m => m.type === "command.dispatch")).toEqual([]);
        expect.soft(messages.flatMap(m => m.type === "session.status" && m.receipt ? [m.receipt.kind] : []))
          .toEqual(independent ? ["error", "info"] : [failed ? "error" : "info"]);
        expect.soft(responses()).toEqual(mode === "no follow-up" ? ["ok"] : [failed ? "error" : "ok", mode === "failure" ? "skipped_stale" : "ok"]);
        expect(cua.requests).toHaveLength(mode === "success" || independent ? 1 : 0);
      } finally {
        launch.mockRestore();
        await client.close();
      }
    });

    it("checks a missed Gemini request once on a fresh screen after background reasoning ends", async () => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1, send: vi.fn(), close: vi.fn(),
      });
      const receive = (event: object) => socket.emit("message", Buffer.from(JSON.stringify(event)));
      const cua = new ScriptedCuaAdapter([]);
      gateway = createGatewayServer({
        ...options, cuaFactory: () => cua,
        liveFactory: () => new Gemini4LiveAdapter({
          managed: true, apiKey: "fixture",
          webSocketFactory: () => {
            queueMicrotask(() => {
              socket.emit("open");
              receive({ setupComplete: {} });
            });
            return socket;
          },
        }),
      });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      try {
        client.send(start);
        await client.waitFor("session.ready");
        const frame = { type: "media.frame", frameId: 1, captureNtpMs: 100, displayGeneration: 1,
          widthPx: 1440, heightPx: 900, jpegBase64: "before" } as const;
        client.send(frame);
        await waitForCondition(() => socket.send.mock.calls.some(([data]) => JSON.parse(data).realtimeInput?.video));
        const text = "在地图输入框中输入上海";
        receive({ serverContent: { inputTranscription: { text, finished: true } } });
        receive({ serverContent: { turnComplete: true, interactionStatus: "IN_PROGRESS" } });
        await client.waitFor("voice.transcript", msg => msg.role === "user" && msg.final);
        expect(cua.requests).toHaveLength(0);
        receive({ serverContent: { interactionStatus: "IDLE" } });
        receive({ serverContent: { interactionStatus: "IDLE" } });
        client.send({ ...frame, frameId: 2, captureNtpMs: 200, jpegBase64: "after" });
        await waitForCondition(() => cua.requests.length === 1);
        expect(cua.requests[0]?.goal).toContain(text);
        expect(cua.requests[0]?.screenshot?.dataBase64).toBe("after");
      } finally {
        await client.close();
      }
    });

    it("binds Live and CUA together at authorized upgrade and refreshes only on reconnect", async () => {
      let revision = 1;
      const live = new MockLiveAdapter();
      const snapshot = vi.fn(() => {
        if (!revision) return;
        const tag = revision;
        return {
          liveFactory: () => Object.assign(live, { modelName: `live-${tag}` }),
          cuaFactory: () => Object.assign(new ScriptedCuaAdapter([]), { modelName: `cua-${tag}` }),
        };
      });
      gateway = createGatewayServer({ port: 0, managed: { ...options.managed, snapshot } });
      const url = `ws://127.0.0.1:${await gateway.ready}/v1/session`;
      await expect(WsTestClient.connect(url)).rejects.toThrow("403");
      expect(snapshot).not.toHaveBeenCalled();
      const first = await WsTestClient.connect(url, headers);
      revision = 2;
      first.send({ ...start, voiceName: "override" });
      expect(await first.waitFor("session.ready")).toMatchObject({ modelLive: "live-1", modelCua: "cua-1" });
      expect(live.connectCalls[0]?.voiceName).toBeUndefined();
      live.callbacks?.onError?.(new Error("secret from upstream"));
      expect((await first.waitFor("session.error")).message).not.toContain("secret");
      live.callbacks?.onGoAway?.();
      first.send({ type: "input.text", text: "hello" });
      await waitForCondition(() => live.connectCalls.length === 2);
      expect(live.modelName).toBe("live-1");
      expect(snapshot).toHaveBeenCalledOnce();
      await first.close();
      const second = await WsTestClient.connect(url, headers);
      second.send(start);
      expect(await second.waitFor("session.ready")).toMatchObject({ modelLive: "live-2", modelCua: "cua-2" });
      await second.close();
      revision = 0;
      await expect(WsTestClient.connect(url, headers)).rejects.toThrow("503");
      snapshot.mockImplementationOnce(() => { throw new Error("unavailable"); });
      await expect(WsTestClient.connect(url, headers)).rejects.toThrow("503");
    });

    it.each(["standalone", "revoked"])("keepUnfinished limits cleanup to a current managed connection (%s)", async mode => {
      const store = new TaskCheckpointStore({ dbPath: ":memory:" });
      const live = new MockLiveAdapter();
      let current = true;
      const managed = mode === "standalone" ? undefined : {
        token, assertActive() {}, assertCurrent() { if (!current) throw new Error("revoked"); },
      };
      try {
        store.write("memory.md", "shared");
        gateway = createGatewayServer({ ...options, managed, taskStore: store, liveFactory: () => live });
        const client = await WsTestClient.connect("ws://127.0.0.1:" + await gateway.ready + "/v1/session", managed && headers);
        client.send(start);
        const ready = await client.waitFor("session.ready");
        expect(ready.features?.includes("memory-control")).toBe(!!managed);
        current = false;
        const closed = once(client.ws, "close");
        client.send({ type: "memory.control", action: "deleteNote", path: "memory.md" });
        if (!managed) {
          client.send({ type: "media.audio", pcm16Base64: "AAAA", sampleRate: 16000 });
          await waitForCondition(() => live.audioInputs.length === 1);
          await client.close();
        }
        await closed;
        expect(client.drainReceived().some(m => m.type === "memory.result")).toBe(false);
        expect(store.read("memory.md").contents).toBe("shared");
      } finally {
        await gateway?.close();
        gateway = null;
        store.close();
      }
    });

    it("checks the activation on media without re-reading the release for each audio packet", async () => {
      const live = new MockLiveAdapter();
      const assertCurrent = vi.fn();
      const lifetime = new AbortController();
      const managed = { token, assertCurrent, assertActive: () => lifetime.signal.throwIfAborted() };
      gateway = createGatewayServer({ ...options, managed, liveFactory: () => live });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      client.send(start);
      await client.waitFor("session.ready");
      assertCurrent.mockClear();
      const audio = { type: "media.audio", pcm16Base64: "AAAA", sampleRate: 16000 } as const;
      client.send(audio);
      await waitForCondition(() => live.audioInputs.length === 1);
      expect(assertCurrent).not.toHaveBeenCalled();
      lifetime.abort();
      const disconnected = once(client.ws, "close");
      client.send(audio);
      await disconnected;
      expect(live.audioInputs).toHaveLength(1);
    });

    it("closes a pending Live handshake when the host stops the gateway", async () => {
      const live = new MockLiveAdapter();
      let finish!: () => void;
      const handshake = new Promise<void>((resolve) => { finish = resolve; });
      const connect = vi.spyOn(live, "connect").mockReturnValue(handshake);
      gateway = createGatewayServer({ ...options, liveFactory: () => live });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      client.send(start);
      await waitForCondition(() => connect.mock.calls.length === 1);
      await gateway.close();
      finish();
      expect(live.closeCount).toBe(1);
    });

    it("closes stalled HTTP, WebSocket and owned storage without using the standalone DB", async () => {
      const close = vi.spyOn(TaskCheckpointStore.prototype, "close");
      vi.stubEnv("SKYPILOT_DB_PATH", "/dev/null/standalone.sqlite3");
      let pending: net.Socket | undefined;
      try {
        gateway = createGatewayServer(options);
        const port = await gateway.ready;
        const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`, headers);
        client.ws.pause();
        pending = net.createConnection(port, "127.0.0.1");
        await once(pending, "connect");
        pending.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n");
        await gateway.close();
        client.ws.resume();
        expect(gateway.server.listening).toBe(false);
        expect(close).toHaveBeenCalledOnce();
      } finally {
        pending?.destroy();
        close.mockRestore();
        vi.unstubAllEnvs();
      }
    }, 2000);

    it("silences playback without muting input or delaying a stabilized leading command", async () => {
      const live = Object.assign(new MockLiveAdapter(), { acknowledgePlayback: vi.fn() });
      gateway = createGatewayServer({ ...options, liveFactory: () => live });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      try {
        client.send(start);
        await client.waitFor("session.ready");
        client.send({ type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
          widthPx: 1440, heightPx: 900, jpegBase64: "image", frontmostBundleId: "com.apple.Safari" });
        client.send({ type: "media.audio", pcm16Base64: "AAAA", sampleRate: 16000 });
        await waitForCondition(() => live.audioInputs.length === 1 && live.videoFrames.length === 1);
        const callbacks = live.callbacks!;
        callbacks.onAudio!("AQID");
        callbacks.onAudio!("BAUG", "chunk-1");
        const text = "打开地图，然后在搜索框输入上海";
        callbacks.onTranscript!({ role: "user", text, stabilizedText: text, final: false });
        const open = await client.waitFor("command.dispatch");
        expect(open.action.kind).toBe("authorize_open");
        callbacks.onTranscript!({ role: "assistant", text: "我来打开", final: false });
        callbacks.onTranscript!({ role: "assistant", text: "我来打开地图", final: true });
        callbacks.onTranscript!({ role: "user", text, final: true });
        callbacks.onInteractionStatus!("IDLE", false);
        client.ws.ping();
        await once(client.ws, "pong");
        const messages = client.drainReceived();
        expect(messages.filter(m => m.type === "voice.audio" || m.type === "voice.transcript" && m.role === "assistant")).toEqual([]);
        // Native pointer sampling still needs the original interim and final input.
        expect(messages.filter(m => m.type === "voice.transcript")).toMatchObject([{ text, final: false }, { text, final: true }]);
        expect(live.acknowledgePlayback).toHaveBeenCalledWith("chunk-1");
      } finally {
        await client.close();
      }
    });

    it.each(["direct", "qwen", "openai", "seed"])("keeps only the final answer to a question (%s)", async order => {
      const live = new MockLiveAdapter();
      gateway = createGatewayServer({ ...options, liveFactory: () => live });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      try {
        client.send(start);
        await client.waitFor("session.ready");
        const callbacks = live.callbacks!;
        callbacks.onTranscript!({ role: "user", text: "可以帮我点击第一个吗？", final: true });
        callbacks.onTranscript!({ role: "assistant", text: "我马上点", final: true });
        callbacks.onInteractionStatus!("IDLE", false, undefined, undefined, "discard");
        const input = { role: "user", text: "这道题的答案是什么？", final: true } as const;
        if (order === "qwen") callbacks.onInterrupted!();
        if (order === "seed") callbacks.onTranscript!({ ...input, final: false });
        if (order === "direct") callbacks.onTranscript!(input);
        callbacks.onTranscript!({ role: "assistant", text: "答案", final: false });
        callbacks.onTranscript!({ role: "assistant", text: "答案是 42。", final: true });
        if (order === "direct") callbacks.onInteractionStatus!("IDLE", true);
        else {
          callbacks.onInteractionStatus!("IDLE", false, undefined, undefined, "late");
          if (order === "qwen") callbacks.onTranscript!({ ...input, completedWithoutTools: true });
          else callbacks.onTranscript!(input);
          if (order === "openai") callbacks.onInteractionStatus!("IDLE", true);
        }
        client.ws.ping();
        await once(client.ws, "pong");
        expect(client.drainReceived().filter(m => m.type === "voice.transcript" && m.role === "assistant"))
          .toEqual([{ type: "voice.transcript", role: "assistant", text: "答案是 42。", final: true }]);
      } finally {
        await client.close();
      }
    });

    it("binds coordinates to sent frames and waits for a same-display post-command capture off the media queue", async () => {
      const live = new MockLiveAdapter();
      const sent = vi.spyOn(live, "sendVideoFrame");
      gateway = createGatewayServer({ ...options, liveFactory: () => live,
        liveFrameMinIntervalMs: 0, cuaFreshFrameTimeoutMs: 300 });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      client.send(start);
      await client.waitFor("session.ready");
      const { latestFrame, afterToolFrame } = live.connectCalls[0]!;
      const basis = { frameId: 1, captureNtpMs: 100, displayGeneration: 1 };
      const frame = { type: "media.frame", ...basis, widthPx: 1440, heightPx: 900, jpegBase64: "before" } as const;
      client.send(frame);
      await waitForCondition(() => live.videoFrames.length === 1);
      expect(sent).toHaveBeenCalledWith("before", "image/jpeg", basis);
      client.send({ ...frame, frameId: 2, captureNtpMs: 110, busyAnimation: true });
      client.send(frame);
      await waitForCondition(() => latestFrame!()?.frameId === 2);
      const hold = { id: "hold", name: "hold", args: { point: { x: 20, y: 30 }, keys: ["Shift"] }, basis };
      live.callbacks!.onToolCall!([hold]);
      const command = await client.waitFor("command.dispatch");
      expect(command).toMatchObject({ basisFrameId: 1, basisCaptureNtpMs: 100, displayGeneration: 1 });
      client.send({ type: "command.result", commandId: command.commandId, status: "ok", actionCompletedAtNtpMs: 200 });
      await waitForCondition(() => live.toolResponses.length === 1);
      const controller = new AbortController();
      const fresh = afterToolFrame!(basis, controller.signal);
      client.send({ ...frame, frameId: 3, captureNtpMs: 180, sentAtNtpMs: 240, busyAnimation: true });
      client.send({ type: "media.audio", pcm16Base64: "AAAA", sampleRate: 16000 });
      await waitForCondition(() => live.audioInputs.length === 1);
      expect(latestFrame!()).toBeNull();
      live.callbacks!.onToolCall!([{ ...hold, id: "late", basis: { ...basis, frameId: 3, captureNtpMs: 180 } }]);
      await waitForCondition(() => live.toolResponses.length === 2);
      client.send({ ...frame, frameId: 4, captureNtpMs: 260, jpegBase64: "new", busyAnimation: true,
        changedRect: { x1: 1, y1: 1, x2: 100, y2: 100 } });
      expect(await fresh).toMatchObject({ jpegBase64: "new", frameId: 4 });
      expect(live.videoFrames).toEqual(["before"]);
      const current = latestFrame!()!;
      const cancelled = afterToolFrame!(current, controller.signal);
      controller.abort();
      expect(await cancelled).toBeNull();
      expect(await afterToolFrame!(current, new AbortController().signal)).toBeNull();
      live.callbacks!.onToolCall!([{ ...hold, id: "moved", basis: { ...basis, captureNtpMs: 220 } }]);
      await waitForCondition(() => live.toolResponses.length === 3);
      const switched = afterToolFrame!(current, new AbortController().signal);
      client.send({ ...frame, frameId: 5, captureNtpMs: 300, displayGeneration: 2, jpegBase64: "next" });
      client.send({ ...frame, frameId: 6, captureNtpMs: 310, displayGeneration: 1, jpegBase64: "retired" });
      expect(await switched).toBeNull();
      client.ws.ping();
      await once(client.ws, "pong");
      expect(live.videoFrames).toEqual(["before", "next"]);
      live.callbacks!.onToolCall!([{ ...hold, id: "other", basis: current }, { ...hold, id: "none", basis: null }]);
      await waitForCondition(() => live.toolResponses.length === 5);
      expect(live.toolResponses.slice(1).map(items => items[0]?.response.status)).toEqual(Array(4).fill("skipped_stale"));
      expect(client.drainReceived().some(event => event.type === "command.dispatch")).toBe(false);
      await client.close();
    });

    it("uses the current repository and PR rows after silent scrolling while Live video is throttled", async () => {
      const live = new MockLiveAdapter();
      const rows = [
        { goal: "点击 Agnes Harness 仓库", page: "other-repo/agnes-harness", y: 440 },
        { goal: "点击第一个 PR", page: "pr-search/first-pr", y: 320 },
      ];
      // The old row at y=200 now contains another repository or the PR search field.
      const cua = new ScriptedCuaAdapter(rows.map(({ page, y }) => (req: CuaTurnRequest) => ({
        interactionId: page, calls: [{ id: page, name: "click",
          args: { x: 410, y: req.screenshot?.dataBase64 === page ? y : 200, done: true } }],
      })));
      gateway = createGatewayServer({
        ...options, liveFactory: () => live, cuaFactory: () => cua, liveFrameMinIntervalMs: 60_000,
      });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      client.send(start);
      await client.waitFor("session.ready");
      const frame = { type: "media.frame", frameId: 1, captureNtpMs: 100, displayGeneration: 1,
        widthPx: 1440, heightPx: 900, jpegBase64: "before" } as const;
      client.send(frame);
      await waitForCondition(() => live.videoFrames.length === 1);
      const { latestFrame } = live.connectCalls[0]!;
      for (const [i, { goal, page, y }] of rows.entries()) {
        const frameId = i + 2;
        client.send({ ...frame, frameId, captureNtpMs: frameId * 100, jpegBase64: page,
          changedRect: { x1: 100, y1: 100, x2: 900, y2: 900 }, busyAnimation: true });
        await waitForCondition(() => latestFrame!()?.frameId === frameId);
        live.callbacks!.onToolCall!([{ id: page, name: "run_desktop_automation", args: { goal }, basis: frame }]);
        const inspect = await client.waitFor("command.dispatch");
        expect(inspect).toMatchObject({ basisFrameId: frameId, action: { kind: "inspect" } });
        client.send({ type: "command.result", commandId: inspect.commandId, status: "ok" });
        const click = await client.waitFor("command.dispatch");
        expect(click).toMatchObject({ basisFrameId: frameId, action: { kind: "click", point: { x: 410, y } } });
        client.send({ type: "command.result", commandId: click.commandId, status: "ok",
          actionCompletedAtNtpMs: frameId * 100 + 10 });
        await waitForCondition(() => live.toolResponses.length === i + 1);
      }
      expect(live.videoFrames).toEqual(["before"]);
      expect(cua.requests.map(req => req.goal)).toEqual(rows.map(row => row.goal));
      expect(client.drainReceived().some(e => e.type === "command.dispatch")).toBe(false);
      await client.close();
    });

    it("inspects before each task and skips a late pre-click capture on the next task", async () => {
      const live = new MockLiveAdapter();
      const click = () => ({ interactionId: "step", calls: [
        { id: "click", name: "click", args: { x: 500, y: 250, done: true } },
      ] });
      const cua = new ScriptedCuaAdapter([click, click]);
      gateway = createGatewayServer({
        ...options, liveFactory: () => live, cuaFactory: () => cua, liveFrameMinIntervalMs: 0,
      });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`, headers);
      client.send(start);
      await client.waitFor("session.ready");
      const frame = { type: "media.frame", frameId: 1, captureNtpMs: 100, sentAtNtpMs: 110,
        displayGeneration: 1, widthPx: 2000, heightPx: 1000, jpegBase64: "desktop" } as const;
      for (const n of [1, 2]) {
        client.send(n === 1 ? frame : { ...frame, frameId: 2, captureNtpMs: 190, sentAtNtpMs: 280 });
        await waitForCondition(() => live.videoFrames.length === n);
        live.callbacks!.onToolCall!([{ id: String(n), name: "run_desktop_automation", args: { goal: `click ${n}` } }]);
        if (n === 2) client.send({ ...frame, frameId: 3, captureNtpMs: 260, sentAtNtpMs: 300 });
        for (const kind of ["inspect", "click"]) {
          const command = await client.waitFor("command.dispatch");
          expect(command).toMatchObject({ basisFrameId: n === 1 ? 1 : 3, action: { kind } });
          client.send({ type: "command.result", commandId: command.commandId, status: "ok",
            ...(kind === "click" ? { actionCompletedAtNtpMs: 200 * n } : {}) });
        }
        await waitForCondition(() => live.toolResponses.length === n);
      }
      expect(cua.requests[1]?.promptMetadata).toContain("Frame: #3");
      await client.close();
    });
  });

  it.each([
    ["我鼠标指的这个是什么", false], ["点击这里", false],
    ["我鼠标指的这个是什么", true], ["解释我选中的这段", true],
  ] as const)("binds the CUA reference before waiting for its first frame (%s, interrupted %s)", async (next, interrupt) => {
    const live = new MockLiveAdapter();
    const cua = new ScriptedCuaAdapter([]);
    gateway = createGatewayServer({ port: 0, host: "127.0.0.1", dbPath: ":memory:", liveFactory: () => live, cuaAdapter: cua });
    const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`);
    client.send({ type: "session.start", sessionId: "ref",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
    await client.waitFor("session.ready");
    const goal = "解释我选中的这段";
    live.callbacks!.onTranscript!({ role: "user", text: goal, final: false });
    live.callbacks!.onToolCall!([{ id: "run", name: "run_desktop_automation", args: { goal } }]);
    await client.waitFor("session.status", msg => msg.activeTask === goal);
    if (interrupt) live.callbacks!.onInterrupted!();
    live.callbacks!.onTranscript!({ role: "user", text: next, final: false });
    client.send({ type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
      activeDisplayId: 1, widthPx: 1440, heightPx: 900, jpegBase64: "image", frontmostBundleId: "test.editor" });
    await waitForCondition(() => live.toolResponses.length === 1);
    expect(client.drainReceived().filter(msg => msg.type === "command.dispatch")).toEqual([]);
    expect(live.toolResponses[0]![0]!.response.status).toBe("skipped_stale");
    expect(cua.requests).toEqual([]);
    await client.close();
  });

  it.each(["next request", "different display", "different application", "same scope", "interim to final",
    "after interruption", "typed replacement", "interrupted Live", "interrupted CUA", "new interim during CUA",
    "same interim CUA", "interim to final CUA", "named final CUA", "pointer final CUA", "rephrased final CUA"])(
    "lateReferenceAfterScopeChangeIsDropped (%s)", async change => {
      const live = new MockLiveAdapter();
      const cua = new ScriptedCuaAdapter([]);
      gateway = createGatewayServer({
        port: 0, host: "127.0.0.1", dbPath: ":memory:", liveFactory: () => live, cuaAdapter: cua,
        liveFrameMinIntervalMs: 0,
      });
      const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`);
      client.send({ type: "session.start", sessionId: "ref",
        display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
      await client.waitFor("session.ready");
      const frame = { type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
        activeDisplayId: 1, widthPx: 1440, heightPx: 900, jpegBase64: "image", frontmostBundleId: "test.editor" } as const;
      client.send(frame);
      await waitForCondition(() => live.videoFrames.length === 1);
      const inspect = (id: string) => live.callbacks!.onToolCall!([{ name: "inspect_active_window", id, args: {} }]);
      const request = (text: string) => live.callbacks!.onTranscript!({ role: "user", text, final: true });
      const goal = "我鼠标指的这个是什么";
      const selection = "解释我选中的这段";
      const sameSelection = ["same interim CUA", "interim to final CUA", "rephrased final CUA"].includes(change);
      const toolGoal = change === "named final CUA" ? "点击保存" : change === "pointer final CUA" ? goal
        : change === "rephrased final CUA" ? "解释我选中的这段话" : selection;
      const interrupt = () => {
        live.callbacks!.onInterrupted!();
        live.callbacks!.onInteractionStatus!("IDLE");
      };
      if (change === "after interruption") {
        live.callbacks!.onTranscript!({ role: "user", text: "我鼠标指的", final: false });
        interrupt();
        await Promise.resolve();
        request(goal);
      } else if (change === "typed replacement") {
        client.send({ type: "input.text", text: goal });
        await waitForCondition(() => live.textInputs.length === 1);
        live.callbacks!.onInteractionStatus!("IDLE");
        live.callbacks!.onInterrupted!(goal);
        await Promise.resolve();
      } else if (change.startsWith("interrupted") || change.endsWith("CUA")) {
        live.callbacks!.onTranscript!({ role: "user", text: selection, final: false });
      } else if (change === "interim to final") {
        live.callbacks!.onTranscript!({ role: "user", text: "我鼠标指的这个", final: false });
      } else {
        request(goal);
        live.callbacks!.onInteractionStatus!("IDLE"); // Qwen can emit IDLE immediately before its tools.
      }
      if (change.endsWith("CUA")) {
        live.callbacks!.onToolCall!([{ id: "run", name: "run_desktop_automation", args: { goal: toolGoal } }]);
      } else {
        inspect("pointer");
      }
      const first = await client.waitFor("command.dispatch");
      expect(first.action).toEqual({ kind: "inspect", includeUserReference: true });
      if (change.startsWith("interrupted")) interrupt();
      if (change === "new interim during CUA") live.callbacks!.onTranscript!({ role: "user", text: "点击保存", final: false });
      if (sameSelection) live.callbacks!.onTranscript!({ role: "user", text: selection, final: false });
      if (change.endsWith("final CUA")) request(toolGoal);
      if (change === "next request") request("点击保存");
      if (change === "interim to final") request(goal);
      if (change === "different display" || change === "different application") {
        client.send({ ...frame, frameId: 2, captureNtpMs: 3000, ...(change === "different display"
          ? { displayGeneration: 2, activeDisplayId: 2 } : { frontmostBundleId: "other.app" }) });
      }
      const userPoint = { x: 120, y: 233 };
      const controls = { frameId: 1, displayGeneration: 1, activeDisplayId: 1, bundleId: "test.editor", lineageId: "local",
        controls: [{ role: "AXButton", title: "查看", bounds: { x1: 105, y1: 195, x2: 192, y2: 251 }, enabled: true }] };
      client.send({ type: "command.result", commandId: first.commandId, status: "ok", userPoint, axControls: controls,
        axSnapshot: "[unchanged]\nSelected text: ```\nprivate\n```" });
      await waitForCondition(() => live.toolResponses.length === 1);
      const response = live.toolResponses[0]![0]!.response;
      expect(JSON.stringify(response)).not.toMatch(/private|local|axControls/);
      if (["same scope", "interim to final", "after interruption", "typed replacement"].includes(change)) {
        expect(response.userPoint).toEqual(userPoint);
        expect(response.axSnapshot).toContain("查看");
      } else if (sameSelection) {
        expect(response.status).toBe("ok");
        expect(cua.requests[0]?.promptMetadata).toContain("private");
      } else {
        expect(response).toMatchObject({ status: "skipped_stale" });
        expect(response.userPoint).toBeUndefined();
      }
      request("点击保存");
      inspect("name");
      const next = await client.waitFor("command.dispatch");
      expect(next.action).toEqual({ kind: "inspect" });
      client.send({ type: "command.result", commandId: next.commandId, status: "ok", userPoint,
        axSnapshot: "[unchanged]\nSelected text: ```\nold client\n```" });
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(live.toolResponses[1]![0]!.response).toEqual({ status: "ok", axSnapshot: "[unchanged]" });
      expect(cua.requests).toHaveLength(sameSelection ? 1 : 0);
      await client.close();
    });

  it("resolves Live and CUA annotations from fresh local AX bounds without sending controls to providers", async () => {
    const live = new MockLiveAdapter();
    const name = "draw_screen_annotation";
    const args = { kind: "box", targetDescription: "保存" };
    const guess = { x1: 1, y1: 2, x2: 3, y2: 4 };
    const cua = new ScriptedCuaAdapter([() => ({
      interactionId: "draw", calls: [{ id: "box", name, args: { ...args, rect: guess, points: [{ x: 2, y: 3 }, { x: 3, y: 5 }] } }],
    })]);
    gateway = createGatewayServer({
      port: 0, host: "127.0.0.1", dbPath: ":memory:", liveFactory: () => live, cuaAdapter: cua,
      liveFrameMinIntervalMs: 0, cuaPostActionFrameWaitMs: 0,
    });
    const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`);
    client.send({ type: "session.start", sessionId: "ax",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
    await client.waitFor("session.ready");
    const frame = { type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
      activeDisplayId: 1, widthPx: 1440, heightPx: 900, jpegBase64: "image", frontmostBundleId: "test.editor" } as const;
    client.send(frame);
    await waitForCondition(() => live.videoFrames.length === 1);
    const rect = { x1: 120, y1: 230, x2: 200, y2: 264 };
    const cancel = { ...rect, x1: 320, x2: 400 };
    const inspect = async (frameId: number, title: string, bounds = rect, explicit = false) => {
      const dispatch = await client.waitFor("command.dispatch");
      expect(dispatch.basisFrameId).toBe(frameId);
      expect(dispatch.action).toEqual(explicit ? { kind: "inspect" } : { kind: "inspect", localOnly: true });
      client.send({ type: "command.result", commandId: dispatch.commandId, status: "ok",
        ...(explicit ? { axSnapshot: "[unchanged]" } : {}), axControls: {
          frameId, displayGeneration: 1, activeDisplayId: 1, bundleId: "test.editor", lineageId: "local-only-window",
          controls: [{ role: "AXButton", title, bounds, enabled: true },
            { role: "AXButton", title: "Cancel", bounds: cancel, enabled: true }],
        } });
    };
    const draw = async (bounds: typeof rect) => {
      const shape = await client.waitFor("command.dispatch");
      expect(shape.action).toEqual({ kind: "shape", shape: "box", rect: bounds });
      client.send({ type: "command.result", commandId: shape.commandId, status: "ok" });
    };

    live.callbacks?.onToolCall?.([{ name, id: "live", args },
      { name, id: "cancel", args: { ...args, targetDescription: "取消" } }]);
    await inspect(1, "Save");
    await draw(rect);
    await draw(cancel);
    await waitForCondition(() => live.toolResponses.length === 2);
    const moved = { ...rect, x1: 135 };
    live.callbacks?.onToolCall?.([{ name: "inspect_active_window", id: "read", args: {} }]);
    await inspect(1, "Save", moved, true);
    await waitForCondition(() => live.toolResponses.length === 3);
    expect(live.toolResponses[2]?.[0]?.response).toEqual({ status: "ok", axSnapshot: "[unchanged]" });
    live.callbacks?.onToolCall?.([{ name: "run_desktop_automation", id: "cua", args: { goal: "mark it" } }]);
    await draw(moved);
    await waitForCondition(() => live.toolResponses.length === 4);

    client.send({ ...frame, frameId: 2 });
    await waitForCondition(() => live.videoFrames.length === 2);
    live.callbacks?.onToolCall?.([{ name, id: "negative", args }]);
    await inspect(2, "Don't Save");
    await waitForCondition(() => live.toolResponses.length === 5);
    expect(live.toolResponses[4]?.[0]?.response.status).toBe("error");
    expect(client.drainReceived().some(m => m.type === "command.dispatch")).toBe(false);
    live.callbacks?.onToolCall?.([{ name, id: "fallback", args: { ...args, rect: guess } }]);
    await draw(guess);
    await waitForCondition(() => live.toolResponses.length === 6);
    expect(live.toolResponses[5]?.[0]?.response.status).toBe("ok");
    expect(JSON.stringify([cua.requests, live.toolResponses])).not.toContain("local-only-window");
    await client.close();
  });

  it("distinguishes a stale action, speech alone and a fresh typing retry in the session trace", async () => {
    const live = new MockLiveAdapter();
    const cua = new ScriptedCuaAdapter([
      () => ({ interactionId: "one", calls: [{ id: "click", name: "click", args: { x: 225, y: 143 } }] }),
      () => ({ interactionId: "two", calls: [{ id: "type", name: "type", args: { text: "上海", done: true } }] }),
    ]);
    gateway = createGatewayServer({
      port: 0, host: "127.0.0.1", dbPath: ":memory:", liveFactory: () => live, cuaAdapter: cua,
      cuaPostActionFrameWaitMs: 5, cuaFreshFrameTimeoutMs: 20,
    });
    const port = await gateway.ready;
    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({ type: "session.start", sessionId: "retry",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
    await client.waitFor("session.ready");
    const frame = { type: "media.frame", frameId: 1, captureNtpMs: 100, sentAtNtpMs: 110,
      displayGeneration: 1, widthPx: 1440, heightPx: 900, jpegBase64: "img" } as const;
    client.send(frame);
    await waitForCondition(() => live.videoFrames.length === 1);
    const run = (id: string) => live.callbacks!.onToolCall!([
      { name: "run_desktop_automation", id, args: { goal: "Private search goal" } },
    ]);
    run("first");
    const click = await client.waitFor("command.dispatch");
    expect(click.action.kind).toBe("click");
    client.send({ type: "command.result", commandId: click.commandId, status: "ok", actionCompletedAtNtpMs: 200 });
    await waitForCondition(() => live.toolResponses.length === 1);
    live.callbacks!.onTranscript!({ role: "assistant", final: true, text: "我这就输入上海。" });
    client.send({ ...frame, frameId: 2, captureNtpMs: 250, sentAtNtpMs: 290 });
    run("retry");
    const type = await client.waitFor("command.dispatch");
    expect(type).toMatchObject({ basisFrameId: 2, action: { kind: "type", text: "上海" } });
    client.send({ type: "command.result", commandId: type.commandId, status: "ok" });
    await waitForCondition(() => live.toolResponses.length === 2);
    const response = await fetch(`http://127.0.0.1:${port}/v1/session/status`);
    const { sessions } = await response.json() as { sessions: { recentTrace: { kind: string }[] }[] };
    const trace = sessions[0]!.recentTrace;
    expect(trace.map(e => e.kind)).toEqual([
      "automation.start", "command.dispatch", "command.result", "automation.result", "voice.transcript",
      "automation.start", "command.dispatch", "command.result", "automation.result",
    ]);
    expect(trace[3]).toMatchObject({ callId: "first", status: "skipped_stale", reason: "post_action_frame_timeout", stepsExecuted: 1 });
    expect(trace[8]).toMatchObject({ callId: "retry", status: "ok", stepsExecuted: 1 });
    expect(JSON.stringify(trace)).not.toContain("Private search goal");
    await client.close();
  });

  describe("saved routines", () => {
    const bundleId = "test.editor";
    const step = (title: string) => ({ bundleId, role: "AXButton", title });
    const clickTurn = (x: number, done = false) => () => ({
      interactionId: "model", calls: [{ id: "click", name: "click", args: { x, y: 100, done } }],
    });
    let store: TaskCheckpointStore;
    let client: WsTestClient;
    let live: MockLiveAdapter;
    let cua: ScriptedCuaAdapter;
    let frameId: number;
    const input = (text: string) => client.send({ type: "input.text", text });
    const report = () => client.waitFor("voice.transcript", m => m.role === "assistant");
    const frame = (id: number, captureNtpMs = id * 100) => {
      frameId = id;
      client.send({ type: "media.frame", frameId, captureNtpMs, sentAtNtpMs: id * 100 + 50,
        displayGeneration: 1, activeDisplayId: 1, widthPx: 1440, heightPx: 900,
        supportsApplicationOpened: true,
        changedRect: { x1: 80, y1: 80, x2: 160, y2: 120 },
        jpegBase64: "img" + id, frontmostBundleId: bundleId });
    };
    const start = async (...handlers: ConstructorParameters<typeof ScriptedCuaAdapter>[0]) => {
      store = new TaskCheckpointStore({ dbPath: ":memory:" });
      live = new MockLiveAdapter();
      cua = new ScriptedCuaAdapter(handlers);
      gateway = createGatewayServer({
        port: 0, host: "127.0.0.1", taskStore: store, liveFactory: () => live, cuaAdapter: cua,
        cuaPostActionFrameWaitMs: 300, cuaFreshFrameTimeoutMs: 300,
      });
      client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`);
      client.send({ type: "session.start", sessionId: "routine",
        display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
      await client.waitFor("session.ready");
      frame(1);
    };
    const inspect = async (title: string, x: number, app = bundleId, role = "AXButton", moved = false) => {
      const dispatch = await client.waitFor("command.dispatch");
      expect(dispatch.basisFrameId).toBe(frameId);
      expect(dispatch.action).toEqual({ kind: "inspect", localOnly: true });
      if (moved) frame(frameId + 1);
      client.send({ type: "command.result", commandId: dispatch.commandId, status: "ok",
        axSnapshot: "private tree", axControls: {
          frameId, displayGeneration: 1, activeDisplayId: 1, bundleId: app, lineageId: "private window",
          controls: title ? [{ role, title, enabled: true,
            bounds: { x1: x - 10, x2: x + 10, y1: 90, y2: 110 } }] : [],
        } });
    };
    const click = async (x: number, status: "ok" | "blocked_safety" = "ok") => {
      const dispatch = await client.waitFor("command.dispatch");
      expect(dispatch).toMatchObject({ basisFrameId: frameId, requiredBundleId: bundleId, op: "ready",
        action: { kind: "click", point: { x, y: 100 }, button: "left" } });
      client.send({ type: "command.result", commandId: dispatch.commandId, status,
        actionCompletedAtNtpMs: frameId * 100 + 60 });
    };
    afterEach(async () => {
      await client.close();
      store.close();
    });

    it("settles only validated routine results and keeps local controls out of receipts", async () => {
      await start(clickTurn(100, true));
      for (const [index, request] of ["保存流程 偏好：打开设置", "运行流程 偏好", "运行流程 不存在"].entries()) {
        input(request);
        if (index < 2) {
          await inspect("Settings", 100);
          await click(100);
          frame(index + 2);
        }
        await report();
        const receipts = client.drainReceived().flatMap(m => m.type === "session.status" && m.receipt ? [m.receipt] : []);
        expect(receipts).toEqual([index === 2 ? { kind: "error", text: "流程执行失败" }
          : { kind: "success", text: index ? "流程已完成" : "流程已保存" }]);
      }
    });

    it("saves only semantic steps after completion and replays moved controls locally", async () => {
      await start(clickTurn(100), clickTurn(200, true));
      input("保存流程 偏好：打开设置并取消 (private goal)");
      await inspect("Settings", 100);
      await click(100);
      frame(2, 155); // Captured before action completion, delivered later.
      frame(3);
      await inspect("Cancel", 200);
      await click(200);
      expect(store.getRoutine("偏好")).toBeUndefined();
      frame(4);
      await report();
      expect(store.getRoutine("偏好")).toEqual([step("Settings"), step("Cancel")]);
      expect(store.buildBootstrapMemoryContext()).not.toContain("Settings");
      input("run routine 偏好");
      await inspect("设置", 450);
      await click(450);
      frame(5);
      await inspect("Cancel", 630);
      await click(630);
      frame(6);
      await report();
      expect(live.textInputs).toEqual([]);
      expect(cua.requests).toHaveLength(2);
      expect(JSON.stringify(cua.requests)).not.toContain("private tree");
    });

    it("asks CUA for only the unresolved click and resumes locally after its post-action frame", async () => {
      await start(clickTurn(240, true));
      store.saveRoutine("prefs", [step("Settings"), step("Advanced"), step("Cancel")]);
      input("运行流程 prefs");
      await inspect("Settings", 150);
      await click(150);
      frame(2);
      await inspect("", 0);
      await click(240);
      frame(3);
      await inspect("Cancel", 330);
      await click(330);
      frame(4);
      await report();
      expect(cua.requests).toHaveLength(1);
      expect(cua.requests[0]?.goal).toContain("Advanced");
      expect(cua.requests[0]?.screenshot?.dataBase64).toBe("img2");
      expect(JSON.stringify(cua.requests)).not.toMatch(/private tree|Settings|Cancel|prefs/);
    });

    it("does not save an incomplete run or persist field values, typing or credentials", async () => {
      await start(clickTurn(100), clickTurn(200), clickTurn(200), () => ({
        interactionId: "type", calls: [{ id: "type", name: "type", args: { text: "private", done: true } }],
      }));
      input("save routine prefs: click settings");
      await inspect("Settings", 100);
      await click(100);
      frame(2);
      await inspect("Secret", 200, bundleId, "AXTextField");
      await report();
      expect(store.getRoutine("prefs")).toBeUndefined();
      input("save routine prefs: click account");
      await inspect("private@example.com", 200);
      await report();
      input("save routine prefs: type in field");
      await report();
      expect(store.getRoutine("prefs")).toBeUndefined();
      expect(client.drainReceived().some(m => m.type === "command.dispatch")).toBe(false);
      expect(cua.requests.every(req => !req.onToolPreview)).toBe(true);
    });

    it("accepts verified completion, but preserves a previous save on refusal or missing post-action frame", async () => {
      const reply = (outputText: string) => () => ({ interactionId: "result", calls: [], outputText });
      await start(clickTurn(100), reply("Done."), clickTurn(100), reply("I cannot do that."), clickTurn(100, true));
      for (const title of ["Settings", "Export", "Save"]) {
        input("save routine prefs: change preferences");
        await inspect(title, 100);
        await click(100);
        if (title !== "Save") frame(frameId + 1);
        await report();
        expect(store.getRoutine("prefs")).toEqual([step("Settings")]);
      }
    });

    it("rejects a changed screen even when the new AX snapshot contains a valid button under the old click", async () => {
      await start(clickTurn(100, true));
      input("save routine prefs: click Settings");
      await inspect("Cancel", 100, bundleId, "AXButton", true);
      await report();
      expect(store.getRoutine("prefs")).toBeUndefined();
      expect(client.drainReceived().some(m => m.type === "command.dispatch")).toBe(false);
    });

    it("does not click a similar, disabled, duplicate or overlapped control", async () => {
      await start();
      const button = { title: "保存", role: "AXButton", enabled: true, bounds: { x1: 20, x2: 80, y1: 20, y2: 80 } };
      const literal = { ...button, title: "Save Button" };
      for (const [title, controls] of [
        ["保存", [{ ...button, title: "保存并发布" }]], ["保存", [{ ...button, enabled: false }]],
        ["保存", [button, button]], ["保存", [button, { ...button, title: "Cancel" }]],
        ["Save Button", [literal, literal]], ["Save Button", [{ ...literal, enabled: false }]],
        ["第二个选项", [{ ...button, title: "第二个选项", enabled: false }]],
      ] as [string, typeof button[]][]) {
        store.saveRoutine("save", [step(title)]);
        input("run routine save");
        const { commandId } = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId, status: "ok", axControls: {
          frameId, displayGeneration: 1, activeDisplayId: 1, bundleId, lineageId: "window", controls,
        } });
        await report();
      }
      expect(cua.requests).toHaveLength(0);
      expect(client.drainReceived().some(m => m.type === "command.dispatch")).toBe(false);
    });

    it("does not grant approval to a replacement control or allow a fallback to open another app", async () => {
      await start(() => ({ interactionId: "fallback",
        calls: [{ id: "open", name: "open_application_or_url", args: { appName: "Other" } }] }));
      store.saveRoutine("trash", [step("Delete")]);
      input("run routine trash");
      await inspect("Delete", 100);
      const { action } = await client.waitFor("command.dispatch");
      if (action.kind !== "confirm") throw new Error("Expected confirmation");
      frame(2);
      client.send({ type: "confirm.decision", confirmId: action.confirmId, approved: true });
      await report();
      input("run routine trash");
      await inspect("", 0);
      await report();
      expect(cua.requests).toHaveLength(1);
      expect(client.drainReceived().some(m => m.type === "command.dispatch")).toBe(false);
    });

    it("stops without fallback on app mismatch, denial, rejected confirmation and physical input", async () => {
      await start();
      store.saveRoutine("prefs", [step("Settings"), step("Cancel")]);
      input("run routine prefs");
      await inspect("Settings", 90, "another.app");
      await report();
      input("run routine prefs");
      await inspect("Settings", 90);
      await click(90, "blocked_safety");
      await report();
      store.saveRoutine("trash", [step("Delete")]);
      input("run routine trash");
      await inspect("Delete", 120);
      const confirm = await client.waitFor("command.dispatch");
      if (confirm.action.kind !== "confirm") throw new Error("Expected confirmation");
      client.send({ type: "confirm.decision", confirmId: confirm.action.confirmId, approved: false });
      await report();
      input("run routine prefs");
      await inspect("Settings", 110);
      await click(110);
      client.send({ type: "input.nack", scope: "pointer", revision: 1, latestValidFrameId: 2, observedAtNtpMs: 170 });
      frame(2);
      await report();
      expect(cua.requests).toHaveLength(0);
      expect(client.drainReceived().some(m => m.type === "command.dispatch" && m.op === "ready")).toBe(false);
    });
  });

  describe("instant input", () => {
    const frame = { type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
      widthPx: 1440, heightPx: 900, jpegBase64: "image", frontmostBundleId: "com.apple.Safari" } as const;
    let live: MockLiveAdapter;
    let cua: ScriptedCuaAdapter;
    let client: WsTestClient;
    let port: number;
    let operations: object[];

    beforeEach(async () => {
      live = new MockLiveAdapter();
      cua = new ScriptedCuaAdapter([]);
      operations = [];
      gateway = createGatewayServer({
        onOperation: event => operations.push(event),
        port: 0, host: "127.0.0.1", dbPath: ":memory:", liveFactory: () => live, cuaAdapter: cua,
      });
      port = await gateway.ready;
      client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
      client.send({ type: "session.start", sessionId: "instant",
        display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
      await client.waitFor("session.ready");
      client.send(frame);
      await waitForCondition(() => live.videoFrames.length === 1);
      vi.spyOn(macOpen, "launchMacApplication").mockResolvedValue(undefined);
      vi.spyOn(macOpen, "launchMacUrl").mockResolvedValue(undefined);
    });

    afterEach(async () => {
      await client.close();
      vi.restoreAllMocks();
    });

    const run = (id: string, goal: string, maxSteps?: number) =>
      live.callbacks!.onToolCall!([{ id, name: "run_desktop_automation", args: { goal, maxSteps } }]);
    const say = (text: string, final = true) =>
      live.callbacks!.onTranscript!({ role: "user", text, final, ...(!final && { stabilizedText: text }) });
    const flush = async () => {
      client.ws.ping();
      await once(client.ws, "pong");
    };
    const hit = (x: number, done = true) => ({ interactionId: "click", calls: [
      { id: "hit", name: "click", args: { x, y: 300, done } },
    ] });
    const resultFrame = (frameId: number, jpegBase64: string) => client.send({
      ...frame, frameId, captureNtpMs: 2100 + frameId * 100, jpegBase64,
      changedRect: { x1: 50, y1: 20, x2: 300, y2: 140 },
    });
    const verified = (evidence: string) => ({ interactionId: "verified", calls: [
      { id: "verify", name: "goal_step", args: { evidence, x: 122, y: 60, complete: true } },
    ] });
    const receipts = () => client.drainReceived().flatMap(m => m.type === "session.status" && m.receipt ? [m.receipt] : []);
    const oneReceipt = async () => {
      const status = await client.waitFor("session.status", m => !!m.receipt);
      await flush();
      expect(receipts()).toEqual([]);
      return status;
    };

    it.each(["current", "switch", "stop"])("recoverTypedDraft reports a late send failure only to its owner (%s)", async mode => {
      let rejectText: (reason: Error) => void;
      vi.spyOn(live, "sendText").mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectText = reject; }));
      const inputId = "11111111-3333-4aaa-aaaa-222222222222";
      client.send({ type: "input.text", text: "今天天气怎么样？", inputId });
      await waitForCondition(() => !!rejectText);
      if (mode === "switch") {
        vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100));
        say("点击第一项");
        run("new", "点击第一项");
        const command = await client.waitFor("command.dispatch");
        rejectText!(new Error("first request failed"));
        client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
        await waitForCondition(() => live.toolResponses.flat().some(reply => reply.id === "new"));
      } else {
        if (mode === "stop") {
          client.send({ type: "input.nack", revision: 1, scope: "escape", observedAtNtpMs: 2100, latestValidFrameId: 1 });
          await flush();
        }
        rejectText!(new Error("first request failed"));
      }
      await flush();
      expect(client.drainReceived().filter(m => m.type === "session.error"))
        .toMatchObject(mode === "current" ? [{ code: "LIVE_TEXT_SEND_FAILED", inputId }] : []);
    });

    describe("waiting desktop tasks", () => {
      const goal = "点击第一个结果";
      const waiting = { interactionId: "loading", calls: [{ id: "wait", name: "wait", args: {
        until: { expected: "结果可用", region: { x1: 100, y1: 100, x2: 800, y2: 800 }, next: goal },
      } }] };
      const changed = () => client.send({ ...frame, frameId: 2, captureNtpMs: 2400, jpegBase64: "ready",
        changedRect: { x1: 160, y1: 250, x2: 440, y2: 360 } });
      const start = async (source = "live", next: CuaTurnResponse = hit(200)) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldClearNativeTimers: true });
        if (source === "live") Object.assign(live, { supportsTaskWait: true });
        const model = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(waiting).mockResolvedValueOnce(next);
        say(goal);
        if (source === "action_check") live.callbacks!.onInteractionStatus!("IDLE", true);
        else run("task", goal);
        await flush();
        return model;
      };
      afterEach(() => { vi.useRealTimers(); });

      it("statusRoundTrip publishes desktop progress and scopes pause and resume to one run", async () => {
        const model = await start();
        const statuses = () => client.drainReceived().filter(m => m.type === "session.status");
        const initial = statuses();
        expect(initial).toMatchObject([
          { task: { runId: 1, revision: 1, phase: "accepted" } },
          { task: { runId: 1, revision: 2, phase: "thinking" } },
          { task: { runId: 1, revision: 3, phase: "waiting", reason: "external" } },
        ]);
        live.callbacks!.onInteractionStatus!("IDLE", false);
        await flush();
        expect(statuses()).toMatchObject([{ activeTask: goal, task: initial.at(-1)!.task }]);
        const control = async (action: string, runId: number) => {
          client.ws.send(JSON.stringify({ type: "task.control", action, runId }));
          await flush();
          await flush();
        };
        await control("pause", 2);
        expect(statuses()).toHaveLength(0);
        expect(model).toHaveBeenCalledOnce();
        await control("pause", 1);
        expect(statuses().at(-1)).toMatchObject({ receipt: { kind: "paused" }, task: { runId: 1, phase: "paused", reason: "user" } });
        changed();
        await control("resume", 1);
        expect(model).toHaveBeenCalledTimes(2);
        expect(model.mock.calls[1]![0].screenshot?.dataBase64).toBe("ready");
        const resumed = client.drainReceived();
        const click = resumed.find(m => m.type === "command.dispatch");
        expect(resumed).toContainEqual(expect.objectContaining({ task: expect.objectContaining({ runId: 2, phase: "acting" }) }));
        await control("dismiss", 1);
        expect(statuses()).toHaveLength(0);
        client.send({ type: "command.result", commandId: click!.commandId, status: "ok" });
        await flush();
        await flush();
        expect(statuses().at(-1)).toMatchObject({ task: { runId: 2, phase: "done" }, receipt: { kind: "success" } });
        expect(model).toHaveBeenCalledTimes(2);
      });

      it.each(["打开日历", "点击第一项，最多 2"])("statusRoundTrip retires the waiting run before %s", async text => {
        await start();
        client.drainReceived();
        client.send({ type: "input.text", text });
        if (text.startsWith("打开")) {
          const open = await client.waitFor("command.dispatch", m => m.action.kind === "authorize_open");
          client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
        }
        await flush();
        await flush();
        const changes = client.drainReceived().filter(m => m.type === "session.status");
        expect(changes[0]?.task).toMatchObject({ runId: 1, phase: "stopped" });
        expect(changes.filter(m => m.receipt)).toHaveLength(1);
        expect(changes.at(-1)?.task).toBeUndefined();
        expect(macOpen.launchMacApplication).toHaveBeenCalledTimes(text.startsWith("打开") ? 1 : 0);
      });

      it.each(["pause", "pointer", "resume"] as const)("statusRoundTrip honors the last %s while a pause settles", async mode => {
        let settle!: () => void;
        const runner = vi.spyOn(CuaRunner.prototype, "run").mockImplementationOnce(() => new Promise(resolve => {
          settle = () => resolve({ status: "cancelled_by_user", stepsExecuted: 0, skippedStaleCount: 0, summary: "" });
        })).mockResolvedValue({ status: "ok", stepsExecuted: 0, skippedStaleCount: 0, summary: "" });
        say(goal);
        run("task", goal);
        await waitForCondition(() => !!settle);
        client.send({ type: "task.control", action: "pause", runId: 1 });
        client.send({ type: "task.control", action: "resume", runId: 1 });
        if (mode === "pointer") client.send({ type: "input.nack", scope: mode, revision: 1, latestValidFrameId: 1, observedAtNtpMs: 2010 });
        else client.send({ type: "task.control", action: mode, runId: 1 });
        await flush();
        settle();
        await flush();
        expect(runner).toHaveBeenCalledTimes(mode === "resume" ? 2 : 1);
      });

      it.each(["live", "action_check"])("waitSurvivesIdleWatchdog and finishes only on session.status (%s)", async source => {
        const model = await start(source);
        const replies = source === "live" ? [{ id: "task", response: { status: "waiting" } }] : [];
        expect(live.toolResponses.flat()).toMatchObject(replies);
        const response = await fetch(`http://127.0.0.1:${port}/v1/session/status`);
        expect(await response.json()).toMatchObject({ sessions: [
          { activeToolCalls: 0, interactionStatus: "IN_PROGRESS", activeTask: goal },
        ] });
        await vi.advanceTimersByTimeAsync(120_000);
        await flush();
        expect(live.closeCount).toBe(0);
        expect(live.callbacks!.hasActiveDesktopTask!()).toBe(true);
        expect(model).toHaveBeenCalledOnce();
        const messages = client.drainReceived();
        expect(messages.filter(m => m.type === "command.dispatch" || m.type === "session.status" && m.receipt)).toEqual([]);
        expect(messages.filter(m => m.type === "voice.transcript" && m.role === "assistant"))
          .toMatchObject([{ text: expect.stringContaining("仍在等待") }]);
        changed();
        await flush();
        await vi.advanceTimersByTimeAsync(2_000);
        await flush();
        const [click] = client.drainReceived().filter(m => m.type === "command.dispatch");
        expect(click).toMatchObject({ basisFrameId: 2, action: { kind: "click" } });
        client.send({ type: "command.result", commandId: click!.commandId, status: "ok" });
        await flush();
        await flush();
        expect(receipts()).toEqual([{ kind: "success", text: "已点击" }]);
        expect(live.callbacks!.hasActiveDesktopTask!()).toBe(false);
        expect(live.toolResponses.flat()).toMatchObject(replies);
        expect(model).toHaveBeenCalledTimes(2);
        expect(operations.filter(e => "stage" in e && e.stage === "automation.result"))
          .toMatchObject([{ status: "ok", runId: 1 }]);
        await vi.advanceTimersByTimeAsync(115_000);
        expect(live.closeCount).toBe(1);
      });

      it.each(["停", "请停止操作", "停止当前任务。"])("stopBeforeWake drops a pending change and releases waiting tool echoes (%s)", async stop => {
        const model = await start();
        run("echo", "点击结果列表第一项");
        changed();
        await flush();
        expect(live.toolResponses.flat()).toMatchObject([
          { id: "task", response: { status: "waiting" } }, { id: "echo", response: { status: "waiting" } },
        ]);
        say(stop);
        await vi.advanceTimersByTimeAsync(300_000);
        await flush();
        expect(model).toHaveBeenCalledOnce();
        expect(receipts()).toEqual([{ kind: "info", text: "已停止" }]);
        expect(live.toolResponses.flat()).toHaveLength(2);
      });

      it("switchDropsOldWake even when a replacement gets only a verbal reply", async () => {
        const model = await start("live", hit(600));
        changed();
        await flush();
        say("算了，换成点击第三项");
        live.callbacks!.onInteractionStatus!("IDLE", true);
        await vi.advanceTimersByTimeAsync(2000);
        await flush();
        expect(model.mock.calls.map(([r]) => r.goal)).toEqual([goal, "点击第三项"]);
        const commands = client.drainReceived().filter(m => m.type === "command.dispatch");
        expect(commands).toMatchObject([{ action: { kind: "click", point: { x: 600 } } }]);
        client.send({ type: "command.result", commandId: commands[0]!.commandId, status: "ok" });
        await flush();
        await vi.advanceTimersByTimeAsync(300_000);
        await flush();
        expect(model).toHaveBeenCalledTimes(2);
        expect(live.toolResponses.flat()).toMatchObject([{ id: "task", response: { status: "waiting" } }]);
        expect(receipts()).toEqual([{ kind: "success", text: "已点击" }]);
      });

      it.each(["暂停一下", "停止", "点击第一项"])("recoverTypedDraft settles only inputs owned by the current run (%s)", async text => {
        await start();
        client.drainReceived();
        const inputId = "11111111-3333-4aaa-aaaa-222222222222";
        client.send({ type: "input.text", text, inputId });
        await flush();
        await flush();
        const terminal = client.drainReceived().find(m => m.type === "session.status" &&
          (m.task?.phase === "stopped" || m.task?.phase === "paused"));
        expect(terminal).toMatchObject({ task: { runId: 1 } });
        expect(terminal?.type === "session.status" && terminal.task?.inputId)
          .toBe(text === "点击第一项" ? undefined : inputId);
      });

      it.each(["暂停一下", "暂停", "停止", "停一下"].flatMap(text =>
        ["speech", "text"].map(source => ({ text, source }))))("pauseVariants $source $text then continue", async ({ text, source }) => {
        const model = await start();
        if (source === "speech") {
          say(text, false);
          say(text);
        } else client.send({ type: "input.text", text });
        await flush();
        changed();
        await vi.advanceTimersByTimeAsync(2000);
        await flush();
        const resumable = text.startsWith("暂停");
        expect(receipts()).toMatchObject([resumable ? { kind: "paused" } : { kind: "info", text: "已停止" }]);
        expect(model).toHaveBeenCalledOnce();
        say("继续");
        await flush();
        expect(model).toHaveBeenCalledTimes(resumable ? 2 : 1);
        if (resumable) say("停止");
      });

      it("pauses a waiting task until explicit continuation, keeping an unread clarification", async () => {
        const model = await start();
        say("暂停");
        await flush();
        changed();
        await flush();
        say("左边那个");
        say("好的");
        await vi.advanceTimersByTimeAsync(2000);
        await flush();
        expect(model).toHaveBeenCalledOnce();
        expect(receipts()).toMatchObject([{ kind: "paused" }]);
        say("继续");
        await flush();
        expect(model).toHaveBeenCalledTimes(2);
        expect(model.mock.calls[1]![0].promptMetadata).toContain("左边那个");
        expect(model.mock.calls[1]![0].screenshot?.dataBase64).toBe("ready");
        expect(live.toolResponses.flat()).toHaveLength(1);
        say("停");
      });

      it.each(["continue", "replace"])("settles the old wait before an immediate %s on pause", async mode => {
        const model = await start();
        say("暂停");
        say("继续");
        if (mode === "replace") {
          say("点击第三项");
          run("new", "点击第三项");
        }
        await flush();
        expect(model.mock.calls.map(([r]) => r.goal)).toEqual([goal, mode === "replace" ? "点击第三项" : goal]);
        if (mode === "continue") expect(operations.filter(e => "stage" in e && e.stage === "task.input"))
          .toMatchObject([{ status: "pause" }, { status: "resume" }]);
        expect(live.toolResponses.flat()).toHaveLength(1);
        say("停");
      });

      it.each(["onClose", "onGoAway"] as const)("does not wake after an upstream %s", async close => {
        const model = await start();
        live.callbacks![close]!();
        changed();
        await flush();
        await vi.advanceTimersByTimeAsync(300_000);
        await flush();
        expect(model).toHaveBeenCalledOnce();
        expect(operations.filter(e => "stage" in e && e.stage === "automation.result"))
          .toMatchObject([{ status: "cancelled_by_user" }]);
        expect(live.toolResponses.flat()).toMatchObject([{ id: "task", response: { status: "waiting" } }]);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch" ||
          m.type === "voice.transcript" && m.role === "assistant")).toEqual([]);
      });

      it.each(["before", "after"])("drops a late decision if Live disconnects %s the wait", async order => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldClearNativeTimers: true });
        Object.assign(live, { supportsTaskWait: true });
        let release!: (turn: CuaTurnResponse) => void;
        const model = vi.spyOn(cua, "nextTurn");
        if (order === "after") model.mockResolvedValueOnce(waiting);
        model.mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValueOnce(hit(400));
        say(goal);
        run("task", goal);
        await flush();
        if (order === "after") {
          changed();
          await flush();
          await vi.advanceTimersByTimeAsync(2_000);
        }
        live.callbacks!.onClose!();
        release(order === "after" ? hit(200) : waiting);
        await flush();
        if (order === "before") changed();
        await flush();
        await vi.advanceTimersByTimeAsync(2_000);
        await flush();
        expect(live.connectCalls).toHaveLength(1);
        expect(model).toHaveBeenCalledTimes(order === "after" ? 2 : 1);
        expect(live.toolResponses.flat()).toHaveLength(order === "after" ? 1 : 0);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      });

      it("interrupts a wait for speech steering without restarting the task", async () => {
        const model = await start();
        say("好的");
        await flush();
        expect(model).toHaveBeenCalledOnce();
        say("在浏览器里");
        await flush();
        expect(model).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(model.mock.calls[1]![0])).toContain("在浏览器里");
        expect(operations.filter(e => "stage" in e && e.stage === "automation.start")).toHaveLength(1);
        say("停");
      });

      it.each(["好的", "点击第三项"])("keeps a speculative Qwen paraphrase from acting before late speech %s", async text => {
        const model = await start();
        live.callbacks!.onInterrupted!();
        live.callbacks!.onInteractionStatus!("IDLE", false, undefined, undefined, "discard");
        await vi.advanceTimersByTimeAsync(501);
        run("echo", "点击结果列表第一项");
        await flush();
        expect(model).toHaveBeenCalledOnce();
        expect(live.toolResponses.flat()).toMatchObject([
          { id: "task", response: { status: "waiting" } }, { id: "echo", response: { status: "waiting" } },
        ]);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        lateFinal(text);
        await flush();
        expect(model.mock.calls.map(([r]) => r.goal)).toEqual(text === "好的" ? [goal] : [goal, text]);
        say("停");
      });

      it.each(["wake", "resume", "stop", "replace"])("executes an acknowledged dependent tool only after its prerequisite (%s)", async mode => {
        const model = await start();
        model.mockResolvedValueOnce(hit(400));
        const next = "然后点击第二个结果";
        say(next);
        run("next", next);
        await vi.advanceTimersByTimeAsync(120_000);
        await flush();
        expect(live.toolResponses.flat()).toMatchObject([
          { id: "task", response: { status: "waiting" } }, { id: "next", response: { status: "waiting" } },
        ]);
        const response = await fetch(`http://127.0.0.1:${port}/v1/session/status`);
        expect(await response.json()).toMatchObject({ sessions: [{ activeToolCalls: 0, activeTask: goal }] });
        expect(model).toHaveBeenCalledOnce();
        if (mode !== "wake") {
          say("暂停");
          await flush();
        }
        changed();
        await flush();
        if (mode === "resume") say("继续");
        if (mode === "stop" || mode === "replace") {
          say(mode === "stop" ? "停" : "解释这个词");
          say("继续");
          await vi.advanceTimersByTimeAsync(300_000);
          await flush();
          expect(model).toHaveBeenCalledOnce();
          expect(live.toolResponses.flat()).toHaveLength(2);
          return;
        }
        await vi.advanceTimersByTimeAsync(2_000);
        await flush();
        const [first] = client.drainReceived().filter(m => m.type === "command.dispatch");
        expect(first?.action).toMatchObject({ kind: "click", point: { x: 200 } });
        client.send({ type: "command.result", commandId: first!.commandId, status: "ok", actionCompletedAtNtpMs: 2450 });
        client.send({ ...frame, frameId: 3, captureNtpMs: 2500, jpegBase64: "second" });
        await flush();
        await flush();
        const [second] = client.drainReceived().filter(m => m.type === "command.dispatch");
        expect(second?.action).toMatchObject({ kind: "click", point: { x: 400 } });
        client.send({ type: "command.result", commandId: second!.commandId, status: "ok" });
        await flush();
        await flush();
        expect(model).toHaveBeenCalledTimes(3);
        expect(live.toolResponses.flat()).toHaveLength(2);
        expect(live.callbacks!.hasActiveDesktopTask!()).toBe(false);
      });

      it.each(["first", "second"])("releases a dependent tool that arrived before the %s wait", async order => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldClearNativeTimers: true });
        Object.assign(live, { supportsTaskWait: true });
        let release!: (turn: CuaTurnResponse) => void;
        const model = vi.spyOn(cua, "nextTurn");
        if (order === "second") model.mockResolvedValueOnce(waiting);
        model.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        say(goal);
        run("task", goal);
        await flush();
        if (order === "second") {
          changed();
          await flush();
          await vi.advanceTimersByTimeAsync(2_000);
        }
        const next = "然后点击第二个结果";
        say(next);
        run("next", next);
        release(waiting);
        await flush();
        expect(Object.fromEntries(live.toolResponses.flat().map(r => [r.id, r.response.status])))
          .toEqual({ task: "waiting", next: "waiting" });
        say("停");
        await flush();
        expect(model).toHaveBeenCalledTimes(order === "second" ? 2 : 1);
        expect(live.toolResponses.flat()).toHaveLength(2);
      });

      it("does not interrupt a second wait for an unchanged correction", async () => {
        const model = await start("live", waiting);
        say("在浏览器里");
        await flush();
        say("在浏览器里");
        await flush();
        await flush();
        expect(model).toHaveBeenCalledTimes(2);
        expect(receipts()).toEqual([]);
        expect(live.callbacks!.hasActiveDesktopTask!()).toBe(true);
        say("停");
      });

      it("pauses instead of holding a tool open for a provider without waiting replies", async () => {
        const model = await start("unsupported");
        await flush();
        expect(live.toolResponses.flat()).toMatchObject([{ id: "task", response: { status: "paused" } }]);
        expect(receipts()).toMatchObject([{ kind: "paused" }]);
        expect(model).toHaveBeenCalledOnce();
      });

      it.each(["before", "after"])("pauses if an unsupported tool joins action_check %s the wait starts", async order => {
        const model = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(waiting);
        say(goal);
        live.callbacks!.onInteractionStatus!("IDLE", true);
        if (order === "after") await flush();
        run("late", goal);
        await flush();
        await flush();
        expect(live.toolResponses.flat()).toMatchObject([{ id: "late", response: { status: "paused" } }]);
        expect(receipts()).toMatchObject([{ kind: "paused", text: expect.stringContaining("不支持持续等待") }]);
        expect(model).toHaveBeenCalledOnce();
      });
    });

    const deliverable = { source: "会议纪要", destination: "新空白文档" };
    const deliver = () => live.callbacks!.onToolCall!([{
      id: "deliver", name: "run_desktop_automation", args: { goal: "整理纪要", deliverable },
    }]);
    const original = "把会议纪要的第 1、3 项写入新文档，不保存";
    const observeRun = () => vi.spyOn(CuaRunner.prototype, "run").mockResolvedValue({
      status: "ok", stepsExecuted: 0, skippedStaleCount: 0, summary: "",
    });

    it("keeps a confirmed submission failure visible without offering resume", async () => {
      const summary = "发送失败，草稿已保留";
      const goal = "发送消息";
      vi.spyOn(CuaRunner.prototype, "run").mockImplementationOnce(async params => {
        params.progress!.paused = "uncertain";
        return { status: "skipped_stale", reason: "submission_failed", summary, receipt: { kind: "paused", text: summary },
          stepsExecuted: 1, skippedStaleCount: 0 };
      });
      say(goal);
      run("job", goal);
      expect(await oneReceipt()).toMatchObject({
        task: { phase: "paused", reason: "uncertain" },
        receipt: { kind: "error", text: summary },
      });
    });

    it("statusRoundTrip excludes checked items outside the new selection", async () => {
      const goal = "依次勾选三个选项";
      const rows = (bits: string) => ["甲", "乙", "丙"].map((item, i) =>
        'AXCheckBox "' + item + '" value="' + bits[i] + '"').join("\n");
      vi.spyOn(CuaRunner.prototype, "run").mockImplementationOnce(async params => {
        const task = params.progress!;
        readSelection(task, rows("000"), rows("110"));
        params.onModelRequest!();
        applyGoalScope(task, "只做第三项", rows("110"));
        params.onModelRequest!();
        expect(task.verifiedItems?.size).toBe(2);
        readSelection(task, rows("110"), rows("001"));
        return { status: "ok", stepsExecuted: 2, skippedStaleCount: 0, summary: "", evidence: "goal" };
      });
      say(goal);
      run("job", goal);
      await flush();
      const tasks = client.drainReceived().flatMap(m => m.type === "session.status" && m.task ? [m.task] : []);
      expect(tasks.slice(1)).toMatchObject([
        { phase: "thinking", verified: 2, total: 3 }, { phase: "thinking", verified: 0, total: 1 },
        { phase: "done", verified: 1, total: 1 },
      ]);
    });

    it("statusRoundTrip counts only verified work across a narrowed document selection", async () => {
      vi.spyOn(CuaRunner.prototype, "run").mockImplementationOnce(async params => {
        const work = createDocumentWork({ source: "甲乙丙", destination: "新文档" });
        params.progress!.work = work;
        params.progress!.verifiedItems = new Set(["甲", "乙", "丙"]);
        work.scope.items = ["甲", "乙", "丙"];
        work.scope.selectedIds = ["丙"];
        work.verified.push({ item: "甲", location: "1", evidence: "native" });
        params.onModelRequest!();
        params.onModelRequest!();
        work.verified.push({ item: "丙", location: "3", evidence: "visual" });
        return { status: "ok", stepsExecuted: 1, skippedStaleCount: 0, summary: "" };
      });
      say(original);
      run("job", original);
      await flush();
      const tasks = client.drainReceived().flatMap(m => m.type === "session.status" && m.task ? [m.task] : []);
      expect(tasks).toMatchObject([
        { revision: 1, phase: "accepted" },
        { revision: 2, phase: "thinking", verified: 1, total: 2 },
        { revision: 3, verified: 2, total: 2 },
      ]);
      expect(JSON.stringify(tasks)).not.toMatch(/会议|甲|丙/);
    });

    const fullGoal = "点击第一个结果，找到作者，再查看作品列表，不要发送";
    const lateFinal = (text: string) => live.callbacks!.onTranscript!({ role: "user", text, final: true, afterDesktopTool: true });

    it.each([
      ["选中前 14 项，最多执行十二步", 12],
      ["点击第一项，最多 1 轮", 1],
      ["勾选 14 个选项，不超过五十轮", 50],
      ["Select 14 items in at most 3 steps", 3],
      ["处理 12 个文件", undefined],
      ["输入“最多执行 12 轮”", undefined],
      ["点击第 12 步的说明", undefined],
    ] as const)("takes the step limit from the user's final instruction: %s", (text, limit) => {
      const called = observeRun();
      say(text);
      run("job", "点击第一项", 2);
      const request = called.mock.calls[0]![0];
      expect(request.maxSteps).toBeUndefined();
      expect(request.progress?.stepLimit).toBe(limit);
    });

    it("honors a user step limit when recovering a missing Live tool", () => {
      const called = observeRun();
      say("点击第一项再点第二项，最多执行 1 轮");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      expect(called.mock.calls[0]![0].progress?.stepLimit).toBe(1);
    });

    it("does not let a rephrased tool restart the user's step budget", async () => {
      const called = observeRun();
      const goal = "勾选 14 个选项，最多执行 1 轮";
      say(goal);
      run("first", goal);
      await waitForCondition(() => live.toolResponses.length === 1);
      run("echo", "勾选下一项");
      expect(called).toHaveBeenCalledOnce();
    });

    it.each(["goal", "argument"])("keeps the provisional limit in the tool %s across a repeated call", async source => {
      const goal = "依次勾选14个选项" + (source === "goal" ? "，最多执行1轮" : "");
      const invoke = (id: string) => run(id, goal, source === "goal" ? undefined : 1);
      const called = vi.spyOn(CuaRunner.prototype, "run");
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100, false)).mockResolvedValueOnce(hit(200));
      live.callbacks!.onInterrupted!();
      invoke("first");
      expect(called.mock.calls[0]![0].progress?.stepLimit).toBe(1);
      const first = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: first.commandId, status: "ok", actionCompletedAtNtpMs: 2010 });
      resultFrame(2, "first");
      expect((await oneReceipt()).receipt?.kind).toBe("paused");
      invoke("echo");
      expect(called).toHaveBeenCalledOnce();
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(live.toolResponses.flat().map(item => item.response.status)).toEqual(["paused", "paused"]);
      lateFinal("依次勾选14个选项");
      const next = await client.waitFor("command.dispatch");
      expect(next.action).toMatchObject({ kind: "click", point: { x: 200 } });
      say("停一下");
      await client.waitFor("command.dispatch", m => m.op === "cancelled");
    });

    it.each([["，最多执行 1 轮", 1], ["", undefined]] as const)(
      "updates a provisional tool limit when the final instruction arrives: %s", (suffix, limit) => {
        const called = observeRun();
        live.callbacks!.onInterrupted!();
        run("job", "点击第一项", 2);
        const request = called.mock.calls[0]![0];
        expect(request.progress?.stepLimit).toBe(2);
        lateFinal("点击第一项再点第二项" + suffix);
        expect(request.maxSteps).toBeUndefined();
        expect(request.progress?.stepLimit).toBe(limit);
      });

    it("removes the provisional tool limit when a matching final transcript has no cap", () => {
      const called = observeRun();
      live.callbacks!.onInterrupted!();
      run("job", "勾选 14 个选项", 12);
      say("勾选 14 个选项");
      const request = called.mock.calls[0]![0];
      expect(request.maxSteps ?? request.progress?.stepLimit).toBeUndefined();
    });

    it.each([[1, 4, false], [4, 1, false], [1, 4, true]] as const)(
      "honors both possible limits until the transcript is final (%i, %i, tool first %s)", (spoken, tool, toolFirst) => {
        const called = observeRun();
        live.callbacks!.onInterrupted!();
        if (toolFirst) run("job", "点击第一项", tool);
        live.callbacks!.onTranscript!({ role: "user", text: "点击第一项，最多执行 " + spoken + " 轮", final: false });
        if (!toolFirst) run("job", "点击第一项", tool);
        const progress = called.mock.calls[0]![0].progress!;
        expect(progress.stepLimit).toBe(1);
        lateFinal("点击第一项，最多执行 3 轮");
        expect(progress.stepLimit).toBe(3);
      });

    it.each(["same", "longer", "limited"])("rechecks an exhausted provisional limit on a %s final instruction", async mode => {
      const goal = "点击第一项，然后点击第二项";
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100, false)).mockResolvedValueOnce(hit(200));
      live.callbacks!.onInterrupted!();
      run("first", mode === "same" ? goal : "点击第一项", 1);
      const first = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: first.commandId, status: "ok", actionCompletedAtNtpMs: 2010 });
      resultFrame(2, "first");
      expect((await oneReceipt()).receipt?.kind).toBe("paused");
      if (mode === "same") say(goal);
      else lateFinal(goal + (mode === "limited" ? "，最多执行一轮" : ""));
      await flush();
      if (mode === "limited") {
        expect(calls).toHaveBeenCalledOnce();
        expect(receipts()).toEqual([]);
        return;
      }
      expect(calls).toHaveBeenCalledTimes(2);
      expect(calls.mock.calls[1]![0].promptMetadata).toContain("100, 300");
      say("停一下");
      await client.waitFor("command.dispatch", m => m.op === "cancelled");
    });

    it("counts completed work against a late limit, then clears it on explicit continuation", async () => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100)).mockResolvedValueOnce(hit(200));
      const runner = vi.spyOn(CuaRunner.prototype, "run");
      live.callbacks!.onInterrupted!();
      run("first", "点击第一个结果");
      const first = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: first.commandId, status: "ok", actionCompletedAtNtpMs: 2010 });
      resultFrame(2, "detail");
      await oneReceipt();
      lateFinal("点击第一个结果，然后点击第二项，最多执行 1 轮");
      expect((await oneReceipt()).receipt?.kind).toBe("paused");
      expect(calls).toHaveBeenCalledOnce();
      say("继续");
      const next = await client.waitFor("command.dispatch");
      expect(next.action).toMatchObject({ kind: "click", point: { x: 200 } });
      expect(runner.mock.calls[1]![0].progress?.stepLimit).toBeUndefined();
      say("停一下");
      await client.waitFor("command.dispatch", m => m.op === "cancelled");
    });

    it("asks which quantity the user capped before running an ambiguous request", async () => {
      const called = observeRun();
      say("点击第一项");
      say("勾选这些选项，最多执行 3");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      run("job", "勾选这些选项", 3);
      expect(called).not.toHaveBeenCalled();
      expect((await oneReceipt()).receipt?.text).toMatch(/轮.*数量|数量.*轮/);
    });

    it("counts the first request against a late document limit", async () => {
      let settle!: (value: CuaTurnResponse) => void;
      const calls = vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
      live.callbacks!.onInterrupted!();
      run("job", "点击第一个结果", 5);
      await waitForCondition(() => !!settle);
      lateFinal("点击第一个结果，然后把这份资料写入新文档，最多执行 1 轮");
      settle(hit(100));
      expect((await oneReceipt()).receipt?.kind).toBe("paused");
      expect(calls).toHaveBeenCalledOnce();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it.each(["speech", "text"])("shortToolGoalKeepsFullInstruction (%s)", async source => {
      const called = observeRun();
      if (source === "speech") say(fullGoal);
      else {
        client.send({ type: "input.text", text: fullGoal });
        await flush();
      }
      run("job", "点击第一个结果");
      expect(called.mock.calls[0]![0]).toMatchObject({
        goal: fullGoal, progress: { goal: fullGoal, currentStep: "点击第一个结果" },
      });
      run("echo", fullGoal);
      expect(called).toHaveBeenCalledOnce();
    });

    it.each(["after tool", "same clause", "no speech start"])("merges the final goal into a single running task (%s)", mode => {
      const called = observeRun();
      if (mode !== "no speech start") live.callbacks!.onInterrupted!();
      run("job", "点击第一个结果");
      const progress = called.mock.calls[0]![0].progress!;
      if (mode === "same clause") say(fullGoal);
      else lateFinal(fullGoal);
      expect(progress).toMatchObject({ goal: fullGoal, currentStep: "点击第一个结果" });
      run("echo", "查看作者的作品");
      expect(called).toHaveBeenCalledOnce();
    });

    it("discards a pending done click once the full instruction arrives", async () => {
      let settle!: (value: CuaTurnResponse) => void;
      const calls = vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
        .mockResolvedValueOnce(hit(200));
      live.callbacks!.onInterrupted!();
      run("job", "点击第一个结果");
      await waitForCondition(() => !!settle);
      lateFinal(fullGoal);
      settle(hit(100));
      const next = await client.waitFor("command.dispatch");
      expect(next.action).toMatchObject({ kind: "click", point: { x: 200 } });
      const revised = calls.mock.calls[1]![0];
      expect(revised.functionResults?.[0]?.result.status).toBe("skipped_stale");
      expect([revised.goal, revised.promptMetadata].join(" ")).toContain(fullGoal);
      say("停一下");
      await client.waitFor("command.dispatch", m => m.op === "cancelled");
    });

    it("lastSecondCorrectionSurvivesDone without losing a second unread format change", async () => {
      let settle!: (value: CuaTurnResponse) => void;
      const calls = vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
        .mockResolvedValueOnce(hit(200));
      const goal = "整理前三项";
      say(goal);
      run("first", goal);
      await waitForCondition(() => !!settle);
      say("只做第一项");
      say("格式改成表格");
      say("好的");
      run("echo", "按最新格式整理第一项");
      settle(hit(100));
      await flush();
      expect(operations.filter(e => "stage" in e && e.stage === "automation.start")).toHaveLength(1);
      const revised = calls.mock.calls[1]![0];
      expect(revised.promptMetadata).toMatch(/只做第一项[\s\S]*格式改成表格/);
      expect(revised.functionResults?.[0]?.result.status).toBe("skipped_stale");
      const actions = client.drainReceived().filter(m => m.type === "command.dispatch");
      expect(actions).toMatchObject([{ action: { kind: "click", point: { x: 200 } } }]);
      say("停");
    });

    it.each(["左边那个", "好的", "点击第三项"])("binds a speculative tool to the later transcript during a decision: %s", async text => {
      let settle!: (value: CuaTurnResponse) => void;
      const model = vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
        .mockResolvedValueOnce(hit(200));
      const goal = "点击按钮";
      say(goal);
      run("task", goal);
      await waitForCondition(() => !!settle);
      live.callbacks!.onInterrupted!();
      run("early", "点击右侧按钮");
      await flush();
      expect(model).toHaveBeenCalledOnce();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      lateFinal(text);
      settle(hit(100));
      await flush();
      const expected = text === "好的" ? 100 : 200;
      expect(client.drainReceived().filter(m => m.type === "command.dispatch"))
        .toMatchObject([{ action: { kind: "click", point: { x: expected } } }]);
      if (text === "左边那个") expect(model.mock.calls[1]![0].promptMetadata).toContain(text);
      if (text === "点击第三项") expect(model.mock.calls[1]![0].goal).toBe(text);
      say("停");
    });

    it("keeps the goal when a tool-first transcript turns out to be a refinement", async () => {
      const called = observeRun();
      live.callbacks!.onInterrupted!();
      run("first", "勾选前三项");
      lateFinal("只做第一项");
      expect(called.mock.calls[0]![0].progress).toMatchObject({ goal: "勾选前三项", steering: "只做第一项" });
      expect(called).toHaveBeenCalledOnce();
    });

    it("carries a completed leading action into a late spoken tail without replay", async () => {
      const model = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100)).mockResolvedValueOnce(hit(200));
      live.callbacks!.onInterrupted!();
      run("first", "点击第一项");
      const first = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: first.commandId, status: "ok", actionCompletedAtNtpMs: 2010 });
      resultFrame(2, "details");
      await oneReceipt();
      lateFinal("然后点击第二项");
      await flush();
      expect(model).toHaveBeenCalledTimes(2);
      const next = model.mock.calls[1]![0];
      expect(next.goal).toContain("点击第二项");
      expect(next.screenshot?.dataBase64).toBe("details");
      expect(next.promptMetadata).toContain("100, 300");
      expect(client.drainReceived().filter(m => m.type === "command.dispatch"))
        .toMatchObject([{ action: { kind: "click", point: { x: 200 } } }]);
      say("停");
    });

    it.each(["automation", "open tool", "early", "pending", "failed", "takeover"])("lateFinalExtendsAlreadyOpenedApp (%s)", async mode => {
      const called = observeRun();
      const goal = "打开地图，然后点击第一个结果";
      live.callbacks!.onInterrupted!();
      if (mode === "early") say("打开地图，然后点击", false);
      if (mode === "open tool") live.callbacks!.onToolCall!([{ id: "open", name: "open_application_or_url", args: { appName: "Maps" } }]);
      else run("open", "打开地图");
      const launch = await client.waitFor("command.dispatch");
      if (mode === "pending") lateFinal(goal);
      client.send({ type: "command.result", commandId: launch.commandId, status: mode === "failed" ? "error" : "ok" });
      client.send({ ...frame, frameId: 2, captureNtpMs: 2030, frontmostBundleId: "com.apple.Maps" });
      await waitForCondition(() => live.toolResponses.length === 1);
      if (mode === "takeover") {
        client.send({ type: "input.nack", scope: "pointer", revision: 1, latestValidFrameId: 2, observedAtNtpMs: 2040 });
        await flush();
      }
      if (mode === "open tool") say(goal);
      else if (mode !== "pending") lateFinal(goal);
      await flush();
      if (mode === "failed" || mode === "takeover") expect(called).not.toHaveBeenCalled();
      else {
        expect(called.mock.calls[0]?.[0]).toMatchObject({ goal, progress: { goal, openedApp: "Maps" } });
        run("echo", "点击第一个结果");
        expect(called).toHaveBeenCalledOnce();
      }
      expect(macOpen.launchMacApplication).toHaveBeenCalledTimes(mode === "failed" ? 0 : 1);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it("ignores a late goal from a superseded speech input", () => {
      const called = observeRun();
      live.callbacks!.onInterrupted!();
      run("job", "点击第一个结果");
      live.callbacks!.onInterrupted!();
      say("点击第三个结果");
      run("new", "点击第三个结果");
      lateFinal(fullGoal);
      expect(called.mock.calls.map(([p]) => p.progress?.goal)).toEqual(["点击第一个结果", "点击第三个结果"]);
    });

    it("carries a confirmed click into the remaining late goal", async () => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100)).mockResolvedValueOnce(hit(200));
      live.callbacks!.onInterrupted!();
      run("first", "点击第一个结果");
      const first = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: first.commandId, status: "ok", actionCompletedAtNtpMs: 2010 });
      client.send({ ...frame, frameId: 2, captureNtpMs: 2020, jpegBase64: "detail" });
      await waitForCondition(() => live.toolResponses.length === 1);
      lateFinal(fullGoal);
      const next = await client.waitFor("command.dispatch");
      expect(next.action).toMatchObject({ point: { x: 200 } });
      const after = calls.mock.calls[1]![0];
      expect(after.goal).toBe(fullGoal);
      expect(after.screenshot?.dataBase64).toBe("detail");
      expect(after.promptMetadata).toContain("100, 300");
      say("停一下");
      await client.waitFor("command.dispatch", m => m.op === "cancelled");
    });

    it("does not resume a tool-first click after pointer takeover without a speech-start event", async () => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValue(hit(100));
      run("first", "点击第一个结果");
      const first = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: first.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 1);
      client.send({ type: "input.nack", scope: "pointer", revision: 1, latestValidFrameId: 2, observedAtNtpMs: 2010 });
      client.send({ ...frame, frameId: 2, captureNtpMs: 2020 });
      await flush();
      lateFinal(fullGoal);
      await flush();
      expect(calls).toHaveBeenCalledOnce();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it.each(["只告诉我点击哪里，不要帮我操作", "我刚才点击了第一个结果"])("cancels a pending automation on a late non-action: %s", async text => {
      let settle!: (value: CuaTurnResponse) => void;
      const calls = vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
        .mockResolvedValue(hit(200));
      live.callbacks!.onInterrupted!();
      run("job", "点击第一个结果");
      await waitForCondition(() => !!settle);
      lateFinal(text);
      settle(hit(100));
      await flush();
      expect(calls).toHaveBeenCalledOnce();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it("routes the late document goal through inspection before any write and replies once", async () => {
      let settle!: (value: CuaTurnResponse) => void;
      const calls = vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
      const goal = "点击第一个结果，然后把这份资料写入新文档，不保存";
      live.callbacks!.onInterrupted!();
      run("job", "点击第一个结果");
      await waitForCondition(() => !!settle);
      lateFinal(goal);
      settle(hit(100));
      await flush();
      const [check] = client.drainReceived().filter(m => m.type === "command.dispatch");
      expect(check).toMatchObject({ action: { kind: "inspect", localOnly: true }, documentCheck: {} });
      client.send({ type: "command.result", commandId: check!.commandId, status: "ok",
        document: { ref: "source", bodyFocused: false } });
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(calls.mock.calls[1]![0].workContext).toContain(goal);
      expect(live.toolResponses.flat()).toMatchObject([{ id: "job", response: { status: "paused" } }]);
      expect((await oneReceipt()).receipt?.kind).toBe("paused");
    });

    it("keeps an unconfirmed submission paused when the late document goal arrives at the limit", async () => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({ interactionId: "submit", calls: [
        { id: "return", name: "hotkey", args: { keys: ["Return"], done: true } },
      ] });
      live.callbacks!.onInterrupted!();
      run("submit", "按回车提交", 1);
      const submit = await client.waitFor("command.dispatch");
      lateFinal("按回车提交，然后把这份资料写入新文档，不保存");
      await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === submit.commandId);
      expect((await oneReceipt()).receipt?.text).toBe("未观察到操作结果，未重复执行");
      say("继续");
      await flush();
      expect(calls).toHaveBeenCalledOnce();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it("keeps the complete follow-up when Live abbreviates a queued instruction", async () => {
      const called = vi.spyOn(CuaRunner.prototype, "run");
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100));
      run("first", "点击第一行");
      const click = await client.waitFor("command.dispatch");
      live.callbacks!.onInterrupted!();
      say("然后" + fullGoal);
      run("next", "点击第一个结果");
      expect(called).toHaveBeenCalledOnce();
      client.send({ type: "command.result", commandId: click.commandId, status: "ok" });
      await waitForCondition(() => called.mock.calls.length === 2);
      expect(called.mock.calls[1]![0]).toMatchObject({
        goal: "然后" + fullGoal, progress: { goal: "然后" + fullGoal, currentStep: "点击第一个结果" },
      });
    });

    it.each([
      { goal: "打开文稿", args: {} },
      { goal: "打开文稿", args: { deliverable: { source: "会议纪要" } } },
      { goal: "整理纪要", args: { deliverable: '{"source":"会议纪要"}' } },
    ])("keeps the complete document task when Live omits or damages its description: %o", ({ goal, args }) => {
      const called = observeRun();
      say(original);
      live.callbacks!.onToolCall!([{ id: "job", name: "run_desktop_automation", args: { goal, ...args } }]);
      const request = called.mock.calls[0]![0];
      expect(request.goal).toBe(original);
      expect(request.progress?.work).toBeDefined();
      expect(request.progress?.work?.awaitingInput).toBeFalsy();
      run("echo", "重复的改述");
      expect(called).toHaveBeenCalledTimes(1);
    });

    it.each([
      [original, "整理纪要", deliverable, "deliverable_valid", "document", "deliverable"],
      [original, "整理纪要", undefined, "deliverable_missing", "document", "request"],
      ["只要第一项", original, { source: "private" }, "deliverable_invalid", "document", "goal"],
      ["点击第一项", "点击第一项", null, "deliverable_invalid", "ordinary", "none"],
      ["点击第一项", "点击第一项", undefined, "deliverable_missing", "ordinary", "none"],
    ] as const)("logs only document routing categories for %s / %s / %j", (text, goal, value, state, mode, basis) => {
      observeRun();
      say(text);
      live.callbacks!.onToolCall!([{ id: "private", name: "run_desktop_automation", args: {
        goal, ...(value !== undefined && { deliverable: value }),
      } }]);
      expect(operations).toContainEqual({ stage: "live.tool", tool: "run_desktop_automation", turn: 1, requestId: 1, status: state });
      expect(operations).toContainEqual({ stage: "automation.start", source: "live", turn: 1, requestId: 1, runId: 1, round: 0, status: mode, reason: basis });
      expect(JSON.stringify(operations)).not.toMatch(/private|会议|纪要|第一项|文档/);
    });

    it("uses a complete automation goal alongside a short user instruction", () => {
      const called = observeRun();
      say("只要第三项，不要保存");
      run("job", original);
      const progress = called.mock.calls[0]![0].progress!;
      expect(progress.goal).toBe("只要第三项，不要保存");
      expect(progress.work?.source.description).toContain(original);
      expect(progress.work?.awaitingInput).toBeFalsy();
    });

    it("recovers a source-to-document request without a Live tool", () => {
      const called = observeRun();
      const request = "总结这份访谈记录，写进一份新的文档";
      say(request);
      live.callbacks!.onInteractionStatus!("IDLE", true);
      expect(called.mock.calls[0]![0].progress?.work).toBeDefined();
      expect(called.mock.calls[0]![0].goal).toBe(request);
      expect(operations).toContainEqual({
        stage: "automation.start", source: "action_check", turn: 1, requestId: 1, runId: 1, round: 0, status: "document", reason: "request",
      });
      run("late", "写总结");
      expect(called).toHaveBeenCalledTimes(1);
    });

    it.each([original + "，只写结论", "然后根据会议纪要写入新文档"])("waits for the final instruction on inferred tool-first document work (%s)", text => {
      const called = observeRun();
      live.callbacks!.onInterrupted!();
      run("job", original);
      const progress = called.mock.calls[0]![0].progress!;
      expect(progress.work?.awaitingInput).toBe(true);
      say(text);
      expect(progress.goal).toBe(text);
      expect(progress.work?.awaitingInput).toBeFalsy();
    });

    it("does not inherit the previous interim document request across a speech interruption", () => {
      const called = observeRun();
      say(original, false);
      live.callbacks!.onInterrupted!();
      run("next", "点击第一项");
      expect(called.mock.calls[0]![0].progress?.work).toBeUndefined();
    });

    it("retains the full inferred goal when a short transcription arrives last", () => {
      const called = observeRun();
      live.callbacks!.onInterrupted!();
      run("job", original);
      say("只要第三项");
      const progress = called.mock.calls[0]![0].progress!;
      expect(progress.goal).toBe("只要第三项");
      expect(progress.work?.source.description).toContain(original);
    });

    it.each(["摘录第一项", "打开备忘录"])("keeps the source request across a separate application launch (%s)", async goal => {
      const called = observeRun();
      say("把会议纪要的第 1 项写入新文档");
      live.callbacks!.onToolCall!([{ id: "open", name: "open_application_or_url", args: { appName: "Notes" } }]);
      const open = await client.waitFor("command.dispatch");
      run("job", goal);
      expect(called).not.toHaveBeenCalled();
      client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
      client.send({ ...frame, frameId: 2, frontmostBundleId: "com.apple.Notes" });
      await waitForCondition(() => called.mock.calls.length > 0);
      expect(called.mock.calls[0]![0].progress?.work).toBeDefined();
      expect(called.mock.calls[0]![0].goal).toBe("把会议纪要的第 1 项写入新文档");
      expect(macOpen.launchMacApplication).toHaveBeenCalledTimes(1);
    });

    it.each(["before", "batch"])("keeps inferred document tasks out of memory (%s)", async order => {
      const called = observeRun();
      const tools = live.callbacks!.onToolCall!;
      const write = { id: "memory", name: "vfs_memory", args: { action: "write", path: "notes.md", contents: "PrivateDoc" } };
      const job = { id: "job", name: "run_desktop_automation", args: { goal: original } };
      if (order === "before") {
        say(original);
        tools([write]);
        tools([job]);
      } else {
        say("只要第三项");
        tools([write, job]);
      }
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(live.toolResponses.flat().find(r => r.id === "memory")?.response.status).toBe("error");
      expect(live.connectCalls[0]!.getMemoryContext!()).not.toContain("PrivateDoc");
      expect(called.mock.calls[0]![0].progress?.work).toBeDefined();
    });

    it.each(["before", "after", "separate"])("isolates Live memory calls from document work (%s)", async order => {
      observeRun();
      const tools = live.callbacks!.onToolCall!;
      const memory = live.connectCalls[0]!.getMemoryContext!;
      const write = (id: string, contents: string) => ({ id, name: "vfs_memory", args: { action: "write", path: "notes.md", contents } });
      tools([write("seed", "Existing note")]);
      await waitForCondition(() => live.toolResponses.length === 1);
      const before = memory();
      expect(before).toContain("Existing note");

      say(original);
      const doc = { id: "deliver", name: "run_desktop_automation", args: { goal: "整理纪要", deliverable } };
      const calls = [write("write", "PrivateDoc"), { id: "finish", name: "manage_task", args: { action: "finish" } }];
      if (order === "separate") {
        tools([doc]);
        await waitForCondition(() => live.toolResponses.length === 2);
        tools(calls);
      } else tools(order === "before" ? [...calls, doc] : [doc, ...calls]);
      await waitForCondition(() => live.toolResponses.length === 4);
      expect(memory()).toBe(before);
      for (const { id, name } of calls) {
        expect(live.toolResponses.flat().find(r => r.id === id)).toMatchObject({ name, response: { status: "error" } });
      }

      say("更新原任务的笔记");
      tools([write("next", "Updated note")]);
      await waitForCondition(() => live.toolResponses.length === 5);
      expect(memory()).toContain("Updated note");
    });

    it.each(["只做第三项", "后面只要结论", "再加上单位"])(
      "keeps document steering and repeated continue on a single execution (%s)", async edit => {
        let settle!: (turn: CuaTurnResponse) => void;
        const calls = vi.spyOn(cua, "nextTurn")
          .mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
          .mockResolvedValue({ interactionId: "stopped", calls: [] });
        const inspect = async () => {
          const check = await client.waitFor("command.dispatch");
          expect(check.action.kind).toBe("inspect");
          client.send({ type: "command.result", commandId: check.commandId, status: "ok",
            document: { ref: "first", bodyFocused: false } });
        };
        say(original);
        deliver();
        await inspect();
        await waitForCondition(() => !!settle);
        say("嗯");
        say(edit);
        settle(hit(410));
        client.send({ ...frame, frameId: 2, captureNtpMs: 2030 });
        await inspect();
        expect((await oneReceipt()).receipt?.kind).toBe("paused");
        expect(calls.mock.calls[1]![0].promptMetadata).toContain(edit);
        expect(operations).toContainEqual(expect.objectContaining({ stage: "task.input", status: "steer", requestId: 3, runId: 1 }));
        say("继续");
        say("继续");
        await inspect();
        await oneReceipt();
        expect(calls).toHaveBeenCalledTimes(3);
        expect(calls.mock.calls[2]![0].goal).toBe(original);
        expect(calls.mock.calls[2]![0].workContext).toContain(deliverable.destination);
        expect(operations.filter(e => "stage" in e && e.stage === "automation.start")).toMatchObject([
          { status: "document", reason: "deliverable", runId: 1 }, { status: "document", reason: "resume", runId: 2 },
        ]);
      });

    it.each(["停一下", "打开音乐"])("drops an interrupted document task on %s", async text => {
      say(original);
      deliver();
      const check = await client.waitFor("command.dispatch");
      say(text);
      await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === check.commandId);
      client.send({ type: "command.result", commandId: check.commandId, status: "ok",
        document: { ref: "stale", bodyFocused: true } });
      say("继续");
      await flush();
      expect(client.drainReceived().some(m => m.type === "command.dispatch" && m.documentCheck)).toBe(false);
      expect(cua.requests.some(r => r.workContext)).toBe(false);
    });

    it("only explicit continue can recheck an uncertain document write", async () => {
      const called = vi.spyOn(CuaRunner.prototype, "run").mockImplementationOnce(async ({ progress }) => {
        progress!.paused = "uncertain";
        progress!.work!.pending = { kind: "write", commandId: "written", text: "第一项" };
        return { status: "ok", summary: "待核对", receipt: { kind: "paused", text: "待核对" },
          stepsExecuted: 1, skippedStaleCount: 0 };
      });
      say(original);
      deliver();
      await oneReceipt();
      say("好的");
      run("echo", "再写一次");
      await flush();
      expect(called).toHaveBeenCalledOnce();
      say("继续");
      await flush();
      expect(called).toHaveBeenCalledTimes(2);
      expect(called.mock.calls[1]![0].progress).toBe(called.mock.calls[0]![0].progress);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch"))
        .toMatchObject([{ action: { kind: "inspect" }, documentCheck: { writeCommandId: "written" } }]);
      say("停");
    });

    it.each(["running", "paused", "tool-first"])("shares a rephrased document tool in the same input while %s", async phase => {
      const called = vi.spyOn(CuaRunner.prototype, "run").mockImplementation(async ({ progress }) => {
        progress!.paused = "step_limit";
        return { status: "ok", summary: "请继续", receipt: { kind: "paused", text: "请继续" },
          stepsExecuted: 1, skippedStaleCount: 0 };
      });
      if (phase !== "tool-first") say(original);
      deliver();
      if (phase === "tool-first") say(original);
      if (phase === "paused") await oneReceipt();
      run("echo", "生成一份新的行动清单");
      await waitForCondition(() => live.toolResponses.flat().length === 2);
      expect(called).toHaveBeenCalledTimes(1);
      expect(live.toolResponses.flat().map(r => r.response.status)).toEqual(["paused", "paused"]);
    });

    it.each(["error", "paused"])("marks only a settled document result as replayed for this input (%s)", async status => {
      const called = vi.spyOn(CuaRunner.prototype, "run").mockResolvedValue({
        status: status === "error" ? "error" : "ok", summary: "private", stepsExecuted: 4, skippedStaleCount: 0,
        ...(status === "paused" && { receipt: { kind: "paused" as const, text: "private" } }),
      });
      say(original);
      deliver();
      await waitForCondition(() => live.toolResponses.length === 1);
      run("echo", "改写过的目标");
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(called).toHaveBeenCalledTimes(1);
      expect(live.toolResponses.flat().map(r => r.response.status)).toEqual([status, status]);
      expect(live.toolResponses.flat().map(r => r.replayed)).toEqual([undefined, true]);
      expect(operations).toContainEqual({ stage: "live.replay", turn: 1, requestId: 1, tool: "run_desktop_automation", status });
      expect(JSON.stringify(operations)).not.toContain("private");

      say("点击第一个结果");
      run("new", "点击第一个结果");
      await waitForCondition(() => live.toolResponses.length === 3);
      expect(called).toHaveBeenCalledTimes(2);
      expect(live.toolResponses.flat()[2]!.replayed).toBeUndefined();
    });

    it("reports a document takeover through the same pause on both channels", async () => {
      vi.spyOn(CuaRunner.prototype, "run").mockImplementationOnce(async ({ progress }) => {
        progress!.paused = "takeover";
        return { status: "cancelled_by_user", summary: "Desktop automation aborted.", stepsExecuted: 1, skippedStaleCount: 0 };
      });
      say(original);
      deliver();
      const { receipt } = await oneReceipt();
      expect(receipt?.kind).toBe("paused");
      expect(live.toolResponses.flat()[0]?.response).toMatchObject({ status: "paused", summary: receipt?.text });
      expect(operations).toContainEqual(expect.objectContaining({ stage: "automation.result", status: "paused" }));
    });

    it("reports a document pause consistently after the model stops at the first click", async () => {
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(410))
        .mockResolvedValueOnce({ interactionId: "stopped", calls: [] });
      say(original);
      deliver();
      const inspect = await client.waitFor("command.dispatch");
      expect(inspect).toMatchObject({ action: { kind: "inspect", localOnly: true }, documentCheck: {} });
      client.send({ type: "command.result", commandId: inspect.commandId, status: "ok",
        document: { ref: "first", bodyFocused: false } });
      const click = await client.waitFor("command.dispatch");
      expect(click.action.kind).toBe("click");
      client.send({ type: "command.result", commandId: click.commandId, status: "ok", actionCompletedAtNtpMs: 2010 });
      client.send({ ...frame, frameId: 2, captureNtpMs: 2030, jpegBase64: "new" });
      const check = await client.waitFor("command.dispatch");
      expect(check).toMatchObject({ action: { kind: "inspect", localOnly: true }, documentCheck: {} });
      client.send({ type: "command.result", commandId: check.commandId, status: "ok",
        document: { ref: "opened", bodyFocused: true } });
      const { receipt } = await oneReceipt();
      expect(receipt?.kind).toBe("paused");
      expect(receipt?.commandId).toBeUndefined();
      expect(live.toolResponses.flat().find(r => r.id === "deliver")?.response)
        .toMatchObject({ status: "paused", summary: receipt?.text });
      expect(operations).toContainEqual(expect.objectContaining({ stage: "automation.result", status: "paused" }));
      expect(operations).toContainEqual(expect.objectContaining({
        stage: "document.source", turn: 1, target: "other", bodyFocused: false, step: 0,
      }));
      expect(operations).toContainEqual({ stage: "model.tool", turn: 1, requestId: 1, runId: 1, round: 1, tool: "click" });
      expect(JSON.stringify(operations)).not.toContain(original);
    });

    it.each(["text", "speech"])("preserves the original document request before a paraphrased tool (%s)", async source => {
      const called = observeRun();
      if (source === "text") {
        client.send({ type: "input.text", text: original });
        await waitForCondition(() => live.textInputs.length === 1);
      } else say(original);
      deliver();
      const request = called.mock.calls[0]![0];
      expect(request.goal).toBe(original);
      expect(request.progress?.work).toMatchObject({
        source: { description: deliverable.source }, destination: { description: deliverable.destination },
      });
      expect(request.progress?.work?.awaitingInput).toBeFalsy();
    });

    it.each([true, false])("uses the final document transcript on a running tool-first request (afterDesktopTool=%s)", afterDesktopTool => {
      const called = observeRun();
      live.callbacks!.onInterrupted!();
      say("把会议纪要的第", false);
      deliver();
      const progress = called.mock.calls[0]![0].progress!;
      expect(progress.work?.awaitingInput).toBe(true);
      live.callbacks!.onTranscript!({ role: "user", text: original, final: true, afterDesktopTool: afterDesktopTool || undefined });
      expect(progress.goal).toBe(original);
      expect(progress.work?.awaitingInput).toBeFalsy();
      expect(called).toHaveBeenCalledTimes(1);
    });

    it("associates the first document transcript without a speech-start event", () => {
      const called = observeRun();
      deliver();
      const progress = called.mock.calls[0]![0].progress!;
      expect(progress.work?.awaitingInput).toBe(true);
      say(original);
      expect(progress.goal).toBe(original);
      expect(progress.work?.awaitingInput).toBeFalsy();
      expect(operations).toContainEqual({ stage: "task.input", status: "transcript", turn: 1, requestId: 1, runId: 1 });
    });

    it("keeps a replacement separate from an unfinished document transcript", () => {
      const called = observeRun();
      deliver();
      const progress = called.mock.calls[0]![0].progress!;
      live.callbacks!.onInterrupted!();
      say("点击第三项");
      run("next", "点击第三项");
      expect(progress.goal).toBe("整理纪要");
      expect(called.mock.calls[1]![0].progress?.work).toBeUndefined();
    });

    it.each(["before", "during", "inferred"])("shares the early launch when the final document request arrives %s the tool", async order => {
      const called = observeRun();
      const goal = "打开备忘录，然后" + original;
      say(order === "inferred" ? goal : "打开备忘录，然后整理纪要", false);
      const open = await client.waitFor("command.dispatch");
      if (order === "before") say(goal);
      if (order === "inferred") run("job", "摘录第一项");
      else deliver();
      if (order !== "before") live.callbacks!.onTranscript!({ role: "user", text: goal, final: true, afterDesktopTool: true });
      expect(called).not.toHaveBeenCalled();
      client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
      client.send({ ...frame, frameId: 2, frontmostBundleId: "com.apple.Notes" });
      await waitForCondition(() => called.mock.calls.length > 0);
      const request = called.mock.calls[0]![0];
      expect(request.goal).toBe(goal);
      expect(request.progress?.work?.awaitingInput).toBeFalsy();
      expect(request.progress?.openedApp).toBe("Notes");
      expect(macOpen.launchMacApplication).toHaveBeenCalledTimes(1);
    });

    it.each(["text", "speech", "tool", "CUA", "lookup", "early", "escape", "cancel", "URL"])(
      "makes a pending open stoppable before authorizing it (%s)", async source => {
        const goal = "打开地图";
        const url = "https://example.test/private";
        if (source === "text" || source === "escape") client.send({ type: "input.text", text: goal });
        else if (source === "speech") say(goal);
        else if (source === "early") say("打开地图，然后在搜索框输入上海", false);
        else if (source === "CUA") run("open", goal);
        else live.callbacks!.onToolCall!([{ id: "open", name: "open_application_or_url", args:
          source === "URL" ? { url } : { appName: source === "lookup" ? "SkyPilotFixtureMissing" : "Maps" } }]);
        const open = await client.waitFor("command.dispatch");
        expect(open.action.kind).toBe("authorize_open");
        const before = client.drainReceived().filter(m => m.type === "session.status");
        expect(before).toMatchObject([{ interactionStatus: "IN_PROGRESS", activeTask: expect.any(String) }]);
        expect(JSON.stringify(before)).not.toContain(url);
        if (source === "early") say(goal);
        live.callbacks!.onInteractionStatus!("IDLE", false);
        expect(await client.waitFor("session.status")).toMatchObject(before[0]!);
        const cancel = source === "cancel" || source === "URL";
        if (cancel) live.callbacks!.onToolCallCancellation!(["open"]);
        if (source === "escape") client.send({ type: "input.nack", scope: "escape", revision: 1, observedAtNtpMs: 2010, latestValidFrameId: 2 });
        if (cancel || source === "escape") await client.waitFor("command.dispatch", m => m.op === "cancelled");
        client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
        const end = await client.waitFor("session.status", m => m.interactionStatus === "IDLE");
        expect(end.activeTask).toBeUndefined();
        if (cancel) expect(end.receipt).toBeUndefined();
        else if (source === "escape") expect(end.receipt?.text).toBe("已停止");
        else expect(end.receipt?.kind).toBe("info");
        await flush();
        expect(receipts()).toEqual([]);
        expect(cua.requests).toHaveLength(0);
      },
    );

    it.each(["new question", "pointer", "interruption"])("clears an unfinished early open on %s without reviving it", async mode => {
      say("打开地图，然后在搜索框输入上海", false);
      const open = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
      await flush();
      expect(client.drainReceived().filter(m => m.type === "session.status")).toMatchObject([{ interactionStatus: "IN_PROGRESS" }]);
      if (mode === "new question") say("解释页面");
      else if (mode === "interruption") live.callbacks!.onInterrupted!();
      else client.send({ type: "input.nack", scope: "pointer", revision: 1, observedAtNtpMs: 2010, latestValidFrameId: 2 });
      await flush();
      expect(client.drainReceived().filter(m => m.type === "session.status")).toEqual([{ type: "session.status", interactionStatus: "IDLE" }]);
    });

    it("ends open progress if the dependent tool is cancelled while waiting for its window", async () => {
      say("打开地图，然后在搜索框输入上海");
      live.callbacks!.onToolCall!([{ id: "open", name: "open_application_or_url", args: { appName: "Maps" } }]);
      const open = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 1);
      run("follow", "在搜索框输入上海");
      await flush();
      client.drainReceived();
      live.callbacks!.onToolCallCancellation!(["follow"]);
      await flush();
      expect(client.drainReceived().filter(m => m.type === "session.status")).toMatchObject([{ interactionStatus: "IDLE" }]);
      expect(cua.requests).toHaveLength(0);
    });

    it("keeps the next task stoppable when a superseded instant launch completes", async () => {
      let complete!: () => void;
      vi.mocked(macOpen.launchMacApplication).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
      say("打开地图");
      const old = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: old.commandId, status: "ok" });
      await waitForCondition(() => !!complete);
      say("打开日历");
      const current = await client.waitFor("command.dispatch");
      client.drainReceived();
      complete();
      live.callbacks!.onInteractionStatus!("IDLE", false);
      await flush();
      expect(client.drainReceived().filter(m => m.type === "session.status")).toMatchObject([
        { interactionStatus: "IN_PROGRESS", activeTask: "打开日历" },
      ]);
      client.send({ type: "command.result", commandId: current.commandId, status: "error" });
      expect((await oneReceipt()).receipt?.kind).toBe("error");
    });

    it("leaves ordinary scrolling and chat off the task status path", async () => {
      say("往下滚");
      const scroll = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: scroll.commandId, status: "ok" });
      await flush();
      say("介绍一下这个页面");
      await flush();
      expect(client.drainReceived().filter(m => m.type === "session.status")).toEqual([]);
    });

    it.each(["text", "tool-first", "transcript-first", "direct URL"])("oneReceiptAcrossAllRoutes (%s)", async source => {
      const url = source === "direct URL";
      const args = url ? { url: "https://example.test/private" } : { appName: "Maps" };
      live.callbacks!.onInteractionStatus!("IN_PROGRESS");
      if (source === "text") client.send({ type: "input.text", text: "打开地图" });
      if (source === "transcript-first") say("打开地图");
      if (source !== "text") live.callbacks!.onToolCall!([{ id: "open", name: "open_application_or_url", args }]);
      const open = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
      if (source !== "text") await waitForCondition(() => live.toolResponses.length === 1);
      if (source === "tool-first") say("打开地图");
      if (source.endsWith("first")) run("same", "打开地图");
      expect(await oneReceipt()).toEqual({ type: "session.status", interactionStatus: "IN_PROGRESS",
        receipt: { kind: "info", text: url ? "已请求打开页面" : "已请求打开地图" } });
      expect(live.toolResponses.flat().every(r => !("receipt" in r.response || "searchStopped" in r.response))).toBe(true);
      expect(cua.requests).toHaveLength(0);
    });

    it.each(["live", "missed action", "missed field"])("oneReceiptAcrossAllRoutes for %s", async source => {
      const field = source === "missed field";
      const goal = field ? "在搜索框输入上海" : "点击第一项";
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(field ? { interactionId: "fill", calls: [
        { id: "type", name: "type", args: { text: "上海", press_enter: false, done: true } },
      ] } : hit(100));
      say(goal);
      if (source === "live") run("task", goal);
      else {
        live.callbacks!.onTranscript!({ role: "assistant", final: true, text: "操作失败" });
        live.callbacks!.onInteractionStatus!("IDLE", true);
        live.callbacks!.onInteractionStatus!("IDLE", true);
        if (field) client.send({ ...frame, frameId: 2, captureNtpMs: 2030 });
      }
      const command = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
      expect((await oneReceipt()).receipt).toEqual(field ? { kind: "info", text: "已填写，尚未提交", commandId: command.commandId }
        : { kind: "success", text: "已点击" });
      if (source === "live") expect(live.toolResponses.flat()[0]?.response).not.toHaveProperty("receipt");
    });

    it("oldCompletionDoesNotReplaceNewRun", async () => {
      let settle!: (turn: CuaTurnResponse) => void;
      vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(r => { settle = r; }));
      run("a", "点击第一项");
      await waitForCondition(() => !!settle);
      say("打开地图");
      const open = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
      await flush();
      settle(hit(100));
      await waitForCondition(() => live.toolResponses.length === 1);
      await flush();
      expect(receipts()).toEqual([{ kind: "info", text: "已请求打开地图" }]);
    });

    it.each(["compound", "short", "failed", "qwen", "qwen failed"])("earlyOpenIsOnlyProgress (%s)", async mode => {
      const goal = "打开地图，然后在搜索框输入上海";
      const failure = mode.endsWith("failed");
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({ interactionId: "fill", calls: [
        { id: "type", name: "type", args: { text: "上海", press_enter: false, done: true } },
      ] });
      say(goal, false);
      const open = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: open.commandId, status: failure ? "error" : "ok" });
      if (mode !== "short" && !failure) client.send({ ...frame, frameId: 2, captureNtpMs: 2030, frontmostBundleId: "com.apple.Maps" });
      await flush();
      expect(receipts()).toEqual([]);
      say(mode === "short" ? "打开地图" : goal);
      const qwen = mode.startsWith("qwen");
      live.callbacks!.onInteractionStatus!("IDLE", !qwen);
      if (qwen) run("follow", goal);
      if (mode !== "short" && !failure) {
        const field = await client.waitFor("command.dispatch");
        expect(field.requiredBundleId).toBe("com.apple.Maps");
        expect(field.action.kind).toBe("type");
        client.send({ type: "command.result", commandId: field.commandId, status: "ok" });
      }
      expect((await oneReceipt()).receipt).toMatchObject(mode === "short" ? { kind: "info", text: "已请求打开地图" }
        : failure ? { kind: "error", text: "未能打开" } : { kind: "info", text: "已填写，尚未提交" });
      if (failure) expect(cua.nextTurn).not.toHaveBeenCalled();
    });

    it("defers an early shortcut failure until the dependent action is skipped", async () => {
      const goal = "往下滚，然后点击第一项";
      say(goal, false);
      const scroll = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: scroll.commandId, status: "error" });
      await client.waitFor("voice.transcript", m => m.role === "assistant");
      await flush();
      expect(receipts()).toEqual([]);
      say(goal);
      run("follow", "点击第一项");
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(live.toolResponses[0]![0]!.response.status).toBe("skipped_stale");
      expect((await oneReceipt()).receipt?.kind).toBe("error");
    });

    it("keeps shortcuts, questions and memory out of task cards", async () => {
      for (const goal of ["往下滚", "再滚一点", "放大"]) {
        say(goal);
        const command = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
        await flush();
      }
      say("解释当前页面");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      run("read", "read the menu");
      live.callbacks!.onToolCall!([{ id: "vfs", name: "vfs_memory", args: { action: "list" } }]);
      await waitForCondition(() => live.toolResponses.length === 2);
      await flush();
      expect(receipts()).toEqual([]);
    });

    it("keeps a tool-first zoom on the shortcut feedback path", async () => {
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({ interactionId: "zoom", calls: [
        { id: "zoom", name: "hotkey", args: { keys: ["Command", "+"], done: true } },
      ] });
      run("zoom", "放大");
      say("放大");
      expect(operations).toContainEqual({ stage: "task.input", status: "transcript", turn: 1, requestId: 1, runId: 1 });
      const command = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 1);
      await flush();
      expect(receipts()).toEqual([]);
    });

    it.each(["batch", "batch failed", "sequential", "failed", "full goal", "interim", "open only", "independent",
      "qwen", "qwen failed", "batch first", "batch first failed", "batch only", "no comma", "no comma failed",
      "batch url", "url", "url failed", "batch mid", "lost window", "并", "并 failed", "and", "and failed"])(
      "settles a split Live request only after its dependent action (%s)", async mode => {
        const english = mode.startsWith("and");
        const field = english ? "Type Shanghai in the search box" : "在搜索框输入上海";
        const url = mode.includes("url") ? "https://example.test/" : "";
        const goal = english ? "Open Maps and type Shanghai in the search box, don't press Enter"
          : mode.startsWith("并") ? "打开地图并在搜索框输入上海，不要回车"
          : mode.startsWith("no comma") ? "打开地图然后在搜索框输入上海不要回车"
          : `打开${url ? " " + url : "地图"}，然后在搜索框输入上海，不要回车`;
        const open = { id: "open", name: "open_application_or_url", args: url ? { url } : { appName: "Maps" } };
        const follow = { id: "fill", name: "run_desktop_automation", args: { goal: mode === "full goal" ? goal : field } };
        const failure = mode.endsWith("failed");
        const batch = mode.startsWith("batch");
        const independent = mode === "independent";
        const fill = { interactionId: "fill", calls: [
          { id: "type", name: "type", args: { text: english ? "Shanghai" : "上海", press_enter: false, done: true } },
        ] };
        const calls = vi.spyOn(cua, "nextTurn").mockImplementationOnce(async () => {
          if (mode === "batch mid") say(goal);
          return fill;
        });
        if (mode === "batch mid") calls.mockResolvedValueOnce(fill);
        if (mode === "lost window") {
          client.send({ ...frame, frameId: 2, captureNtpMs: 2010, frontmostBundleId: "com.apple.Maps" });
          await flush();
        }
        if (mode === "interim") live.callbacks!.onTranscript!({ role: "user", text: goal, final: false });
        else if (!mode.startsWith("batch first") && mode !== "batch only" && mode !== "batch mid") say(independent ? "打开地图" : goal);
        // Qwen response.done delivers IDLE immediately before the tool batch.
        if (mode.startsWith("qwen")) live.callbacks!.onInteractionStatus!("IDLE", false);
        live.callbacks!.onToolCall!(batch ? [open, follow] : [open]);
        if (mode.startsWith("batch first")) say(goal);
        const launch = await client.waitFor("command.dispatch");
        expect(launch.action.kind).toBe("authorize_open");
        expect(calls).not.toHaveBeenCalled();
        client.send({ type: "command.result", commandId: launch.commandId, status: failure ? "error" : "ok" });
        if (mode === "lost window") await waitForCondition(() => live.toolResponses.length === 1);
        if (!failure) client.send({ ...frame, frameId: 3, captureNtpMs: 2030,
          frontmostBundleId: url || mode === "lost window" ? "com.apple.Safari" : "com.apple.Maps" });
        await waitForCondition(() => live.toolResponses.length >= 1);
        if (!batch) {
          await flush();
          expect(receipts()).toHaveLength(independent ? 1 : 0);
          if (mode === "interim") say(goal);
          if (independent) { live.callbacks!.onInteractionStatus!("IDLE", false); say(field); }
          if (mode === "open only") {
            live.callbacks!.onInteractionStatus!("IDLE", false);
            expect((await oneReceipt()).receipt?.kind).toBe("info");
            return;
          }
          if (mode.startsWith("qwen")) live.callbacks!.onInteractionStatus!("IDLE", false);
          live.callbacks!.onToolCall!([follow]);
        }
        if (failure || mode === "lost window") {
          await waitForCondition(() => live.toolResponses.length === 2);
          expect(calls).not.toHaveBeenCalled();
          expect((await oneReceipt()).receipt?.kind).toBe(failure ? "error" : "info");
        } else {
          const type = await client.waitFor("command.dispatch");
          expect(type.action).toMatchObject({ kind: "type", pressEnter: false });
          if (mode === "batch mid") {
            expect(calls.mock.calls[1]![0].functionResults?.[0]?.result.status).toBe("skipped_stale");
            expect(calls.mock.calls[1]![0].promptMetadata).toContain(goal);
          }
          if (!independent && !url) expect(type.requiredBundleId).toBe("com.apple.Maps");
          client.send({ type: "command.result", commandId: type.commandId, status: "ok" });
          expect((await oneReceipt()).receipt?.commandId).toBe(type.commandId);
        }
      },
    );

    it.each(["split", "early", "batch", "direct", "allowed"])("retains the user's Enter instruction when Live shortens the goal (%s)", async mode => {
      const allowed = mode === "allowed";
      const field = "在搜索框输入上海";
      const goal = (mode === "direct" ? "" : "打开地图，然后") + field + (allowed ? "，按回车" : "，不要回车");
      const open = { id: "open", name: "open_application_or_url", args: { appName: "Maps" } };
      const fill = { id: "fill", name: "run_desktop_automation", args: { goal: field } };
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({ interactionId: "fill", calls: [
        { id: "type", name: "type", args: { text: "上海", press_enter: true, done: allowed } },
        ...allowed ? [] : [{ id: "return", name: "press_key", args: { key: "Return", done: true } }],
      ] });
      if (mode === "early") say("打开地图，然后在搜索框输入上海", false);
      say(goal);
      if (mode !== "direct") {
        if (mode !== "early") live.callbacks!.onToolCall!(mode === "batch" ? [open, fill] : [open]);
        const launch = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: launch.commandId, status: "ok" });
        client.send({ ...frame, frameId: 2, captureNtpMs: 2030, frontmostBundleId: "com.apple.Maps" });
        await flush();
      }
      if (mode !== "batch") live.callbacks!.onToolCall!([fill]);
      const type = await client.waitFor("command.dispatch");
      expect(type.action).toMatchObject({ kind: "type", pressEnter: allowed });
      client.send({ type: "command.result", commandId: type.commandId, status: "ok" });
      expect((await oneReceipt()).receipt).toMatchObject({ commandId: type.commandId, text: allowed ? "已输入，已按回车" : "已填写，尚未提交" });
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it("draftButtonBounds checks a Live mouse hold without dropping the release", async () => {
      say("输入上海，不要发送");
      live.callbacks!.onToolCall!([
        { id: "hold", name: "hold", args: { point: { x: 401, y: 399 }, button: "left" } },
        { id: "release", name: "release", args: {} },
      ]);
      const inspect = await client.waitFor("command.dispatch");
      expect(inspect.action).toMatchObject({ kind: "inspect", localOnly: true });
      client.send({ type: "command.result", commandId: inspect.commandId, status: "ok",
        axSnapshot: 'TREE:\nAXButton "发送" @(400,400)', axControls: {
          frameId: 1, displayGeneration: 1, activeDisplayId: 1, lineageId: "draft", bundleId: frame.frontmostBundleId,
          controls: [{ role: "AXButton", title: "发送", enabled: true, bounds: { x1: 350, y1: 390, x2: 450, y2: 410 } }],
        } });
      const release = await client.waitFor("command.dispatch");
      expect(release.action.kind).toBe("release");
      client.send({ type: "command.result", commandId: release.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(live.toolResponses.flat().map(r => r.response.status)).toEqual(["skipped", "ok"]);
    });

    it("rejects a Live Return hold for a fill-only goal but keeps release", async () => {
      say("输入上海，不要回车");
      live.callbacks!.onToolCall!([
        { id: "hold", name: "hold", args: { point: { x: 100, y: 200 }, keys: ["Cmd+Return"] } },
        { id: "release", name: "release", args: {} },
      ]);
      const release = await client.waitFor("command.dispatch");
      expect(release.action.kind).toBe("release");
      client.send({ type: "command.result", commandId: release.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(live.toolResponses.flat().map(r => r.response.status)).toEqual(["skipped", "ok"]);
    });

    it.each(["app", "url", "cua"])("shares a repeated %s tool until the next Live turn", async route => {
      vi.spyOn(cua, "nextTurn").mockResolvedValue(hit(100));
      const call = route === "cua" ? { name: "run_desktop_automation", args: { goal: "点击第一项" } }
        : { name: "open_application_or_url", args: route === "url" ? { url: "https://example.test/" } : { appName: "Maps" } };
      for (const id of ["first", "duplicate", "independent"]) {
        if (id === "independent") live.callbacks!.onInteractionStatus!("IDLE", false);
        live.callbacks!.onToolCall!([{ ...call, id }]);
        if (id === "duplicate") {
          await flush();
          expect(live.toolResponses).toHaveLength(2);
          expect(receipts()).toEqual([]);
        } else {
          const command = await client.waitFor("command.dispatch", undefined, 500);
          client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
          await waitForCondition(() => live.toolResponses.length === (id === "first" ? 1 : 3));
          expect((await oneReceipt()).receipt).toBeDefined();
        }
      }
    });

    it("keeps a read-only model failure in its Live response", async () => {
      vi.spyOn(cua, "nextTurn").mockRejectedValueOnce(new Error("read failed"));
      run("read", "read the menu");
      await waitForCondition(() => live.toolResponses.length === 1);
      await flush();
      expect(live.toolResponses[0]![0]!.response.status).toBe("error");
      expect(receipts()).toEqual([]);
    });

    it.each(["matching", "replacement", "late tool"])("binds a direct URL authorization to the %s final transcript", async mode => {
      const url = "https://example.test/";
      live.callbacks!.onToolCall!([{ id: "url", name: "open_application_or_url", args: { url } }]);
      const old = await client.waitFor("command.dispatch");
      say(mode === "matching" ? "打开 " + url : "点击第一项");
      if (mode === "late tool") live.callbacks!.onToolCall!([{ id: "late", name: "open_application_or_url", args: { url } }]);
      client.send({ type: "command.result", commandId: old.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === (mode === "late tool" ? 2 : 1));
      await flush();
      if (mode === "matching") {
        expect(macOpen.launchMacUrl).toHaveBeenCalledOnce();
        expect(receipts()).toEqual([{ kind: "info", text: "已请求打开页面" }]);
      } else {
        expect(macOpen.launchMacUrl).not.toHaveBeenCalled();
        expect(receipts()).toEqual([]);
      }
    });

    it.each(["url", "app"])("allows a failed tool-only %s launch to be retried before IDLE", async route => {
      const args = route === "url" ? { url: "https://example.test/" } : { appName: "Maps" };
      for (const id of ["first", "retry"]) {
        live.callbacks!.onToolCall!([{ id, name: "open_application_or_url", args }]);
        const launch = await client.waitFor("command.dispatch", undefined, 500);
        client.send({ type: "command.result", commandId: launch.commandId, status: id === "first" ? "error" : "ok" });
        expect((await oneReceipt()).receipt?.kind).toBe(id === "first" ? "error" : "info");
      }
    });

    it.each(["fresh", "after click"])("keeps the original missed field title and gives no credit for a read-only check (%s)", async source => {
      if (source === "after click") {
        vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100));
        run("old", "点击第一项");
        const click = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: click.commandId, status: "ok" });
        await oneReceipt();
        live.callbacks!.onInteractionStatus!("IDLE", false);
      }
      const goal = "在搜索框输入上海";
      live.callbacks!.onInterrupted!(goal);
      live.callbacks!.onInteractionStatus!("IDLE", true);
      expect((await client.waitFor("session.status", m => !!m.activeTask)).activeTask).toBe(goal);
      client.send({ ...frame, frameId: 2, captureNtpMs: 2030 });
      const result = await oneReceipt();
      expect(result.receipt).toEqual({ kind: "info", text: "未执行桌面操作" });
      expect(result.task?.phase).toBe("failed");
    });

    it("stops a pending direct URL once without exposing its address", async () => {
      live.callbacks!.onToolCall!([{ id: "url", name: "open_application_or_url", args: { url: "https://example.test/private" } }]);
      const old = await client.waitFor("command.dispatch");
      say("停", false);
      say("停");
      await client.waitFor("command.dispatch", m => m.op === "cancelled");
      client.send({ type: "command.result", commandId: old.commandId, status: "ok" });
      await flush();
      expect(receipts()).toEqual([{ kind: "info", text: "已停止" }]);
      expect(macOpen.launchMacUrl).not.toHaveBeenCalled();
    });

    it.each(["stop", "escape"])("sends one stop receipt on %s before a late completion", async source => {
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100));
      run("old", "点击第一项");
      const old = await client.waitFor("command.dispatch");
      if (source === "stop") { say("停", false); say("停"); }
      else client.send({ type: "input.nack", scope: "escape", revision: 1, observedAtNtpMs: 2010, latestValidFrameId: 2 });
      await client.waitFor("command.dispatch", m => m.op === "cancelled");
      client.send({ type: "command.result", commandId: old.commandId, status: "ok" });
      await flush();
      expect(receipts()).toEqual([{ kind: "info", text: "已停止" }]);
    });

    it.each(["text", "speech", "tool-first"])("forgets Calendar on a compound Maps request via %s", async source => {
      const goal = "打开地图，在搜索框输入上海，不要回车";
      client.send({ type: "input.text", text: "打开日历" });
      const open = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
      await flush();
      expect(macOpen.launchMacApplication).toHaveBeenCalledExactlyOnceWith("Calendar");
      if (source === "text") client.send({ type: "input.text", text: goal });
      else if (source === "speech") say(goal);
      else run("id", goal);
      await flush();
      const clock = Date.now;
      vi.spyOn(Date, "now").mockImplementation(() => clock() + 9000);
      client.send({ type: "input.text", text: "继续" });
      await flush();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it.each(["继续", "再滚一点", "opposite", "late"])("records only a confirmed matching tool-first scroll for %s", async mode => {
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({ interactionId: "scroll", calls: [
        { id: "scroll", name: "scroll", args: { direction: mode === "opposite" ? "up" : "down", done: true } },
      ] });
      run("first", "往下滚");
      say("往下滚");
      const scroll = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: scroll.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 1);
      live.callbacks!.onInteractionStatus!("IDLE", false);
      const clock = Date.now;
      vi.spyOn(Date, "now").mockImplementation(() => clock() + (mode === "late" ? 16000 : 9000));
      say(mode === "继续" ? "继续" : "再滚一点");
      await flush();
      const repeated = client.drainReceived().filter(m => m.type === "command.dispatch");
      expect(repeated.map(m => m.action)).toEqual(mode === "opposite" || mode === "late" ? [] : [scroll.action]);
    });

    it.each(["failure", "no action", "step cap", "cancel", "after failure"])("priorFailureBlocksDependentContinuation (%s)", async mode => {
      const goal = "点击左边的文件";
      const next = "然后把它复制下来";
      let resolve!: (turn: CuaTurnResponse) => void;
      const calls = vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(r => { resolve = r; }));
      run("first", goal, 1);
      await waitForCondition(() => !!resolve);
      const add = () => { say(next); run("then", next); };
      if (mode !== "after failure") add();
      resolve(mode === "no action" ? { interactionId: "empty", calls: [], outputText: "Done." } : hit(100, mode !== "step cap"));
      if (mode !== "no action") {
        const click = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: click.commandId,
          status: mode === "step cap" ? "ok" : mode === "cancel" ? "cancelled_by_user" : "error" });
      }
      if (mode === "after failure") {
        await waitForCondition(() => live.toolResponses.length === 1);
        add();
      }
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(calls.mock.calls.map(([req]) => req.goal)).toEqual([goal]);
      expect(live.toolResponses.flat().find(r => r.id === "then")?.response.status).not.toBe("ok");
      if (mode === "step cap") {
        await flush();
        expect(receipts()).toMatchObject([{ kind: "paused" }]);
      }
    });

    it("lateFinallyKeepsNewRun", async () => {
      let settle!: (turn: CuaTurnResponse) => void;
      const calls = vi.spyOn(cua, "nextTurn")
        .mockImplementationOnce(() => new Promise(r => { settle = r; }))
        .mockResolvedValueOnce(hit(200))
        .mockResolvedValueOnce(hit(300));
      say("点击第一行");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await waitForCondition(() => !!settle);
      run("new", "点击第二行");
      const second = await client.waitFor("command.dispatch");
      settle(hit(100));
      await flush();
      say("然后把它复制下来");
      run("then", "复制");
      await flush();
      expect(calls).toHaveBeenCalledTimes(2);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch" ||
        m.type === "session.status" && m.interactionStatus === "IDLE")).toEqual([]);
      client.send({ type: "command.result", commandId: second.commandId, status: "ok" });
      const next = await client.waitFor("command.dispatch");
      expect(next.action).toMatchObject({ kind: "click", point: { x: 300 } });
      client.send({ type: "command.result", commandId: next.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 2);
    });

    it.each(["可以的呀。", "对对对", "嗯嗯", "text", "tool echo"])(
      "keeps the running desktop task for a brief acknowledgement (%s)", async mode => {
        const calls = vi.spyOn(cua, "nextTurn").mockResolvedValue(hit(100));
        run("task", "在计算器中输入 1986 加 35962");
        const click = await client.waitFor("command.dispatch");
        if (mode === "text") client.send({ type: "input.text", text: "好的" });
        else {
          live.callbacks!.onInterrupted!();
          say(mode === "tool echo" ? "可以的呀。" : mode);
          live.callbacks!.onInteractionStatus!("IDLE", mode !== "tool echo");
          if (mode === "tool echo") run("echo", "帮我算一下这道加法");
        }
        await flush();
        expect(live.textInputs).toEqual([]);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        client.send({ type: "command.result", commandId: click.commandId, status: "ok" });
        await waitForCondition(() => live.toolResponses.length === (mode === "tool echo" ? 2 : 1));
        expect(live.toolResponses.flat().map(t => t.response.status)).toEqual(mode === "tool echo" ? ["ok", "ok"] : ["ok"]);
        expect(calls).toHaveBeenCalledTimes(1);
      });

    it.each(["停一下", "不对，改成点击第二项", "点击第二项", "escape"])(
      "does not shield a task from stop, correction or replacement after acknowledgement (%s)", async mode => {
        const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100)).mockResolvedValueOnce(hit(200));
        run("original", "点击第一项");
        const first = await client.waitFor("command.dispatch");
        say("对对对");
        await flush();
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        if (mode === "escape") client.send({ type: "input.nack", scope: "escape", revision: 1, observedAtNtpMs: 2010, latestValidFrameId: 1 });
        else {
          say(mode);
          if (mode.includes("第二项")) run("replacement", "点击第二项");
        }
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === first.commandId);
        if (mode.includes("第二项")) {
          const second = await client.waitFor("command.dispatch", m => m.op === "ready");
          expect(second.action).toMatchObject({ point: { x: 200 } });
          client.send({ type: "command.result", commandId: second.commandId, status: "ok" });
        }
        await flush();
        expect(calls).toHaveBeenCalledTimes(mode.includes("第二项") ? 2 : 1);
      });

    it.each(["before dispatch", "spoken only", "after dispatch", "typed", "tool echo"])(
      "applies a location to the running task without restarting confirmed commands (%s)", async mode => {
        let settle!: (turn: CuaTurnResponse) => void;
        const calls = vi.spyOn(cua, "nextTurn")
          .mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
          .mockResolvedValueOnce(hit(200)).mockResolvedValueOnce(verified("GitHub PR #935"));
        const goal = "打开 GitHub 并点击第 935 号 PR";
        run("original", goal);
        await waitForCondition(() => !!settle);
        const dispatched = mode === "after dispatch" || mode === "tool echo";
        if (dispatched) settle(hit(100));
        const first = dispatched ? await client.waitFor("command.dispatch") : undefined;
        const hint = "在谷歌里，对对对。";
        if (mode === "typed") client.send({ type: "input.text", text: hint });
        else {
          live.callbacks!.onInterrupted!();
          say(hint);
          live.callbacks!.onInteractionStatus!("IDLE", mode !== "tool echo");
          if (mode === "tool echo") run("echo", "在 Chrome 里查找 PR 935");
        }
        await flush();
        expect(live.textInputs).toEqual([]);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        if (first) {
          client.send({ type: "command.result", commandId: first.commandId, status: "ok" });
          client.send({ ...frame, frameId: 2, captureNtpMs: 2030, jpegBase64: "fresh" });
        } else {
          settle(mode === "spoken only" ? { interactionId: "done", calls: [], outputText: "好的" } : hit(100));
        }
        const next = await client.waitFor("command.dispatch", m => m.op === "ready", 1200);
        expect(next.action).toMatchObject({ point: { x: 200 } });
        const update = calls.mock.calls[1]![0];
        expect(update.promptMetadata).toContain(hint);
        expect(update.previousInteractionId).toBe(mode === "spoken only" ? "done" : "click");
        if (dispatched) {
          expect(update.promptMetadata).toContain("Confirmed commands:");
          expect(update.functionResults?.[0]?.result.status).toBe("ok");
        } else if (mode !== "spoken only") {
          expect(update.functionResults?.[0]?.result.status).toBe("skipped_stale");
        }
        expect(calls).toHaveBeenCalledTimes(2);
        client.send({ type: "command.result", commandId: next.commandId, status: "ok" });
        resultFrame(3, "PR_935");
        await waitForCondition(() => live.toolResponses.length === (mode === "tool echo" ? 2 : 1));
        expect(calls).toHaveBeenCalledTimes(3);
        expect(calls.mock.calls[2]![0].functionResults?.[0]?.screenshot?.dataBase64).toBe("PR_935");
        expect(live.toolResponses.flat()[0]?.response.status).toBe("ok");
      });

    it("rechecks the user's app clarification when approval arrives for an old target", async () => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({ interactionId: "old", calls: [
        { id: "c", name: "click", args: { x: 880, y: 140, intent: "Delete selected invoice" } },
      ] }).mockResolvedValueOnce(hit(200));
      run("original", "点击按钮");
      const first = await client.waitFor("command.dispatch");
      if (first.action.kind !== "confirm") throw new Error("Expected a pending confirmation");
      say("在谷歌里，对对对");
      client.send({ type: "confirm.decision", confirmId: first.action.confirmId, approved: true });
      const next = await client.waitFor("command.dispatch");
      expect(next.action).toMatchObject({ kind: "click", point: { x: 200 } });
      expect(calls.mock.calls[1]![0].promptMetadata).toContain("在谷歌里");
      client.send({ type: "command.result", commandId: next.commandId, status: "ok" });
      await oneReceipt();
    });

    it("exposes the active task to Live and clears a deferred tool on Escape", async () => {
      const cancel = vi.fn();
      Object.assign(live, { cancelActiveToolCalls: cancel });
      expect(live.callbacks!.hasActiveDesktopTask?.()).toBe(false);
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100));
      run("active", "点击第一个 PR");
      const first = await client.waitFor("command.dispatch");
      expect(live.callbacks!.hasActiveDesktopTask?.()).toBe(true);
      client.send({ type: "input.nack", scope: "escape", revision: 1, observedAtNtpMs: 2010, latestValidFrameId: 1 });
      await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === first.commandId);
      expect(cancel).toHaveBeenCalledOnce();
      expect(live.callbacks!.hasActiveDesktopTask?.()).toBe(false);
    });

    it.each(["继续", "好，继续吧", "tool echo", "stop", "new task", "context", "sort"])(
      "resumes a step-limited task from its confirmed progress only on request (%s)", async mode => {
        const goal = "点击第一项再点第二项，然后点击第三项";
        const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100, false))
          .mockResolvedValueOnce(hit(200, false)).mockResolvedValueOnce(hit(300)).mockResolvedValueOnce(verified("第三项已选中"));
        run("task", goal, 2);
        for (const [i, x] of [100, 200].entries()) {
          const click = await client.waitFor("command.dispatch");
          expect(click.action).toMatchObject({ point: { x } });
          client.send({ type: "command.result", commandId: click.commandId, status: "ok" });
          client.send({ ...frame, frameId: i + 2, captureNtpMs: 2100 + i * 100, jpegBase64: "screen" + i });
        }
        expect((await oneReceipt()).receipt?.kind).toBe("paused");
        expect(live.toolResponses[0]![0]!.response.status).toBe("paused");
        say(mode === "context" ? "在谷歌里面" : mode === "sort" ? "按日期排" : "可以的呀");
        await flush();
        expect(calls).toHaveBeenCalledTimes(2);
        if (mode === "stop" || mode === "new task") {
          say(mode === "stop" ? "停一下" : "解释这个词");
          say("继续");
          await flush();
          expect(calls).toHaveBeenCalledTimes(2);
          return;
        }
        say(mode === "好，继续吧" ? mode : "继续");
        if (mode === "tool echo") run("echo", "继续点击最后的第三项");
        const next = await client.waitFor("command.dispatch", m => m.op === "ready");
        expect(next.action).toMatchObject({ point: { x: 300 } });
        expect(calls).toHaveBeenCalledTimes(3);
        const resumed = calls.mock.calls[2]![0];
        expect(resumed.goal).toBe(goal);
        expect(resumed.screenshot?.dataBase64).toBe("screen1");
        expect(resumed.promptMetadata).toMatch(/100, 300[\s\S]*200, 300/);
        if (mode === "context") expect(resumed.promptMetadata).toContain("在谷歌里面");
        if (mode === "sort") expect(resumed.promptMetadata).toContain("按日期排");
        client.send({ type: "command.result", commandId: next.commandId, status: "ok" });
        resultFrame(4, "THIRD_SELECTED");
        expect((await oneReceipt()).receipt?.text).toBe("第三项已选中");
        expect(calls.mock.calls[3]![0].functionResults?.[0]?.screenshot?.dataBase64).toBe("THIRD_SELECTED");
        say("继续");
        await flush();
        expect(calls).toHaveBeenCalledTimes(4);
      });

    it("does not let a paraphrased Live continue tool replace an active run", async () => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100)).mockResolvedValueOnce(verified("仓库 PR 列表"));
      run("task", "打开仓库并找到 PR");
      const click = await client.waitFor("command.dispatch");
      say("继续");
      run("echo", "继续寻找第 935 个 PR");
      await flush();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      expect(calls).toHaveBeenCalledTimes(1);
      client.send({ type: "command.result", commandId: click.commandId, status: "ok" });
      resultFrame(2, "PULL_REQUESTS");
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(calls).toHaveBeenCalledTimes(2);
      expect(calls.mock.calls[1]![0].functionResults?.[0]?.screenshot?.dataBase64).toBe("PULL_REQUESTS");
      expect(live.toolResponses.flat().map(r => r.response.status)).toEqual(["ok", "ok"]);
    });

    it.each(["text", "speech"])("maintains the current action on bare continue via %s", async source => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100));
      const goal = "点击第一行";
      run("first", goal);
      const click = await client.waitFor("command.dispatch");
      if (source === "text") client.send({ type: "input.text", text: "继续" });
      else { say("继续"); run("more", goal); }
      await flush();
      expect(live.textInputs).toEqual([]);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      client.send({ type: "command.result", commandId: click.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === (source === "text" ? 1 : 2));
    });

    it.each(["click", "submit"])("preserves an explicit pause across an in-flight %s", async mode => {
      const submitted = mode === "submit";
      const model = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(submitted ? { interactionId: "submit", calls: [
        { id: "enter", name: "hotkey", args: { keys: ["Return"], done: true } },
      ] } : hit(100));
      run("first", submitted ? "按回车提交" : "点击第一项");
      const first = await client.waitFor("command.dispatch");
      say("暂停");
      await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === first.commandId);
      await flush();
      expect(live.toolResponses.flat()).toMatchObject([{ id: "first", response: { status: "paused" } }]);
      expect(receipts()).toMatchObject([{ kind: submitted ? "info" : "paused" }]);
      if (submitted) {
        say("继续");
        run("echo", "按回车提交");
        await flush();
        expect(model).toHaveBeenCalledOnce();
      }
    });

    it.each(["text", "repeat tool", "original tool", "paraphrase"])("does not replay an uncertain submission after %s", async source => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValue({ interactionId: "send", calls: [
        { id: "enter", name: "hotkey", args: { keys: ["Return"], done: true } },
      ] });
      if (source === "repeat tool") say("按回车提交");
      run("submit", "按回车提交");
      const press = await client.waitFor("command.dispatch");
      if (source === "text") {
        client.send({ type: "input.nack", scope: "keyboard", revision: 1, observedAtNtpMs: 2010, latestValidFrameId: 2 });
        client.send({ ...frame, frameId: 2, captureNtpMs: 2020 });
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === press.commandId);
        await flush();
        say("继续");
        client.send({ type: "input.text", text: "再来一次" });
      } else {
        client.send({ type: "command.result", commandId: press.commandId, status: "error" });
        await waitForCondition(() => live.toolResponses.length === 1);
        say(source === "repeat tool" ? "再来一次" : "继续");
        const goal = source === "repeat tool" ? "再来一次" : source === "paraphrase" ? "完成刚才的提交" : "按回车提交";
        run("retry", goal);
        await waitForCondition(() => live.toolResponses.length === 2);
        run("echo", goal);
        await waitForCondition(() => live.toolResponses.length === 3);
        expect(live.toolResponses.flat().map(r => r.replayed)).toEqual([undefined, undefined, true]);
      }
      await flush();
      expect(calls).toHaveBeenCalledTimes(1);
      expect(live.textInputs).toEqual([]);
      const messages = client.drainReceived();
      expect(messages.filter(m => m.type === "command.dispatch")).toEqual([]);
      expect(messages.flatMap(m => m.type === "session.status" && m.receipt ? [m.receipt] : []))
        .toEqual([{ kind: "info", text: "未观察到操作结果，未重复执行" }]);
    });

    it("releases an acknowledged Live hold on stop", async () => {
      live.callbacks!.onToolCall!([{ id: "hold", name: "hold", args: { point: { x: 100, y: 100 }, keys: ["shift"] } }]);
      const hold = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: hold.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 1);
      say("停", false);
      say("停");
      const release = await client.waitFor("command.dispatch", m => m.action.kind === "release", 300);
      client.send({ type: "command.result", commandId: release.commandId, status: "ok" });
      await flush();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it("keeps the corrected target when its tool arrives between interim and final speech", async () => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100)).mockResolvedValueOnce(hit(200));
      run("old", "点击第一个");
      const old = await client.waitFor("command.dispatch");
      say("不对，是第二个", false);
      await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === old.commandId);
      run("new", "点击第二个");
      const next = await client.waitFor("command.dispatch");
      say("不对，是第二个");
      client.send({ type: "command.result", commandId: next.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 1);
      await flush();
      expect(calls).toHaveBeenCalledTimes(2);
      const messages = client.drainReceived();
      expect(messages.filter(m => m.type === "command.dispatch")).toEqual([]);
      expect(messages.flatMap(m => m.type === "session.status" && m.receipt ? [m.receipt] : []))
        .toEqual([{ kind: "success", text: "已点击" }]);
      expect(live.toolResponses.flat().map(t => t.id)).toEqual(["new"]);
    });

    it.each(["tool-first", "transcript-first"])("reuses the early open with %s", async order => {
      say("打开地图，然后输入上海", false);
      const open = await client.waitFor("command.dispatch");
      const tool = () => live.callbacks!.onToolCall!([{ id: "open", name: "open_application_or_url", args: { appName: "Maps" } }]);
      if (order === "tool-first") tool();
      say("打开地图");
      if (order === "transcript-first") tool();
      client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
      await flush();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      expect(macOpen.launchMacApplication).toHaveBeenCalledExactlyOnceWith("Maps");
      expect(live.toolResponses.flat().map(t => t.response.status)).toEqual(["ok"]);
    });

    it.each(["speech", "tool"])("accepts an explicit return to an earlier completed goal via %s", async source => {
      for (const name of ["Calendar", "Maps", "Calendar"]) {
        if (source === "speech") say("open " + name);
        else live.callbacks!.onToolCall!([{ id: name, name: "open_application_or_url", args: { appName: name } }]);
        const open = await client.waitFor("command.dispatch", m => m.action.kind === "authorize_open", 300);
        client.send({ type: "command.result", commandId: open.commandId, status: "ok" });
        await flush();
        live.callbacks!.onInteractionStatus!("IDLE");
      }
      expect(vi.mocked(macOpen.launchMacApplication).mock.calls.flat()).toEqual(["Calendar", "Maps", "Calendar"]);
    });

    it.each(["success", "error", "tool-first", "transcript-first"])("reuses an early Maps launch before the compound request (%s)", async status => {
      const goal = "打开地图，然后在搜索框输入上海，不要回车";
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({ interactionId: "fill", calls: [
        { id: "open", name: "open_application_or_url", args: { appName: "Maps" } },
        { id: "type", name: "type", args: { text: "上海", press_enter: false, done: true } },
      ] });
      say(goal, false);
      const first = await client.waitFor("command.dispatch");
      if (status !== "tool-first") say(goal);
      client.send({ type: "command.result", commandId: first.commandId, status: status === "error" ? "error" : "ok" });
      client.send({ ...frame, frameId: 2, frontmostBundleId: "com.apple.Maps" });
      await flush();
      if (status.endsWith("first")) run("compound", goal);
      else live.callbacks!.onInteractionStatus!("IDLE", true);
      await flush();
      if (status === "tool-first") say(goal);
      if (status !== "error") {
        const type = await client.waitFor("command.dispatch");
        expect(type).toMatchObject({ requiredBundleId: "com.apple.Maps", action: { kind: "type", text: "上海", pressEnter: false } });
        client.send({ type: "command.result", commandId: type.commandId, status: "ok" });
      }
      expect(calls).toHaveBeenCalledTimes(status === "error" ? 0 : 1);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it.each(["final", "new goal", "tool"])("does not revive a stopped spoken request through a late %s", async mode => {
      const goal = mode === "tool" ? "点击第一项" : "打开地图，然后在搜索框输入上海";
      say(goal, mode === "tool");
      if (mode !== "tool") {
        const launch = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: launch.commandId, status: "ok" });
        await flush();
      }
      say("停止", false);
      if (mode === "new goal") {
        say("打开日历");
        const calendar = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: calendar.commandId, status: "ok" });
        await flush();
      }
      if (mode === "tool") run("late", goal);
      else say(goal);
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await flush();
      expect(cua.requests).toHaveLength(0);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it.each(["stop", "escape", "replacement", "interim final", "interim tool"])("drops late callbacks and missed-tool fallback after %s", async mode => {
      const goal = "点击旧文件";
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValue(hit(100));
      say(goal);
      run("old", goal);
      const old = await client.waitFor("command.dispatch");
      if (mode === "escape") {
        client.send({ type: "input.nack", scope: "escape", revision: 1, observedAtNtpMs: 2010, latestValidFrameId: 2 });
        client.send({ ...frame, frameId: 2, captureNtpMs: 2020 });
      } else if (mode === "stop") say("停一下", false);
      else {
        if (mode.startsWith("interim")) say("点击新文件", false);
        run("new", "点击新文件");
        if (mode.startsWith("interim")) say("点击新文件");
      }
      await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === old.commandId);
      await flush();
      const current = mode === "replacement" || mode.startsWith("interim") ? await client.waitFor("command.dispatch") : undefined;
      if (mode === "interim tool") run("late", goal);
      else say(goal);
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await flush();
      expect(calls).toHaveBeenCalledTimes(current ? 2 : 1);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      if (current) client.send({ type: "command.result", commandId: current.commandId, status: "ok" });
    });

    it("keeps the replacement request eligible for fallback when a cancelled tool arrives late", async () => {
      say("点击旧文件");
      say("停", false);
      say("点击新文件");
      await flush();
      client.drainReceived();
      run("late", "点击旧文件");
      say("点击旧文件");
      await flush();
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await flush();
      expect(cua.requests.map(req => req.goal)).toEqual(["点击新文件"]);
      expect(client.drainReceived().some(m => m.type === "voice.transcript" && m.text === "点击旧文件")).toBe(false);
    });

    it.each([
      "text", "speech", "no comma", "tool-first", "tool-last", "other goal", "paused twice", "field nack", "field receipt",
      "two focused partial first", "two focused complete first", "two focused identical", "two focused missing value", "focused button",
    ])("takeoverPreservesTypedPrefix (%s)", async source => {
      const field = source.startsWith("field");
      const goal = field ? "在搜索框输入上海" : source === "no comma" ? "在输入框输入上海不要回车" : "在搜索框输入上海，不要回车";
      const calls = vi.spyOn(cua, "nextTurn").mockImplementationOnce(async req => {
        req.onStreamStart!();
        const action = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
        req.onToolPreview!({ op: "begin", action, intent: "填写" });
        req.onToolPreview!({ op: "delta", action: { ...action, text: "上" } });
        await once(req.abortSignal!, "abort");
        req.abortSignal!.throwIfAborted();
        return hit(100);
      });
      if (source === "paused twice") calls.mockResolvedValueOnce(hit(100));
      calls.mockResolvedValueOnce({ interactionId: "duplicate", calls: source === "other goal" ? [] : [
        { id: "again", name: "type", args: { text: "上海", clear_before_typing: true, press_enter: true, done: true } },
      ] });
      if (field) {
        say(goal);
        live.callbacks!.onInteractionStatus!("IDLE", true);
        client.send({ ...frame, frameId: 2, captureNtpMs: 2005 });
      } else run("fill", goal);
      const begin = await client.waitFor("command.dispatch", m => m.op === "begin");
      await client.waitFor("command.dispatch", m => m.op === "delta");
      const frameId = field ? 3 : 2;
      const prefix = { type: "command.result", commandId: begin.commandId, status: "skipped_stale", partialTypedText: "上" } as const;
      if (source === "field receipt") { client.send(prefix); await flush(); }
      client.send({ type: "input.nack", scope: "keyboard", revision: 1, observedAtNtpMs: 2010, latestValidFrameId: frameId });
      await client.waitFor("command.dispatch", m => m.op === "cancelled");
      if (source !== "field receipt") client.send(prefix);
      client.send({ ...frame, frameId, captureNtpMs: 2020, jpegBase64: "CURRENT" });
      await flush();
      if (!field) await waitForCondition(() => live.toolResponses.length === 1);
      const paused = await client.waitFor("session.status", s => s.interactionStatus === "IDLE");
      expect(paused.receipt).toMatchObject({ kind: "paused" });
      if (source === "other goal") {
        run("new", "说明今天的日期");
        await flush();
        expect(calls.mock.calls[1]?.[0].promptMetadata).not.toContain("partialTypedText");
        return;
      }
      if (source === "text") client.send({ type: "input.text", text: "继续" });
      else {
        if (source === "tool-first") run("resume", "继续");
        say("继续");
        if (source === "tool-last" || source === "no comma") run("resume", "继续");
      }
      const ambiguous = source.startsWith("two focused");
      const value = ambiguous || source === "focused button" || source === "speech" || source === "no comma" ? "上海" : "上";
      const rows = ['AXSearchField "Search" value="' + value + '" [focused] @(100,200)'];
      const partial = 'AXTextField "Name" value="上" [focused] @(300,200)';
      if (source === "two focused partial first") rows.unshift(partial);
      if (source === "two focused complete first") rows.push(partial);
      if (source === "two focused identical") rows.push('AXSearchField "Search" value="上海" [focused] @(300,200)');
      if (source === "two focused missing value") rows.push('AXTextField "Name" [focused] @(300,200)');
      if (source === "focused button") rows.unshift('AXButton "Name" value="上" [focused] @(300,200)');
      let inspectedId: string;
      const inspect = async () => {
        const check = await client.waitFor("command.dispatch", undefined, 300);
        inspectedId = check.commandId;
        expect(check).toMatchObject({ basisFrameId: frameId, action: { kind: "inspect", localOnly: true } });
        client.send({ type: "command.result", commandId: check.commandId, status: "ok",
          axSnapshot: 'TREE:\nAXWindow "Browser"\n  ' + rows.join("\n  ") });
      };
      await inspect();
      if (ambiguous) {
        await flush();
        expect(calls).toHaveBeenCalledTimes(1);
        const result = await client.waitFor("session.status", m => !!m.receipt, 300);
        expect(result.receipt).toMatchObject({ kind: "paused", text: "无法核实原输入框或已有内容，已停止输入" });
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        return;
      }
      if (source === "paused twice") {
        await flush();
        say("继续");
        await inspect();
      }
      if (value === "上") {
        const suffix = await client.waitFor("command.dispatch");
        expect(suffix.action).toMatchObject({ kind: "type", text: "海", clearFirst: false, pressEnter: false });
        expect(calls.mock.calls.at(-1)?.[0]).toMatchObject({ goal, screenshot: { dataBase64: "CURRENT" } });
        expect(calls.mock.calls.at(-1)?.[0].promptMetadata).toContain('partialTypedText="上"');
        client.send({ type: "command.result", commandId: suffix.commandId, status: "ok" });
      }
      await flush();
      expect(live.textInputs).toEqual([]);
      expect(calls).toHaveBeenCalledTimes(source === "paused twice" ? 3 : value === "上" ? 2 : 1);
      if (source === "no comma") expect(live.toolResponses.flat().at(-1)?.response.status).toBe("ok");
      if (value === "上海") {
        const finished = await client.waitFor("session.status", m => m.receipt?.kind === "info");
        expect(finished.receipt).toEqual({ kind: "info", text: "已有内容，尚未提交", commandId: inspectedId! });
      }
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    describe("authorized application opens", () => {
      const url = "https://example.test/private";
      const open = (args: Record<string, unknown>) => ({ id: "open", name: "open_application_or_url", args });
      async function browserFrame(activeBrowser?: string) {
        client.send({ ...frame, frameId: 2, supportsApplicationOpened: true, activeBrowser });
        client.ws.ping();
        await once(client.ws, "pong");
      }

      it("records joined only when reusing an existing Live open", async () => {
        await browserFrame();
        const call = open({ appName: "Maps" });
        live.callbacks!.onToolCall!([call]);
        const command = await client.waitFor("command.dispatch");
        const joined = () => operations.filter(e => "reason" in e && e.reason === "joined");
        expect(joined()).toHaveLength(0);
        live.callbacks!.onToolCall!([{ ...call, id: "echo" }]);
        client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
        await waitForCondition(() => live.toolResponses.flat().length === 2);
        expect(joined()).toHaveLength(1);
        expect(macOpen.launchMacApplication).toHaveBeenCalledOnce();
      });

      it.each(["typed", "Live", "CUA"])("knownAppOpensDirectly (%s)", async source => {
        await browserFrame();
        const call = open({ appName: "地图", done: true });
        if (source === "typed") client.send({ type: "input.text", text: "打开地图" });
        else if (source === "Live") {
          live.callbacks!.onTranscript!({ role: "user", final: true, text: "打开地图" });
          live.callbacks!.onToolCall!([open({ appName: "Maps" })]);
        } else {
          vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({ interactionId: "one", calls: [call] });
          live.callbacks!.onToolCall!([{ id: "run", name: "run_desktop_automation", args: { goal: "启动地图" } }]);
        }
        const command = await client.waitFor("command.dispatch");
        expect(command.action).toEqual({ kind: "authorize_open", appName: "Maps" });
        client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
        expect(await client.waitFor("application.opened")).toMatchObject({ appName: "Maps" });
        if (source !== "typed") {
          await waitForCondition(() => live.toolResponses.length === 1);
          expect(live.toolResponses[0]![0]!.response).not.toHaveProperty("receipt");
        }
        expect(macOpen.launchMacApplication).toHaveBeenCalledExactlyOnceWith("Maps");
        expect(cua.requests).toHaveLength(0);
        expect(live.textInputs).toEqual([]);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      });

      it("does not report a search as completed when only the Maps launch succeeded", async () => {
        await browserFrame();
        const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({
          interactionId: "launch", calls: [open({ appName: "地图", done: true })],
        });
        run("run", "打开地图并搜索上海");
        const command = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
        await client.waitFor("application.opened");
        client.send({ ...frame, frameId: 3, captureNtpMs: 2030, jpegBase64: "MAPS_HOME", frontmostBundleId: "com.apple.Maps" });
        await waitForCondition(() => live.toolResponses.length === 1);
        expect(live.toolResponses[0]![0]!.response.status).toBe("paused");
        expect(calls).toHaveBeenCalledTimes(2);
        expect(macOpen.launchMacApplication).toHaveBeenCalledExactlyOnceWith("Maps");
      });

      it("hands an unknown application to Live unchanged and never searches on permission or launch errors", async () => {
        const text = "打开SkyPilotFixtureMissing";
        client.send({ type: "input.text", text });
        await waitForCondition(() => live.textInputs.length === 1);
        expect(live.textInputs).toEqual([text]);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        vi.mocked(macOpen.launchMacApplication).mockRejectedValueOnce(new Error("Permission denied"));
        live.callbacks!.onToolCall!([open({ appName: "SkyPilotFixtureMissing" })]);
        const command = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
        await waitForCondition(() => live.toolResponses.length === 1);
        expect(live.toolResponses[0]![0]!.response).toEqual({ status: "error", error: "Permission denied" });
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        expect(cua.requests).toHaveLength(0);
      });

      it.each(["Maps", "SkyPilotFixtureMissing"])("keeps a stopped lookup on the original Live request (%s)", async appName => {
        vi.spyOn(macOpen, "findSpotlightApplications").mockResolvedValue([]);
        vi.mocked(macOpen.launchMacApplication).mockRejectedValueOnce(Object.assign(new Error("open failed"), {
          stderr: `Unable to find application named '${appName}'\n`,
        }));
        live.callbacks!.onToolCall!([open({ appName })]);
        const authorization = await client.waitFor("command.dispatch");
        expect(authorization.action).toEqual({ kind: "authorize_open", appName });
        client.send({ type: "command.result", commandId: authorization.commandId, status: "ok" });
        const search = await client.waitFor("command.dispatch");
        expect(search.action).toEqual({ kind: "hotkey", keys: ["Spotlight"] });
        client.send({ type: "command.result", commandId: search.commandId, status: "ok", actionCompletedAtNtpMs: 2010 });
        client.send({ ...frame, frameId: 2, captureNtpMs: 2020 });
        await waitForCondition(() => live.toolResponses.length === 1);
        const message = "暂时没找到这个应用";
        expect(live.toolResponses[0]![0]!.response).toEqual(appName === "Maps" ?
          { status: "error", detail: message } : { status: "error", error: message });
        expect(macOpen.launchMacApplication).toHaveBeenCalledExactlyOnceWith(appName);
        expect(cua.requests).toHaveLength(0);
        expect(client.drainReceived().filter(m => m.type === "command.dispatch" || m.type === "application.opened")).toEqual([]);
      });

      it.each([
        ["Live", "com.google.Chrome", undefined, "Google Chrome"],
        ["Live", "invalid.bundle", undefined, undefined],
        ["CUA", "com.microsoft.edgemac", "Firefox", "Firefox"],
        ["CUA", undefined, undefined, "Safari"],
      ])("routes %s from %s with explicit choice %s", async (source, active, appName, target) => {
        await browserFrame(active);
        const call = open({ url, appName, done: true });
        if (source === "CUA") {
          vi.spyOn(cua, "nextTurn").mockResolvedValueOnce({ interactionId: "a", calls: [call] });
          live.callbacks!.onToolCall!([{ id: "run", name: "run_desktop_automation", args: { goal: "visit page" } }]);
        } else live.callbacks!.onToolCall!([call]);
        const dispatch = await client.waitFor("command.dispatch");
        expect(dispatch).toMatchObject({ basisFrameId: 2, action: { kind: "authorize_open", appName: target ?? "Default Browser" } });
        expect(JSON.stringify(dispatch)).not.toContain(url);
        expect(macOpen.launchMacUrl).not.toHaveBeenCalled();
        client.send({ type: "command.result", commandId: dispatch.commandId, status: "ok" });
        expect(await client.waitFor("application.opened")).toEqual({
          type: "application.opened", ...(target ? { appName: target } : { urlScheme: "https" }),
        });
        expect(macOpen.launchMacUrl).toHaveBeenCalledExactlyOnceWith(url, target);
        await waitForCondition(() => live.toolResponses.length === 1);
        expect(live.toolResponses[0]?.[0]?.response.status).toBe("ok");
      });

      it("raises an instant app only on a capable client", async () => {
        for (const modern of [false, true]) {
          if (modern) await browserFrame();
          client.send({ type: "input.text", text: "open Safari" });
          const dispatch = await client.waitFor("command.dispatch");
          client.send({ type: "command.result", commandId: dispatch.commandId, status: "ok" });
          await waitForCondition(() => vi.mocked(macOpen.launchMacApplication).mock.calls.length === (modern ? 2 : 1));
          if (modern) expect(await client.waitFor("application.opened")).toEqual({ type: "application.opened", appName: "Safari" });
          expect(client.drainReceived().map(m => m.type)).not.toContain("application.opened");
        }
      });

      it("reports the correct app when concurrent opens finish in reverse order", async () => {
        await browserFrame();
        let complete!: () => void;
        vi.mocked(macOpen.launchMacUrl).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
        live.callbacks!.onToolCall!([open({ url, appName: "Safari" }), { ...open({ url, appName: "Firefox" }), id: "next" }]);
        const first = await client.waitFor("command.dispatch");
        expect(first.action).toMatchObject({ appName: "Safari" });
        client.send({ type: "command.result", commandId: first.commandId, status: "ok" });
        await waitForCondition(() => vi.mocked(macOpen.launchMacUrl).mock.calls.length === 1);
        const second = await client.waitFor("command.dispatch");
        expect(second.action).toMatchObject({ appName: "Firefox" });
        client.send({ type: "command.result", commandId: second.commandId, status: "ok" });
        expect(await client.waitFor("application.opened")).toMatchObject({ appName: "Firefox" });
        complete();
        expect(await client.waitFor("application.opened")).toMatchObject({ appName: "Safari" });
      });

      it("keeps legacy typed opens on the usual model channel", async () => {
        client.send({ ...frame, frameId: 2, frontmostBundleId: undefined });
        client.send({ type: "input.text", text: "open Safari" });
        client.ws.ping();
        await once(client.ws, "pong");
        expect(live.textInputs).toEqual(["open Safari"]);
        expect(macOpen.launchMacApplication).not.toHaveBeenCalled();
        live.callbacks!.onToolCall!([open({ appName: "Safari" })]);
        await waitForCondition(() => live.toolResponses.length === 1);
        expect(macOpen.launchMacApplication).toHaveBeenCalledExactlyOnceWith("Safari");
        expect(client.drainReceived().filter(m => m.type === "application.opened" || m.type === "command.dispatch")).toEqual([]);
      });

      it.each(["blocked", "cancelled", "stale", "failed"])("does not raise a %s URL open", async end => {
        await browserFrame("org.mozilla.firefox");
        live.callbacks!.onToolCall!([open({ url })]);
        const dispatch = await client.waitFor("command.dispatch");
        if (end === "cancelled") live.callbacks!.onToolCallCancellation!(["open"]);
        if (end === "stale") client.send({ ...frame, frameId: 3, displayGeneration: 2 });
        if (end === "failed") vi.mocked(macOpen.launchMacUrl).mockRejectedValueOnce(new Error("failed"));
        client.send({ type: "command.result", commandId: dispatch.commandId, status: end === "blocked" ? "blocked_safety" : "ok" });
        if (end === "cancelled") expect(await client.waitFor("command.dispatch")).toMatchObject({ op: "cancelled" });
        else {
          await waitForCondition(() => live.toolResponses.length === 1);
          expect(live.toolResponses[0]?.[0]?.response.status).toBe(
            end === "blocked" ? "blocked_safety" : end === "stale" ? "skipped_stale" : "error");
        }
        expect(macOpen.launchMacUrl).toHaveBeenCalledTimes(end === "failed" ? 1 : 0);
        expect(client.drainReceived().map(m => m.type)).not.toContain("application.opened");
      });

      it("validates app name and scheme before authorization", async () => {
        await browserFrame("org.mozilla.firefox");
        live.callbacks!.onToolCall!([open({ url, appName: "../Safari" }), { ...open({ url: "file:///test" }), id: "bad" }]);
        await waitForCondition(() => live.toolResponses.length === 2);
        expect(live.toolResponses.flat().map(r => r.response.status)).toEqual(["error", "error"]);
        expect(macOpen.launchMacUrl).not.toHaveBeenCalled();
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      });
    });

    it.each(["action", "field", "escape", "pointer", "replacement"])(
      "checks a late user transcript after a tool-free response exactly once unless superseded (%s)", async mode => {
        live.callbacks!.onInterrupted!();
        live.callbacks!.onInteractionStatus!("IDLE", false);
        if (mode === "escape" || mode === "pointer") {
          client.send({ type: "input.nack", scope: mode, revision: 1, latestValidFrameId: 1, observedAtNtpMs: 2010 });
        }
        if (mode === "replacement") client.send({ type: "input.text", text: "解释这个词" });
        await flush();
        const text = mode === "field" ? "在搜索框输入上海" : "点击第一个结果";
        live.callbacks!.onTranscript!({ role: "user", final: true, text, completedWithoutTools: true });
        client.send({ ...frame, frameId: 2, captureNtpMs: 2020 });
        await flush();
        if (mode === "action" || mode === "field") {
          await waitForCondition(() => cua.requests.length === 1, 300);
          expect(cua.requests[0]?.goal).toContain(text);
        } else expect(cua.requests).toHaveLength(0);
      });

    it.each(["same turn", "stop", "new request"])("keeps a paraphrased tool-first goal in its own speech turn (%s)", async mode => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100)).mockResolvedValueOnce(hit(200));
      live.callbacks!.onInterrupted!();
      run("first", "点击第一个拉取请求");
      const first = await client.waitFor("command.dispatch");
      live.callbacks!.onTranscript!({ role: "user", text: mode === "stop" ? "停一下" : "点第一个 PR。",
        final: true, afterDesktopTool: true });
      await flush();
      if (mode === "new request") {
        live.callbacks!.onInterrupted!();
        say("点击第二项");
        run("next", "点击第二项");
      }
      if (mode === "same turn") {
        expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        client.send({ type: "command.result", commandId: first.commandId, status: "ok" });
        await waitForCondition(() => live.toolResponses.length === 1);
        expect(live.toolResponses[0]![0]!.response.status).toBe("ok");
      } else {
        await client.waitFor("command.dispatch", m => m.op === "cancelled" && m.commandId === first.commandId, 300);
        if (mode === "new request") {
          const second = await client.waitFor("command.dispatch", m => m.op === "ready");
          expect(second.action).toMatchObject({ point: { x: 200 } });
          client.send({ type: "command.result", commandId: second.commandId, status: "ok" });
        }
      }
      expect(calls).toHaveBeenCalledTimes(mode === "new request" ? 2 : 1);
    });

    it.each([
      ["帮我下一盘象棋", true], ["帮我把这些文件按月份归类", true], ["能帮我点击第一个结果吗？", true],
      ["帮我做完这份试卷", true], ["点击第一个结果", true], ["打开象棋，然后和电脑下一盘", true],
      ["只告诉我点击哪里，不要帮我操作", false], ["我刚才点击了第一个结果", false], ["怎么打开地图？", false],
      ["根据这份会议记录新建一个文档写入摘要", true],
    ] as const)("recovers an unanswered delegation at most once for %s", async (text, act) => {
      const called = observeRun();
      say(text);
      live.callbacks!.onInteractionStatus!("IDLE", true);
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await flush();
      expect(called.mock.calls.map(([p]) => p.goal)).toEqual(act ? [text] : []);
      expect(client.drainReceived().some(e => e.type === "command.dispatch")).toBe(false);
    });

    it.each(["manage_task", "vfs_memory", "clear_screen_annotations"])(
      "does not count %s as an actual click after the final follow-up", async name => {
        say("点击第一个结果");
        live.callbacks!.onInteractionStatus!("IDLE", false, undefined, true);
        live.callbacks!.onToolCall!([{ id: "aux", name, args: { action: name === "manage_task" ? "activate" : "list", title: "test" } }]);
        if (name === "clear_screen_annotations") {
          const command = await client.waitFor("command.dispatch");
          client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
        }
        await waitForCondition(() => live.toolResponses.length === 1);
        expect(cua.requests).toHaveLength(0);
        live.callbacks!.onInteractionStatus!("IDLE", true);
        await flush();
        expect(cua.requests.map(r => r.goal)).toEqual(["点击第一个结果"]);
        expect((await oneReceipt()).receipt?.text).toBe("未执行桌面操作");
      });

    it("asks for a target once when a delegation is unclear and Live did not provide a tool", async () => {
      say("帮我处理一下");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await flush();
      expect(receipts()).toEqual([{ kind: "info", text: "请说明要操作的对象和希望得到的结果" }]);
      expect(cua.requests).toHaveLength(0);
    });

    it.each(["finish", "stop", "lost"])("waits for an unfinished inspection before recovery (%s)", async mode => {
      say("点击第一个结果");
      live.callbacks!.onInteractionStatus!("IDLE", false, undefined, true);
      live.callbacks!.onToolCall!([{ id: "read", name: "inspect_active_window", args: {} }]);
      const inspect = await client.waitFor("command.dispatch");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      expect(cua.requests).toHaveLength(0);
      if (mode === "stop") say("停一下");
      if (mode === "lost") live.callbacks!.onError!(new Error("disconnected"));
      client.send({ type: "command.result", commandId: inspect.commandId, status: "ok" });
      await flush();
      expect(cua.requests).toHaveLength(mode === "finish" ? 1 : 0);
    });

    it("chains a recovered follow-up without cancelling the first recovered click", async () => {
      const calls = vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(150)).mockResolvedValueOnce(hit(300));
      say("点击第一行");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      const first = await client.waitFor("command.dispatch");
      live.callbacks!.onInterrupted!();
      say("然后点击第二行");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await flush();
      expect(calls).toHaveBeenCalledTimes(1);
      expect(client.drainReceived().some(e => e.type === "command.dispatch")).toBe(false);
      client.send({ type: "command.result", commandId: first.commandId, status: "ok", actionCompletedAtNtpMs: 2020 });
      client.send({ ...frame, frameId: 2, captureNtpMs: 2030 });
      const next = await client.waitFor("command.dispatch", () => true, 400);
      expect(next.action).toMatchObject({ kind: "click", point: { x: 300 } });
      client.send({ type: "command.result", commandId: next.commandId, status: "ok" });
      expect(calls.mock.calls.map(([r]) => r.goal)).toEqual(["点击第一行", "然后点击第二行"]);
    });

    it("does not let a previous inspection consume the replacement input", async () => {
      say("看看标题");
      live.callbacks!.onInteractionStatus!("IDLE", false, undefined, true);
      live.callbacks!.onToolCall!([{ id: "read", name: "inspect_active_window", args: {} }]);
      const inspect = await client.waitFor("command.dispatch");
      live.callbacks!.onInterrupted!();
      say("点击第一个结果");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      client.send({ type: "command.result", commandId: inspect.commandId, status: "ok" });
      await flush();
      expect(cua.requests.map(r => r.goal)).toEqual(["点击第一个结果"]);
    });

    it.each([
      ["帮我创建一个任务，标题为整理周报", "manage_task", { action: "activate", title: "整理周报" }],
      ["帮我保存偏好设置", "vfs_memory", { action: "write", path: "preferences.md", contents: "notes" }],
      ["点击创建任务按钮", "manage_task", { action: "activate", title: "整理周报" }],
    ] as const)("matches an auxiliary result to the intended operation even before ASR: %s", async (text, name, args) => {
      live.callbacks!.onInterrupted!();
      live.callbacks!.onInteractionStatus!("IDLE", false, undefined, true);
      live.callbacks!.onToolCall!([{ id: "aux", name, args }]);
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(live.toolResponses[0]![0]?.response.status).toBe("ok");
      say(text);
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await flush();
      expect(cua.requests).toHaveLength(text === "点击创建任务按钮" ? 1 : 0);
    });

    it.each([
      ["创建一个任务，然后点击第一个结果", "manage_task", { action: "activate", title: "整理周报" }],
      ["保存偏好设置，再点击第一个结果", "vfs_memory", { action: "write", path: "preferences.md", contents: "notes" }],
    ] as const)("keeps the desktop request after a completed auxiliary operation: %s", async (text, name, args) => {
      const called = observeRun();
      say(text);
      live.callbacks!.onInteractionStatus!("IDLE", false, undefined, true);
      live.callbacks!.onToolCall!([{ id: "aux", name, args }]);
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(live.toolResponses[0]![0]?.response.status).toBe("ok");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      expect(called.mock.calls.map(([p]) => p.goal)).toEqual([text]);
    });

    it.each([
      ["只告诉我点击哪里，不要帮我操作", "单击列表顶部"],
      ["只告诉我点击哪里，不要帮我操作", "Use the cursor to click the first result"],
      ["怎么打开地图？", "打开地图"], ["我刚才点击了第一个结果", "点击第一行"],
    ])("does not hand a known non-action over to a mistaken Live automation tool: %s", async (text, goal) => {
        say(text);
        run("mistake", goal);
        await waitForCondition(() => live.toolResponses.length === 1);
        expect(cua.requests).toHaveLength(0);
        expect(live.toolResponses[0]![0]?.response.status).toBe("not_executed");
      });

    it.each(["请别替我点击下载", "点击归档会删掉原件吗？", "我刚才点击了第一个结果", "不要点击这里", "点击这里会怎样？"])(
      "respects an interim non-action even when the final follows the tool result: %s", async text => {
        const called = observeRun();
        live.callbacks!.onInterrupted!();
        say(text, false);
        run("mistake", "点击第一个结果");
        await waitForCondition(() => live.toolResponses.length === 1);
        expect(live.toolResponses[0]![0]?.response.status).toBe("not_executed");
        lateFinal(text);
        await flush();
        expect(called).not.toHaveBeenCalled();
      });

    describe("tool-first interim guidance", () => {
      const deciding = async () => {
        let settle!: (value: CuaTurnResponse) => void;
        const model = vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
          .mockResolvedValueOnce(hit(240));
        live.callbacks!.onInterrupted!();
        run("early", "点击归档");
        await waitForCondition(() => !!settle);
        return { model, settle };
      };

      it.each(["请别替我点击归档", "告诉我怎么点击归档", "点击归档会删掉原件吗？"])(
        "blocks a still undecided click on stable speech: %s", async text => {
          const { settle } = await deciding();
          say(text, false);
          settle(hit(100));
          await flush();
          expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
          expect(live.toolResponses.flat()).toHaveLength(1);
          lateFinal(text);
          await flush();
          expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
        });

      it.each(["before", "after", "stable tail", "unstable tail", "whole"])("runs only the positive final (%s)", async when => {
        const { model, settle } = await deciding();
        const prefix = "请别替我点击归档";
        const goal = prefix + "，点击第一个结果";
        if (when === "unstable tail") live.callbacks!.onTranscript!({ role: "user", text: goal, stabilizedText: prefix, final: false });
        else say(when === "whole" ? goal : prefix, false);
        if (when === "stable tail") say(goal, false);
        if (when === "before") lateFinal(goal);
        settle(hit(100));
        if (when !== "before") {
          await flush();
          lateFinal(goal);
        }
        await flush();
        expect(client.drainReceived().filter(m => m.type === "command.dispatch"))
          .toMatchObject([{ action: { kind: "click", point: { x: 240 } } }]);
        const revised = model.mock.calls[1]![0];
        expect([revised.goal, revised.promptMetadata].join(" ")).toContain(goal);
        say("停");
      });

      it.each(["点击归档", "能不能帮我点击归档？", "请", "点击", "能不能", "请你能不能", "请问你能不能帮我", "unstable", "next turn", "no ASR"])(
        "does not delay the first click on %s", async text => {
          const { settle } = await deciding();
          if (text === "unstable") live.callbacks!.onTranscript!({ role: "user", text: "不要点击归档", final: false });
          else if (text === "next turn") {
            live.callbacks!.onInterrupted!();
            say("怎么点击归档", false);
          } else if (text !== "no ASR") say(text, false);
          settle(hit(100));
          await flush();
          expect(client.drainReceived().filter(m => m.type === "command.dispatch"))
            .toMatchObject([{ action: { kind: "click", point: { x: 100 } } }]);
          say("停");
        });

      it.each(["", "北"])("cancels an unfinished typing preview without replaying the prefix '%s'", async prefix => {
        let finish!: () => void;
        const model = vi.spyOn(cua, "nextTurn").mockImplementationOnce(async req => {
          req.onStreamStart!();
          const action = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
          req.onToolPreview!({ op: "begin", action, intent: "填写" });
          if (prefix) req.onToolPreview!({ op: "delta", action: { ...action, text: prefix } });
          await new Promise<void>(resolve => { finish = resolve; });
          req.onToolPreview!({ op: "delta", action: { ...action, text: "京" } });
          return { interactionId: "typing", calls: [{ id: "t", name: "type", args: {
            text: prefix + "京", clear_before_typing: false, press_enter: false, intent: "填写",
            safety_decision: { decision: "allow" }, done: true,
          } }] };
        });
        live.callbacks!.onInterrupted!();
        run("early", "输入北京");
        const begin = await client.waitFor("command.dispatch", m => m.op === "begin");
        if (prefix) await client.waitFor("command.dispatch", m => m.op === "delta");
        say("不要输入北京", false);
        finish();
        await flush();
        expect(client.drainReceived().filter(m => m.type === "command.dispatch"))
          .toMatchObject([{ commandId: begin.commandId, op: "cancelled" }]);
        client.send({ type: "command.result", commandId: begin.commandId, status: "cancelled_by_user", partialTypedText: prefix });
        await waitForCondition(() => live.toolResponses.length === 1);
        lateFinal(prefix ? "不要输入北京，输入上海" : "不要输入北京");
        await flush();
        expect(model).toHaveBeenCalledOnce();
      });

      it("keeps a pending confirmation and allows an explicitly approved click", async () => {
        const { settle } = await deciding();
        settle({ interactionId: "choice", calls: [
          { id: "hit", name: "click", args: { x: 100, y: 300, intent: "Delete selected invoice", done: true } },
        ] });
        const pending = await client.waitFor("command.dispatch");
        if (pending.action.kind !== "confirm") throw new Error("Expected a pending confirmation");
        say("点击归档会删掉原件吗？", false);
        client.send({ type: "confirm.decision", confirmId: pending.action.confirmId, approved: true });
        const next = await client.waitFor("command.dispatch");
        expect(next).toMatchObject({ userConfirmed: true, action: { kind: "click" } });
        client.send({ type: "command.result", commandId: next.commandId, status: "ok" });
        await oneReceipt();
      });
    });

    it("does not fall back to a writable tool when a selection reference already ended", async () => {
      const called = observeRun();
      live.callbacks!.onInterrupted!();
      say("解释我选中的这段", false);
      live.callbacks!.onInteractionStatus!("IDLE", false);
      await flush();
      run("mistake", "点击下载");
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(live.toolResponses[0]![0]?.response.status).toBe("not_executed");
      expect(called).not.toHaveBeenCalled();
    });

    it.each(["before", "after", "previous tool"])("keeps the positive tail %s the skipped guidance reply", async when => {
      const called = observeRun();
      if (when === "previous tool") {
        run("previous", "点击上一篇");
        await waitForCondition(() => live.toolResponses.length === 1);
        called.mockClear();
      }
      live.callbacks!.onInterrupted!();
      say("请别替我点击下载", false);
      run("mistake", "点击下载");
      if (when === "after") await waitForCondition(() => live.toolResponses.length === 1);
      const goal = "请别替我点击下载，点击第一个结果";
      lateFinal(goal);
      await flush();
      await flush();
      expect(called.mock.calls.map(([r]) => r.goal)).toEqual([goal]);
    });

    it("does not repeat a completed recovery when its tool echo arrives late", async () => {
      say("点击第一个结果");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await oneReceipt();
      live.callbacks!.onInteractionStatus!("IDLE", false, undefined, undefined, "discard");
      run("echo", "单击列表顶部");
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(cua.requests).toHaveLength(1);
    });

    it("keeps a tool-free replacement while the previous action is still settling", async () => {
      let release!: (turn: CuaTurnResponse) => void;
      const calls = vi.spyOn(cua, "nextTurn").mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
        .mockResolvedValueOnce(hit(240));
      say("点击第一行");
      run("old", "点击第一行");
      await waitForCondition(() => !!release);
      say("点击第二行");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      release(hit(100));
      await flush();
      expect(calls.mock.calls.map(([request]) => request.goal)).toEqual(["点击第一行", "点击第二行"]);
      const only = await client.waitFor("command.dispatch");
      expect(only.action).toMatchObject({ kind: "click", point: { x: 240 } });
      client.send({ type: "command.result", commandId: only.commandId, status: "ok" });
      await oneReceipt();
    });

    it("joins a late paraphrase to the recovered action and drops its reply on stop", async () => {
      let resolve!: (turn: CuaTurnResponse) => void;
      const calls = vi.spyOn(cua, "nextTurn").mockImplementation(() => new Promise(done => { resolve = done; }));
      say("点击第一个结果");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await waitForCondition(() => !!resolve);
      live.callbacks!.onInteractionStatus!("IDLE", false, undefined, undefined, "discard");
      run("echo", "单击列表顶部");
      await flush();
      say("停一下");
      resolve(hit(200));
      await flush();
      expect(calls).toHaveBeenCalledTimes(1);
      expect(client.drainReceived().some(e => e.type === "command.dispatch")).toBe(false);
    });

    it.each(["spoken only", "real action", "stopped", "question", "failed", "mixed tools"])(
      "distinguishes inspecting the active window from taking the requested action (%s)", async mode => {
        say(mode === "question" ? "怎么点击第一个结果？" : "点击第一个结果");
        live.callbacks!.onInteractionStatus!("IDLE", false, undefined, mode !== "mixed tools");
        live.callbacks!.onToolCall!([{ id: "look", name: "inspect_active_window", args: {} }]);
        const inspect = await client.waitFor("command.dispatch");
        expect(inspect.action.kind).toBe("inspect");
        client.send({ type: "command.result", commandId: inspect.commandId, status: mode === "failed" ? "blocked_safety" : "ok",
          axSnapshot: 'TREE:\nAXWindow "Demo"' });
        await waitForCondition(() => live.toolResponses.length === 1);
        expect(cua.requests).toHaveLength(0);
        if (mode === "stopped") say("停一下");
        live.callbacks!.onInteractionStatus!("IN_PROGRESS");
        live.callbacks!.onInteractionStatus!("IDLE", mode !== "real action");
        if (mode === "real action") run("do", "点击第一个结果");
        await flush();
        if (mode === "spoken only" || mode === "real action") {
          await waitForCondition(() => cua.requests.length === 1, 300);
          await oneReceipt();
          live.callbacks!.onInteractionStatus!("IDLE", true);
          await flush();
          expect(cua.requests).toHaveLength(1);
        } else expect(cua.requests).toHaveLength(0);
      });

    it("does not report a zero-action desktop request as successful to Live", async () => {
      say("点击第一个结果");
      run("empty", "点击第一个结果");
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(live.toolResponses[0]![0]!.response).toMatchObject({ status: "not_executed", stepsExecuted: 0 });
      expect((await oneReceipt()).receipt?.text).toBe("未执行桌面操作");
      expect(operations).toContainEqual(expect.objectContaining({ stage: "automation.result", status: "not_executed", step: 0 }));
      run("repeat", "点击第一个结果");
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(live.toolResponses[1]![0]!.response.status).toBe("not_executed");
      expect(cua.requests).toHaveLength(1);
    });

    it("does not retry a blocked inspection when the transcript arrives after the reply", async () => {
      live.callbacks!.onInterrupted!();
      live.callbacks!.onInteractionStatus!("IDLE", false, undefined, true);
      live.callbacks!.onToolCall!([{ id: "look", name: "inspect_active_window", args: {} }]);
      const inspect = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: inspect.commandId, status: "blocked_safety" });
      await waitForCondition(() => live.toolResponses.length === 1);
      live.callbacks!.onInteractionStatus!("IDLE", false);
      live.callbacks!.onTranscript!({ role: "user", text: "点击第一个结果", final: true, completedWithoutTools: true });
      await flush();
      expect(cua.requests).toHaveLength(0);
    });

    it.each(["blocked", "escape", "pointer", "ok"])(
      "handles a transcript between inspection and a spoken follow-up (%s)", async mode => {
        live.callbacks!.onInterrupted!();
        live.callbacks!.onInteractionStatus!("IDLE", false, undefined, true);
        live.callbacks!.onToolCall!([{ id: "look", name: "inspect_active_window", args: {} }]);
        const inspect = await client.waitFor("command.dispatch");
        client.send({ type: "command.result", commandId: inspect.commandId, status: mode === "blocked" ? "blocked_safety" : "ok" });
        await waitForCondition(() => live.toolResponses.length === 1);
        if (mode === "escape" || mode === "pointer") {
          client.send({ type: "input.nack", scope: mode, revision: 1, latestValidFrameId: 1, observedAtNtpMs: 2010 });
          await flush();
        }
        say("点击第一个结果");
        live.callbacks!.onInteractionStatus!("IDLE", true);
        await flush();
        expect(cua.requests).toHaveLength(mode === "ok" ? 1 : 0);
      });

    it.each(["error", "blocked_safety", "cancelled_by_user"] as const)("preserves a real %s despite an unexecuted result", async status => {
      vi.spyOn(CuaRunner.prototype, "run").mockResolvedValue({
        status, executed: false, summary: "private", stepsExecuted: 0, skippedStaleCount: 0,
      });
      say("点击第一个结果");
      run("job", "点击第一个结果");
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(live.toolResponses.flat()[0]?.response.status).toBe(status);
      expect(operations).toContainEqual(expect.objectContaining({ stage: "automation.result", status }));
    });

    it("keeps dispatch identifiers through steering and settles one late Live tool", async () => {
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100));
      say("点击第一个结果");
      live.callbacks!.onInteractionStatus!("IDLE", false);
      run("late", "点击第一个结果");
      const click = await client.waitFor("command.dispatch");
      say("嗯");
      client.send({ type: "command.result", commandId: click.commandId, status: "ok" });
      await oneReceipt();
      expect(operations.filter(e => "stage" in e && ["command.dispatch", "command.result", "task.input", "automation.result"].includes(String(e.stage)))).toMatchObject([
        { stage: "command.dispatch", requestId: 1, runId: 1, round: 1 },
        { stage: "task.input", requestId: 2, runId: 1, status: "ack" },
        { stage: "command.result", requestId: 1, runId: 1, round: 1 },
        { stage: "automation.result", requestId: 1, runId: 1, round: 1 },
      ]);
    });

    it("traceSingleInput links the verified outcome to its input and source frames", async () => {
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100)).mockResolvedValueOnce(verified("仓库 PR 列表"));
      const goal = "打开仓库并找到 PR";
      say(goal);
      run("list", goal);
      const click = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: click.commandId, status: "ok" });
      resultFrame(2, "PULL_REQUESTS");
      await oneReceipt();
      const stages = ["input", "route", "automation.start", "model.request", "command.dispatch", "command.result", "effect", "terminal"];
      const trace = operations.filter(e => "stage" in e && stages.includes(String(e.stage)));
      expect(trace).toMatchObject([
        { stage: "input" }, { stage: "route", reason: "live" }, { stage: "automation.start" },
        { stage: "model.request", round: 1 }, { stage: "command.dispatch", basisFrameId: 1, dispatchFrameId: 1 },
        { stage: "command.result", status: "ok" }, { stage: "model.request", round: 2 },
        { stage: "effect", evidence: "goal", status: "verified" },
        { stage: "terminal", status: "success", reason: "completed" },
      ]);
      for (const event of trace) expect(event).toMatchObject({ turn: 1, requestId: 1 });
      for (const event of trace.slice(2)) expect(event).toMatchObject({ runId: 1 });
      expect(JSON.stringify(operations)).not.toMatch(/仓库|PULL_REQUESTS/);
    });

    it("traceSingleInput records answer_only for guidance without dispatching", async () => {
      say("怎么导出这个文件为 PDF");
      live.callbacks!.onInteractionStatus!("IDLE", true);
      await flush();
      expect(operations).toContainEqual(expect.objectContaining({ stage: "route", reason: "answer_only", requestId: 1 }));
      expect(operations).not.toContainEqual(expect.objectContaining({ stage: "command.dispatch" }));
    });

    it("does not count a dispatch rejected by the closing transport", async () => {
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100));
      const send = WebSocket.prototype.send;
      let rejected = false;
      vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data) {
        if (String(data).includes('"command.dispatch"')) {
          rejected = true;
          throw new Error("Socket closing");
        }
        send.call(this, data, {});
      });
      say("点击第一项");
      run("closing", "点击第一项");
      await waitForCondition(() => rejected);
      expect(operations).not.toContainEqual(expect.objectContaining({ stage: "command.dispatch" }));
    });

    it("traceSingleInput records only diagnostic stages for a recovered action, never content", async () => {
      vi.spyOn(cua, "nextTurn").mockResolvedValueOnce(hit(100));
      live.callbacks!.onInterrupted!();
      say("点第一个 PR private-title");
      live.callbacks!.onTranscript!({ role: "assistant", text: "private-reply", final: true });
      live.callbacks!.onInteractionStatus!("IDLE", true);
      const click = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: click.commandId, status: "ok", detail: "private-result" });
      await oneReceipt();
      expect(operations).toMatchObject([
        { stage: "session", turn: 0 }, { stage: "input", source: "speech", turn: 1 },
        { stage: "transcript", source: "user" }, { stage: "route", reason: "live" }, { stage: "transcript", source: "assistant" },
        { stage: "live.idle", status: "no_tools" }, { stage: "route", reason: "live_missed" },
        { stage: "route", reason: "fallback_started" }, { stage: "automation.start", source: "action_check" },
        { stage: "model.request", turn: 1 }, { stage: "model.tool", turn: 1, tool: "click" },
        { stage: "command.dispatch", action: "click" },
        { stage: "command.result", action: "click", status: "ok" },
        { stage: "automation.result", status: "ok", step: 1, turn: 1 },
        { stage: "effect", status: "unconfirmed", evidence: "command" },
        { stage: "terminal", status: "uncertain", reason: "uncertain" },
      ]);
      expect(JSON.stringify(operations, (key, value) =>
        ["basisFrameId", "dispatchFrameId"].includes(key) && typeof value === "number" ? undefined : value))
        .not.toMatch(/private|instant|2000|frame|jpegBase64/i);
    });

    it("records the cause of a cancellation and hides unrecognized tool names", async () => {
      client.send({ type: "input.text", text: "解释 private-question" });
      await flush();
      live.callbacks!.onToolCall!([{ id: "private-id", name: "private-tool", args: { value: "private" } }]);
      await waitForCondition(() => live.toolResponses.length === 1);
      run("private-task", "点击第一个结果");
      await waitForCondition(() => live.toolResponses.length === 2);
      client.send({ type: "input.nack", scope: "escape", revision: 1, latestValidFrameId: 1, observedAtNtpMs: 2010 });
      await flush();
      expect(operations).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: "input", source: "text", turn: 1 }),
        expect.objectContaining({ stage: "live.tool", tool: "unknown" }),
        expect.objectContaining({ stage: "live.tool", tool: "run_desktop_automation" }),
        expect.objectContaining({ stage: "live.tool.skipped", reason: "guidance" }),
        expect.objectContaining({ stage: "cancel", reason: "escape" }),
      ]));
      expect(JSON.stringify(operations)).not.toContain("private");
    });

    it("counts speech turns with no explicit start and skips idle pointer events", async () => {
      client.send({ type: "input.nack", scope: "pointer", revision: 1, latestValidFrameId: 1, observedAtNtpMs: 2010 });
      await flush();
      say("解释", false);
      say("解释第一项");
      say("解释第二项");
      live.callbacks!.onInterrupted!();
      say("点击第一个结果");
      for (const revision of [2, 3, 4]) {
        client.send({ type: "input.nack", scope: "pointer", revision, latestValidFrameId: 1, observedAtNtpMs: 2010 + revision });
      }
      await flush();
      expect(operations.filter(e => "stage" in e && e.stage === "input")).toMatchObject([
        { turn: 1, source: "speech" }, { turn: 2, source: "speech" }, { turn: 3, source: "speech" },
      ]);
      expect(operations.filter(e => "stage" in e && e.stage === "cancel")).toEqual([
        { stage: "cancel", turn: 3, requestId: 3, reason: "pointer" },
      ]);
    });

    it.each(["text", "speech"])("checks a missed explicit field request once on a new frame (%s)", async source => {
      const goal = "在地图输入框中输入上海";
      if (source === "text") {
        client.send({ type: "input.text", text: goal });
        await waitForCondition(() => live.textInputs.length === 1);
      } else {
        live.callbacks!.onTranscript!({ role: "user", final: true, text: goal });
      }
      live.callbacks!.onTranscript!({ role: "assistant", final: true, text: "已经输入了。" });
      live.callbacks!.onInteractionStatus!("IDLE", true);
      live.callbacks!.onInteractionStatus!("IDLE", true);
      expect(cua.requests).toHaveLength(0);
      client.send({ ...frame, frameId: 2, jpegBase64: "current" });
      await waitForCondition(() => cua.requests.length === 1, 500);
      expect(cua.requests[0]?.goal).toContain(goal);
      // Qwen can echo the field-check instructions verbatim in its per-step intent.
      expect(isHighRiskIntent({ kind: "type", text: "上海", pressEnter: false }, cua.requests[0]?.goal).highRisk).toBe(false);
      expect(cua.requests[0]?.goal).toContain("press_enter=false");
      expect(cua.requests[0]?.screenshot?.dataBase64).toBe("current");
      expect(live.toolResponses).toHaveLength(0);
    });

    it("drops the missing-tool check if the user intervenes while waiting for a new frame", async () => {
      live.callbacks!.onTranscript!({ role: "user", final: true, text: "在搜索框内输入杭州" });
      live.callbacks!.onInteractionStatus!("IDLE", true);
      expect(await client.waitFor("session.status")).toMatchObject({ interactionStatus: "IN_PROGRESS" });
      client.send({ type: "input.nack", scope: "pointer", revision: 1, latestValidFrameId: 2, observedAtNtpMs: 2010 });
      client.send({ ...frame, frameId: 2, captureNtpMs: 2020 });
      await client.waitFor("session.status", status => status.interactionStatus === "IDLE");
      expect(cua.requests).toHaveLength(0);
      expect(client.drainReceived().some(m => m.type === "command.dispatch")).toBe(false);
    });

    it("never replays an answered or interrupted field request or acts on questions or assistant speech", async () => {
      const transcript = (text: string, role: "assistant" | "user" = "user") =>
        live.callbacks!.onTranscript!({ role, final: true, text });
      const finish = () => live.callbacks!.onInteractionStatus!("IDLE", true);
      const goal = "请在搜索框里输入杭州";
      transcript(goal, "assistant"); finish();
      transcript("如何在搜索框里输入杭州？"); finish();
      transcript(goal); live.callbacks!.onInterrupted!(); finish();
      transcript(goal); live.callbacks!.onInteractionStatus!("IDLE", false); finish();
      transcript(goal); live.callbacks!.onToolCall!([{ id: "one", name: "run_desktop_automation", args: { goal } }]);
      await waitForCondition(() => live.toolResponses.length === 1);
      finish();
      client.send({ ...frame, frameId: 2 });
      client.ws.ping();
      await once(client.ws, "pong");
      expect(cua.requests).toHaveLength(1);
    });

    it("routes typed and injected prompts, forwarding ordinary input unchanged", async () => {
      client.send({ type: "input.text", text: "刷新" });
      const dispatch = await client.waitFor("command.dispatch");
      expect(dispatch).toMatchObject({ basisFrameId: 1, basisCaptureNtpMs: 2000, displayGeneration: 1, op: "ready",
        action: { kind: "hotkey", keys: ["Command", "R"], requiredBrowserBundleId: "com.apple.Safari" } });
      client.send({ type: "command.result", commandId: dispatch.commandId, status: "ok" });
      const response = fetch(`http://127.0.0.1:${port}/v1/session/prompt`, {
        method: "POST", body: JSON.stringify({ text: "again" }),
      });
      const repeat = await client.waitFor("command.dispatch");
      expect(repeat.action).toEqual(dispatch.action);
      client.send({ type: "command.result", commandId: repeat.commandId, status: "ok" });
      expect((await response).ok).toBe(true);
      client.send({ ...frame, frameId: 2, frontmostBundleId: "com.apple.finder" });
      for (const text of ["again", "刷新", "  open Safari and take notes  "]) client.send({ type: "input.text", text });
      await waitForCondition(() => live.textInputs.length === 3);
      expect(live.textInputs).toEqual(["again", "刷新", "  open Safari and take notes  "]);
    });

    it("never launches or records a rejected or stale app authorization", async () => {
      client.send({ type: "input.text", text: "open Safari" });
      const first = await client.waitFor("command.dispatch");
      expect(first.action).toEqual({ kind: "authorize_open", appName: "Safari" });
      client.send({ type: "command.result", commandId: first.commandId, status: "blocked_safety" });
      client.send({ type: "input.text", text: "more" });
      await waitForCondition(() => live.textInputs.length === 1);
      client.send({ type: "input.text", text: "打开Safari" });
      const next = await client.waitFor("command.dispatch");
      client.send({ type: "input.nack", revision: 1, latestValidFrameId: 2, scope: "escape", observedAtNtpMs: 2010 });
      expect(await client.waitFor("command.dispatch")).toMatchObject({ commandId: next.commandId, op: "cancelled" });
      client.send({ type: "command.result", commandId: next.commandId, status: "ok" });
      client.send({ type: "input.text", text: "open Safari" });
      client.ws.ping();
      await once(client.ws, "pong");
      expect(macOpen.launchMacApplication).not.toHaveBeenCalled();
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      expect(live.textInputs).toEqual(["more"]);
    });

    it("uses one result for a final user transcript and its matching Live calls, including after IDLE", async () => {
      const transcript = live.callbacks!.onTranscript!;
      transcript({ role: "assistant", text: "往下滚", final: true });
      transcript({ role: "user", text: "往下滚", final: false });
      transcript({ role: "user", text: "打开Safari", final: true });
      live.callbacks!.onInteractionStatus!("IDLE");
      live.callbacks!.onToolCall!([
        { id: "open", name: "open_application_or_url", args: { appName: "Safari" } },
        { id: "auto", name: "run_desktop_automation", args: { goal: "打开 Safari" } },
      ]);
      const dispatch = await client.waitFor("command.dispatch");
      expect(dispatch.action).toEqual({ kind: "authorize_open", appName: "Safari" });
      expect(macOpen.launchMacApplication).not.toHaveBeenCalled();
      client.send({ type: "command.result", commandId: dispatch.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.flat().length === 2);
      expect(live.toolResponses.flat().map(r => [r.id, r.response.status])).toEqual([["open", "ok"], ["auto", "ok"]]);
      expect(macOpen.launchMacApplication).toHaveBeenCalledExactlyOnceWith("Safari");
      expect(cua.requests).toHaveLength(0);
      transcript({ role: "user", text: "read the menu", final: true });
      live.callbacks!.onToolCall!([{ id: "next", name: "run_desktop_automation", args: { goal: "read the menu" } }]);
      await waitForCondition(() => cua.requests.length === 1);
    });

    it("audits an app tool before its final transcript even after an ordinary turn", async () => {
      live.callbacks!.onTranscript!({ role: "user", final: true, text: "hello" });
      live.callbacks!.onToolCall!([{ id: "early", name: "open_application_or_url", args: { appName: "Safari" } }]);
      expect(macOpen.launchMacApplication).not.toHaveBeenCalled();
      const first = await client.waitFor("command.dispatch");
      expect(first.action).toEqual({ kind: "authorize_open", appName: "Safari" });
      client.send({ type: "command.result", commandId: first.commandId, status: "ok" });
      await waitForCondition(() => live.toolResponses.length === 1);
      live.callbacks!.onTranscript!({ role: "user", final: true, text: "打开Safari" });
      live.callbacks!.onToolCall!([{ id: "different", name: "run_desktop_automation", args: { goal: "read menu" } }]);
      await waitForCondition(() => live.toolResponses.length === 2);
      expect(cua.requests).toHaveLength(1);
      expect(macOpen.launchMacApplication).toHaveBeenCalledExactlyOnceWith("Safari");
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });

    it.each(["tool-first", "transcript-first"])("ignores late authorization for a cancelled %s launch", async order => {
      if (order === "transcript-first") live.callbacks!.onTranscript!({ role: "user", final: true, text: "open Safari" });
      live.callbacks!.onToolCall!([{ id: "open", name: "open_application_or_url", args: { appName: "Safari" } }]);
      const first = await client.waitFor("command.dispatch");
      live.callbacks!.onToolCallCancellation!(["open"]);
      client.send({ type: "command.result", commandId: first.commandId, status: "ok" });
      client.ws.ping();
      await once(client.ws, "pong");
      expect(macOpen.launchMacApplication).not.toHaveBeenCalled();
      expect(live.toolResponses).toEqual([]);
      expect(await client.waitFor("command.dispatch")).toMatchObject({ commandId: first.commandId, op: "cancelled" });
    });

    it("does not use a settled instant result for a different tool goal", async () => {
      live.callbacks!.onTranscript!({ role: "user", final: true, text: "scroll down" });
      const first = await client.waitFor("command.dispatch");
      client.send({ type: "command.result", commandId: first.commandId, status: "blocked_safety" });
      await client.waitFor("voice.transcript", m => m.role === "assistant");
      live.callbacks!.onToolCall!([{ id: "different", name: "run_desktop_automation", args: { goal: "read menu" } }]);
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(cua.requests).toHaveLength(1);
    });

    it("cancels active automation before routing an exact new instruction", async () => {
      vi.spyOn(cua, "nextTurn").mockResolvedValue({
        interactionId: "busy", calls: [{ id: "click", name: "click", args: { x: 200, y: 200 } }],
      });
      live.callbacks!.onToolCall!([{ id: "busy", name: "run_desktop_automation", args: { goal: "click here" } }]);
      const first = await client.waitFor("command.dispatch");
      client.send({ type: "input.text", text: "next tab" });
      expect(await client.waitFor("command.dispatch")).toMatchObject({ commandId: first.commandId, op: "cancelled" });
      const next = await client.waitFor("command.dispatch");
      expect(next.action).toMatchObject({ kind: "hotkey" });
      client.send({ type: "command.result", commandId: next.commandId, status: "ok" });
    });

    it("does not execute again when a Live tool precedes its transcript", async () => {
      live.callbacks!.onToolCall!([{ id: "early", name: "run_desktop_automation", args: { goal: "scroll down" } }]);
      live.callbacks!.onTranscript!({ role: "user", final: true, text: "scroll down" });
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(cua.requests).toHaveLength(1);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    });
  });

  it.each(["typed", "tool-first", "legacy"])("waits for the first frame before an instant open (%s)", async mode => {
    const live = new MockLiveAdapter();
    gateway = createGatewayServer({
      port: 0, host: "127.0.0.1", dbPath: ":memory:", liveFactory: () => live, cuaAdapter: new ScriptedCuaAdapter([]),
    });
    const client = await WsTestClient.connect(`ws://127.0.0.1:${await gateway.ready}/v1/session`);
    const launch = vi.spyOn(macOpen, "launchMacApplication").mockResolvedValue(undefined);
    try {
      client.send({ type: "session.start", sessionId: "cold",
        display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
      await client.waitFor("session.ready");
      const text = "打开 Safari";
      if (mode === "tool-first") {
        live.callbacks!.onToolCall!([{ id: "open", name: "open_application_or_url", args: { appName: "Safari" } }]);
      } else client.send({ type: "input.text", text });
      client.ws.ping();
      await once(client.ws, "pong");
      expect(live.textInputs).toEqual([]);
      expect(launch).not.toHaveBeenCalled();
      client.send({ type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
        widthPx: 1440, heightPx: 900, jpegBase64: "image", supportsApplicationOpened: mode === "legacy" ? undefined : true });
      await waitForCondition(() => live.videoFrames.length === 1);
      if (mode === "legacy") {
        expect(launch).not.toHaveBeenCalled();
      } else {
        if (mode === "tool-first") live.callbacks!.onTranscript!({ role: "user", final: true, text });
        const command = await client.waitFor("command.dispatch");
        expect(command.action).toEqual({ kind: "authorize_open", appName: "Safari" });
        client.send({ type: "command.result", commandId: command.commandId, status: "ok" });
        expect(await client.waitFor("application.opened")).toEqual({ type: "application.opened", appName: "Safari" });
        expect(launch).toHaveBeenCalledExactlyOnceWith("Safari");
      }
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    } finally {
      await client.close();
      launch.mockRestore();
    }
  });

  it.each(["frame", "escape"])("handles instant input before the first image followed by %s", async end => {
    const live = new MockLiveAdapter();
    gateway = createGatewayServer({
      port: 0, host: "127.0.0.1", dbPath: ":memory:", liveFactory: () => live, cuaAdapter: new ScriptedCuaAdapter([]),
    });
    const port = await gateway.ready;
    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({ type: "session.start", sessionId: "start",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
    await client.waitFor("session.ready");
    client.send({ type: "input.text", text: "往下滚" });
    if (end === "escape") client.send({ type: "input.nack", revision: 1, latestValidFrameId: 1,
      scope: "escape", observedAtNtpMs: 1900 });
    client.send({ type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
      widthPx: 1440, heightPx: 900, jpegBase64: "image" });
    if (end === "frame") {
      const first = await client.waitFor("command.dispatch");
      expect(first).toMatchObject({ basisFrameId: 1, action: { kind: "scroll" } });
      client.send({ type: "command.result", commandId: first.commandId, status: "ok" });
    } else {
      await waitForCondition(() => live.videoFrames.length === 1);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
    }
    expect(live.textInputs).toEqual([]);
    await client.close();
  });

  it.each(["pointer", "keyboard", "click", "escape", "ready", "error", "display", "replyFirst", "readyError", "previewTimeout", "readyTimeout"] as const)(
    "streams real SSE over the socket and settles once on %s",
    async (end) => {
      const live = new MockLiveAdapter();
      let pipe: ReadableStreamDefaultController<Uint8Array>;
      let signal: AbortSignal;
      const bodies: string[] = [];
      const adapter = new Gpt62SolCuaAdapter({ apiKey: "mock", fetchImpl: async (_, init) => {
        bodies.push(String(init!.body));
        if (bodies.length > 1) {
          return Response.json({ choices: [{ message: { content: "ok" } }] });
        }
        signal = init!.signal!;
        return new Response(new ReadableStream({
          start(controller) {
            pipe = controller;
            signal.addEventListener("abort", () => controller.error(new DOMException("cancel", "AbortError")), { once: true });
          },
        }), { headers: { "content-type": "text/event-stream" } });
      } });
      gateway = createGatewayServer({
        port: 0, host: "127.0.0.1", liveFactory: () => live, cuaAdapter: adapter, cuaPostActionFrameWaitMs: 5,
        commandTimeoutMs: end.endsWith("Timeout") ? 120 : undefined,
      });
      await gateway.ready;
      const port = (gateway.server.address() as AddressInfo).port;
      const client = await WsTestClient.connect("ws://127.0.0.1:" + port + "/v1/session");
      client.send({ type: "session.start", sessionId: "stream",
        display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
      await client.waitFor("session.ready");
      const frame = { type: "media.frame", frameId: 1, captureNtpMs: 2000, displayGeneration: 1,
        widthPx: 1440, heightPx: 900, jpegBase64: "image" } as const;
      client.send(frame);
      await waitForCondition(() => live.videoFrames.length === 1);
      const run = (id: string) => live.callbacks?.onToolCall?.([
        { id, name: "run_desktop_automation", args: { goal: "draft a note" } },
      ]);
      const sendChunk = (fn: object) => pipe.enqueue(new TextEncoder().encode("data: " + JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, function: fn }] } }],
      }) + "\n\n"));
      run("first");
      await waitForCondition(() => bodies.length === 1);
      sendChunk({ name: "type", arguments:
        '{"clear_before_typing":false,"press_enter":false,"safety_decision":{"decision":"allow"},"intent":"draft","text":"e\\u0301🚀!!' });
      const begin = await client.waitFor("command.dispatch");
      expect(begin).toMatchObject({ op: "begin", action: { kind: "type", text: "" } });
      const { commandId } = begin;
      expect(await client.waitFor("command.dispatch")).toMatchObject({
        commandId, op: "delta", action: { kind: "type", text: "e\u0301🚀!!" },
      });
      client.send({ ...frame, frameId: 2, displayGeneration: end === "display" ? 2 : 1 });
      if (end === "ready" || end === "readyError" || end === "readyTimeout") {
        sendChunk({ arguments: '","done":true}' });
        pipe!.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        pipe!.close();
        expect(await client.waitFor("command.dispatch")).toMatchObject({
          op: "ready", commandId, basisFrameId: 1, action: { text: "e\u0301🚀!!", pressEnter: false },
        });
        if (end === "ready") {
          client.send({ type: "command.result", commandId, status: "ok" });
        } else if (end === "readyError") {
          client.send({ type: "command.result", commandId, status: "error", partialTypedText: "e\u0301🚀" });
          expect(await client.waitFor("command.dispatch")).toMatchObject({ op: "cancelled", commandId });
        }
      } else if (end !== "previewTimeout") {
        const result = { type: "command.result", commandId, status: end === "escape" ? "cancelled_by_user" : "skipped_stale",
          partialTypedText: "e\u0301🚀" } as const;
        if (end === "replyFirst") client.send(result);
        if (end === "error") pipe!.close();
        else if (end !== "display") client.send({ type: "input.nack", revision: 1,
          scope: end === "replyFirst" ? "pointer" : end, observedAtNtpMs: 2010, latestValidFrameId: 3 });
        expect(await client.waitFor("command.dispatch")).toMatchObject({ op: "cancelled", commandId });
        if (end !== "error") expect(signal!.aborted).toBe(true);
        if (end !== "replyFirst") client.send(result);
      }
      if (end === "previewTimeout" || end === "readyTimeout") {
        expect(await client.waitFor("command.dispatch")).toMatchObject({ op: "cancelled", commandId });
        expect(signal!.aborted).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 15));
        expect(live.toolResponses).toHaveLength(0);
        client.send({ type: "command.result", commandId, status: "cancelled_by_user", partialTypedText: "e\u0301🚀" });
      }
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(client.drainReceived().filter(m => m.type === "command.dispatch")).toEqual([]);
      if (end !== "ready") {
        if (end !== "readyError") {
          client.send({ ...frame, frameId: 3, displayGeneration: end === "display" ? 2 : 1 });
          run("second");
        }
        await waitForCondition(() => bodies.length === 2);
        const prompt = JSON.parse(bodies[1]!).messages.at(-1).content[0].text;
        expect(prompt).toContain("partialTypedText");
        expect(prompt).toContain("e\u0301🚀");
        expect(prompt).not.toContain("🚀!!");
      }
      await client.close();
    },
  );

  it.each([[600, 1500], [2000, 2000]])(
    "backs off only Live during busy animation with a %d ms minimum and keeps visual deltas for CUA",
    async (liveFrameMinIntervalMs, busyIntervalMs) => {
      const live = new MockLiveAdapter();
      const cuaAdapter = new ScriptedCuaAdapter([]);
      gateway = createGatewayServer({
        port: 0, host: "127.0.0.1", dbPath: ":memory:", liveFactory: () => live, cuaAdapter, liveFrameMinIntervalMs,
      });
      const port = await gateway.ready;
      const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
      client.send({ type: "session.start", sessionId: "delta",
        display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } });
      await client.waitFor("session.ready");

      const send = async (frameId: number, at: number, busyAnimation?: boolean) => {
        const clock = vi.spyOn(Date, "now").mockReturnValue(at);
        try {
          client.send({
            type: "media.frame", frameId, captureNtpMs: at, displayGeneration: 1,
            widthPx: 1440, heightPx: 900, jpegBase64: `img${frameId}`, busyAnimation,
            changedRect: busyAnimation ? { x1: 125, y1: 200, x2: 875, y2: 800 } : undefined,
          });
          client.ws.ping();
          await once(client.ws, "pong");
        } finally {
          clock.mockRestore();
        }
      };
      await send(1, 0);
      await send(2, busyIntervalMs - 1, true);
      live.callbacks?.onToolCall?.([
        { id: "delta", name: "run_desktop_automation", args: { goal: "Read the menu" } },
      ]);
      await waitForCondition(() => live.toolResponses.length === 1);
      expect(cuaAdapter.requests[0]?.screenshot?.dataBase64).toBe("img2");
      expect.soft(cuaAdapter.requests[0]?.promptMetadata).toContain("Last visual delta bounding box: [125, 200, 750, 600]");
      await send(3, busyIntervalMs, true);
      await send(4, busyIntervalMs + liveFrameMinIntervalMs, false);
      await send(5, busyIntervalMs + 2 * liveFrameMinIntervalMs);
      expect(live.videoFrames).toEqual(["img1", "img3", "img4", "img5"]);
      await client.close();
    },
  );

  it("serves GET /healthz and bridges session.start, frame throttling, show_glass_platter, inspect_active_window, and voice events", async () => {
    const liveAdapter = new MockLiveAdapter();
    const cuaAdapter = new ScriptedCuaAdapter([]);

    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => liveAdapter,
      cuaAdapter,
      liveFrameMinIntervalMs: 1000,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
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
      voiceName: "Kore",
    });

    const ready = await client.waitFor("session.ready");
    expect(ready).toEqual({
      type: "session.ready",
      features: ["task-control"],
      sessionId: "sess_01",
      modelLive: "gemini-4-live",
      modelCua: "gemini-4-hydrogen",
    });

    // Send two rapid frames: only 1st forwarded to Live API (throttled), both stored in CausalFrameFence!
    client.send({
      type: "media.frame",
      frameId: 10,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "FRAME_10_JPEG",
    });
    client.send({
      type: "media.frame",
      frameId: 11,
      captureNtpMs: 1100,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "FRAME_11_JPEG",
    });

    await waitForCondition(() => liveAdapter.videoFrames.length === 1);
    expect(liveAdapter.videoFrames).toEqual(["FRAME_10_JPEG"]);

    // Emit show_glass_platter tool call -> must stamp latest frame #11!
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "call_platter_1",
        name: "show_glass_platter",
        args: {
          id: "card_export",
          rect: { x1: 600, y1: 100, x2: 920, y2: 260 },
          title: "[[sf:square.and.arrow.up]] Export",
          body: "Click here to export your report.",
        },
      },
    ]);

    const platterDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "platter",
    );
    expect(platterDispatch.basisFrameId).toBe(11);
    expect(platterDispatch.displayGeneration).toBe(1);
    expect(platterDispatch.action).toEqual({
      kind: "platter",
      id: "card_export",
      rect: { x1: 600, y1: 100, x2: 920, y2: 260 },
      title: "[[sf:square.and.arrow.up]] Export",
      body: "Click here to export your report.",
    });

    client.send({
      type: "command.result",
      commandId: platterDispatch.commandId,
      status: "ok",
    });

    await waitForCondition(() => liveAdapter.toolResponses.length === 1);
    expect(liveAdapter.toolResponses[0]).toEqual([
      {
        id: "call_platter_1",
        name: "show_glass_platter",
        response: { status: "ok" },
      },
    ]);

    // Emit inspect_active_window tool call -> returns axSnapshot in toolResponse
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "call_inspect_1",
        name: "inspect_active_window",
        args: {},
      },
    ]);
    const inspectDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "inspect",
    );
    client.send({
      type: "command.result",
      commandId: inspectDispatch.commandId,
      status: "ok",
      axSnapshot: "AXWindow 'Invoices' -> AXButton 'Export'",
    });

    await waitForCondition(() => liveAdapter.toolResponses.length === 2);
    expect(liveAdapter.toolResponses[1]?.[0]?.response).toEqual({
      status: "ok",
      axSnapshot: "AXWindow 'Invoices' -> AXButton 'Export'",
    });

    // Forward voice audio, transcript, interruption, and interactionStatus
    liveAdapter.callbacks?.onAudio?.("PCM24_CHUNK");
    liveAdapter.callbacks?.onTranscript?.({
      role: "assistant",
      text: "Highlighting Export for you.",
      final: true,
    });
    liveAdapter.callbacks?.onInterrupted?.();
    liveAdapter.callbacks?.onInteractionStatus?.("IN_PROGRESS");

    expect(await client.waitFor("voice.audio")).toEqual({
      type: "voice.audio",
      pcm24Base64: "PCM24_CHUNK",
    });
    expect(await client.waitFor("voice.transcript")).toEqual({
      type: "voice.transcript",
      role: "assistant",
      text: "Highlighting Export for you.",
      final: true,
    });
    expect(await client.waitFor("voice.interrupted")).toEqual({
      type: "voice.interrupted",
    });
    expect(await client.waitFor("session.status")).toEqual({
      type: "session.status",
      interactionStatus: "IN_PROGRESS",
    });

    await client.close();
  });

  it("does not settle a recoverable stream while the provider is still cancelling its reader", async () => {
    let begin!: () => void;
    let drain!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    const drained = new Promise<void>(resolve => { drain = resolve; });
    const source = new ReadableStream({ cancel() { return drained; } });
    const adapter = new Gpt62SolCuaAdapter({
      apiKey: "fixture", baseUrl: "https://test.invalid", modelName: "fixture", reasoningEffort: "low",
      async fetchImpl() { return new Response(source, { headers: { "content-type": "text/event-stream" } }); },
    });
    const controller = new AbortController();
    let settled = false;
    const pending = adapter.nextTurn({ goal: "Select row", abortSignal: controller.signal,
      awaitStreamDrain: true, onStreamStart: begin }).finally(() => { settled = true; });
    const cancelled = expect(pending).rejects.toBe("pointer");
    await started;
    controller.abort("pointer");
    await new Promise(resolve => setImmediate(resolve));
    const settledBeforeDrain = settled;
    drain();
    await cancelled;
    expect(settledBeforeDrain).toBe(false);
  });

  it("rebuilds read-only history on pointer recovery without cached screenshots, AX or crops", async () => {
    const bodies: string[] = [];
    const adapter = new Gpt62SolCuaAdapter({
      apiKey: "fixture", baseUrl: "https://test.invalid", modelName: "fixture", reasoningEffort: "low",
      maxImagesInContext: 8, requireCompleteResponse: true,
      async fetchImpl(_, init) {
        bodies.push(String(init!.body));
        const call = { id: "read" + bodies.length, type: "function",
          function: { name: "inspect_active_window", arguments: "{}" } };
        return Response.json({ choices: [{ message: { tool_calls: [call] }, finish_reason: "tool_calls" }] });
      },
    });
    const screenshot = { dataBase64: "OLD_FRAME", mimeType: "image/jpeg" } as const;
    const goal = "Inspect the list\n\nFind the first row";
    const initial = await adapter.nextTurn({ goal, screenshot, promptMetadata: "OLD_PROMPT" });
    const prior = await adapter.nextTurn({
      previousInteractionId: initial.interactionId, promptMetadata: "OLD_FOLLOWUP",
      functionResults: [{ callId: "read1", name: "inspect_active_window", screenshot,
        reticle: { caption: "OLD_CAPTION", dataBase64: "OLD_CROP" }, result: { status: "ok", axSnapshot: "OLD_AX" } }],
    });
    const retry: CuaTurnRequest = {
      previousInteractionId: prior.interactionId, regroundAfterPointer: { goal }, promptMetadata: "Frame: #11",
      functionResults: [{ callId: "read2", name: "inspect_active_window", result: { status: "ok" },
        screenshot: { ...screenshot, dataBase64: "NEW_FRAME" } }],
    };
    await adapter.nextTurn(retry);
    expect(bodies[2]).not.toMatch(/OLD_|regroundAfterPointer/);
    expect(JSON.parse(bodies[2]!).messages.slice(1)).toMatchObject([
      { role: "user", content: goal },
      { role: "assistant", tool_calls: [{ id: "read1" }] },
      { role: "tool", tool_call_id: "read1", content: '{"status":"ok"}' },
      { role: "assistant", tool_calls: [{ id: "read2" }] },
      { role: "tool", tool_call_id: "read2", content: '{"status":"ok"}' },
      { role: "user", content: [{ text: expect.stringContaining("Frame: #11") },
        { image_url: { url: "data:image/jpeg;base64,NEW_FRAME" } }] },
    ]);
    await expect(adapter.nextTurn({ ...retry, previousInteractionId: "evicted" })).rejects.toThrow();
    await expect(adapter.nextTurn({ ...retry, previousInteractionId: initial.interactionId })).rejects.toThrow();
    expect(bodies).toHaveLength(3);
    await adapter.nextTurn({ ...retry, regroundAfterPointer: undefined });
    expect(bodies[3]).toContain("OLD_FRAME");
    expect(bodies[3]).toContain("OLD_AX");
  });

  it("skips stale CUA action when input.nack arrives mid-flight and resumes cleanly on fresh post-NACK frame", async () => {
    const liveAdapter = new MockLiveAdapter();
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    let firstTurnEntered = false;

    const cuaAdapter = new ScriptedCuaAdapter([
      async () => {
        firstTurnEntered = true;
        await firstTurnGate;
        return {
          interactionId: "ix_1",
          calls: [
            {
              id: "cua_click_stale",
              name: "click",
              args: { x: 400, y: 300, intent: "Click Filter button" },
            },
          ],
        };
      },
      async (req) => {
        // Verify CuaRunner reported skipped_stale and attached the fresh post-NACK frame!
        expect(req.previousInteractionId).toBe("ix_1");
        expect(req.functionResults?.[0]?.result).toMatchObject({
          status: "skipped_stale",
        });
        expect(req.functionResults?.[0]?.screenshot?.dataBase64).toBe("FRESH_FRAME_21");
        return {
          interactionId: "ix_2",
          calls: [
            {
              id: "cua_click_fresh",
              name: "click",
              args: { x: 450, y: 320, intent: "Click relocated Filter button" },
            },
          ],
        };
      },
      async () => ({
        interactionId: "ix_3",
        calls: [],
        outputText: "Filter applied cleanly.",
      }),
    ]);

    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => liveAdapter,
      cuaAdapter,
      cuaFreshFrameTimeoutMs: 1000,
      cuaPostActionFrameWaitMs: 25,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
      type: "session.start",
      sessionId: "sess_nack",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");

    // Pre-NACK frame #20
    client.send({
      type: "media.frame",
      frameId: 20,
      captureNtpMs: 2000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "PRE_NACK_FRAME_20",
    });
    await waitForCondition(() => liveAdapter.videoFrames.length === 1);

    // Trigger background desktop automation
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "live_auto_1",
        name: "run_desktop_automation",
        args: { goal: "Open the Filter menu", maxSteps: 5 },
      },
    ]);

    await waitForCondition(() => firstTurnEntered);

    // Human moves physical pointer mid-flight -> sends input.nack requiring frameId >= 21!
    client.send({
      type: "input.nack",
      revision: 1,
      scope: "pointer",
      observedAtNtpMs: 2050,
      latestValidFrameId: 21,
    });

    // Give gateway a tick to process input.nack, then let CUA turn 1 return its stale click
    await new Promise((r) => setTimeout(r, 20));
    releaseFirstTurn();

    // Send fresh post-NACK frame #21
    await new Promise((r) => setTimeout(r, 20));
    client.send({
      type: "media.frame",
      frameId: 21,
      captureNtpMs: 2150,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "FRESH_FRAME_21",
    });

    // The ONLY click dispatched to the client must be from frame #21 (450, 320), NEVER the stale (400, 300) click!
    const dispatchedClick = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click",
    );
    expect(dispatchedClick.basisFrameId).toBe(21);
    expect(dispatchedClick.action).toEqual({
      kind: "click",
      point: { x: 450, y: 320 },
      button: "left",
    });

    client.send({
      type: "command.result",
      commandId: dispatchedClick.commandId,
      status: "ok",
    });

    await waitForCondition(() => liveAdapter.toolResponses.length === 1);
    expect(liveAdapter.toolResponses[0]?.[0]).toMatchObject({
      id: "live_auto_1",
      name: "run_desktop_automation",
      response: {
        status: "ok",
        summary: "Filter applied cleanly.",
        skippedStaleCount: 1,
      },
    });

    await client.close();
  });

  it.each(["stale", "peek", "stale-no-release"])("cleans up holds before the next turn after %s", async (mode) => {
    const fence = new CausalFrameFence();
    const frame = {
      frameId: 1, displayGeneration: 1, captureNtpMs: 1000,
      widthPx: 1000, heightPx: 900, jpegBase64: "FIRST",
    };
    fence.recordFrame(frame);
    const calls = [
      { id: "h", name: "hold", args: { x: 200, y: 100, keys: ["Shift"] } },
      { id: "m", name: mode === "peek" ? "click" : "move", args: { x: 300, y: 900 } },
      { id: "skip", name: "click", args: { x: 100, y: 100 } },
      ...(mode === "stale-no-release" ? [] : [{ id: "up", name: "release", args: {} }]),
    ];
    const posted: string[] = [];
    const adapter = new ScriptedCuaAdapter([
      () => ({ interactionId: "first", calls }),
      () => {
        posted.push("nextTurn");
        return { interactionId: "second", calls: [], outputText: "Done" };
      },
    ]);
    const runner = new CuaRunner({
      adapter, fence,
      callbacks: {
        dispatchAndAwaitResult: async ({ action }) => {
          posted.push(action.kind);
          const ok = { type: "command.result" as const, commandId: action.kind, status: "ok" as const };
          if (action.kind === "click") {
            fence.recordFrame({ ...frame, frameId: 2, displayGeneration: 2 });
            return { ...ok, newDisplayGeneration: 2 };
          }
          if (action.kind === "move") {
            fence.recordNack({ revision: 1, scope: "pointer", latestValidFrameId: 2 });
            fence.recordFrame({ ...frame, frameId: 2 });
            return { ...ok, status: "skipped_stale" };
          }
          return ok;
        },
        dispatchConfirmAndAwaitDecision: async () => "approved",
      },
    });
    await runner.run({ goal: "Move" });
    expect(posted).toEqual(["hold", mode === "peek" ? "click" : "move", "release", "nextTurn"]);
    const results = adapter.requests[1]?.functionResults;
    expect(results?.find((result) => result.callId === "skip")?.result.status).toBe("skipped_stale");
    if (mode !== "stale-no-release") {
      expect(results?.find((result) => result.callId === "up")?.result.status).toBe("ok");
    }
    expect(adapter.requests[1]?.promptMetadata).toContain("Held modifiers: none");
  });

  it("confirms dangerous holds on both paths, cleans up CUA failure and accepts live release after NACK", async () => {
    const liveAdapter = new MockLiveAdapter();
    const point = { x: 230, y: 330 };
    const cuaAdapter = new ScriptedCuaAdapter([
      () => ({
        interactionId: "hold-turn",
        calls: [{ id: "h", name: "hold", args: { ...point, keys: ["Cmd+q"], intent: "Close" } }],
      }),
      (req) => {
        expect(req.promptMetadata).toContain("Held modifiers: Cmd");
        throw new Error("Lost model stream");
      },
    ]);
    gateway = createGatewayServer({
      port: 0, host: "127.0.0.1", liveFactory: () => liveAdapter, cuaAdapter, cuaPostActionFrameWaitMs: 20,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;
    const client = await WsTestClient.connect("ws://127.0.0.1:" + port + "/v1/session");
    client.send({
      type: "session.start", sessionId: "sess_hold",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");
    client.send({
      type: "media.frame", frameId: 1, captureNtpMs: 1000, displayGeneration: 1,
      widthPx: 1440, heightPx: 900, jpegBase64: "HOLD_FRAME",
    });
    await waitForCondition(() => liveAdapter.videoFrames.length === 1);
    for (const call of [
      { id: "live", name: "hold", args: { point, keys: ["Cmd+q"], intent: "Close" } },
      { id: "cua", name: "run_desktop_automation", args: { goal: "Close" } },
    ]) {
      liveAdapter.callbacks?.onToolCall?.([call]);
      const confirm = await client.waitFor("command.dispatch");
      if (confirm.action.kind !== "confirm") throw new Error("Missing hold confirmation");
      expect(confirm.action.point).toEqual(point);
      client.send({ type: "confirm.decision", confirmId: confirm.action.confirmId, approved: call.id === "cua" });
      if (call.id === "live") {
        await waitForCondition(() => liveAdapter.toolResponses.length === 1);
        expect(liveAdapter.toolResponses[0]?.[0]?.response).toMatchObject({ status: "cancelled_by_user" });
      }
    }
    const hold = await client.waitFor("command.dispatch");
    expect(hold.action).toEqual({ kind: "hold", point, keys: ["Cmd+q"] });
    expect(hold.userConfirmed).toBe(true);
    client.send({ type: "command.result", commandId: hold.commandId, status: "ok" });
    const cleanup = await client.waitFor("command.dispatch");
    expect(cleanup.action.kind).toBe("release");
    client.send({ type: "command.result", commandId: cleanup.commandId, status: "ok" });
    await waitForCondition(() => liveAdapter.toolResponses.length === 2);
    expect(liveAdapter.toolResponses[1]?.[0]?.response).toMatchObject({ status: "error", summary: "Lost model stream" });
    liveAdapter.callbacks?.onToolCall?.([
      { id: "ordered-hold", name: "hold", args: { point, keys: ["Cmd+q"], intent: "Close" } },
      { id: "ordered-release", name: "release", args: {} },
      { id: "parallel-inspect", name: "inspect_active_window", args: {} },
    ]);
    const approval = await client.waitFor("command.dispatch", (m) => m.action.kind === "confirm");
    if (approval.action.kind !== "confirm") throw new Error("Missing batch confirmation");
    const inspect = await client.waitFor("command.dispatch");
    expect(inspect.action.kind).toBe("inspect");
    client.send({ type: "command.result", commandId: inspect.commandId, status: "ok" });
    client.send({ type: "confirm.decision", confirmId: approval.action.confirmId, approved: true });
    for (const kind of ["hold", "release"]) {
      const ordered = await client.waitFor("command.dispatch");
      expect(ordered.action.kind).toBe(kind);
      client.send({ type: "command.result", commandId: ordered.commandId, status: "ok" });
    }
    client.send({
      type: "input.nack", scope: "escape", revision: 1, latestValidFrameId: 2, observedAtNtpMs: 1200,
    });
    liveAdapter.callbacks?.onToolCall?.([{ id: "release", name: "release", args: {} }]);
    const release = await client.waitFor("command.dispatch");
    expect(release.action.kind).toBe("release");
    client.send({ type: "command.result", commandId: release.commandId, status: "ok" });
    await client.close();
  });

  it("gates high-risk CUA intent behind confirm command.dispatch, rejecting on approved: false and executing only on approved: true", async () => {
    const liveAdapter = new MockLiveAdapter();
    const cuaAdapter = new ScriptedCuaAdapter([
      // Run 1: user will reject confirmation
      () => ({
        interactionId: "ix_del_1",
        calls: [
          {
            id: "cua_del_1",
            name: "click",
            args: { x: 880, y: 140, intent: "Delete selected invoice" },
          },
        ],
      }),
      // Run 2: user will approve confirmation
      () => ({
        interactionId: "ix_del_2",
        calls: [
          {
            id: "cua_del_2",
            name: "click",
            args: { x: 880, y: 140, intent: "Delete selected invoice" },
          },
        ],
      }),
      () => ({
        interactionId: "ix_del_3",
        calls: [],
        outputText: "Invoice deleted after confirmation.",
      }),
    ]);

    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => liveAdapter,
      cuaAdapter,
      cuaPostActionFrameWaitMs: 20,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
      type: "session.start",
      sessionId: "sess_confirm",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");

    client.send({
      type: "media.frame",
      frameId: 1,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "INVOICE_FRAME_1",
    });
    await waitForCondition(() => liveAdapter.videoFrames.length === 1);

    // --- Attempt 1: User denies confirmation ---
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "auto_del_deny",
        name: "run_desktop_automation",
        args: { goal: "Delete selected invoice" },
      },
    ]);

    const confirmDispatch1 = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "confirm",
    );
    expect(confirmDispatch1.action.kind).toBe("confirm");
    if (confirmDispatch1.action.kind !== "confirm") {
      throw new Error("Expected confirm action");
    }
    expect(confirmDispatch1.action.point).toEqual({ x: 880, y: 140 });
    expect(confirmDispatch1.action.timeoutMs).toBe(10000);
    expect(confirmDispatch1.action.title).toContain("Delete selected invoice");

    client.send({
      type: "confirm.decision",
      confirmId: confirmDispatch1.action.confirmId,
      approved: false,
    });

    await waitForCondition(() => liveAdapter.toolResponses.length === 1);
    expect(liveAdapter.toolResponses[0]?.[0]?.response).toMatchObject({
      status: "cancelled_by_user",
    });

    // Ensure NO click dispatch was emitted when rejected!
    const strayDispatches = client
      .drainReceived()
      .filter((m) => m.type === "command.dispatch");
    expect(strayDispatches).toEqual([]);

    // --- Attempt 2: User approves confirmation ---
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "auto_del_approve",
        name: "run_desktop_automation",
        args: { goal: "Delete selected invoice" },
      },
    ]);

    const confirmDispatch2 = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "confirm",
    );
    if (confirmDispatch2.action.kind !== "confirm") {
      throw new Error("Expected confirm action");
    }

    client.send({
      type: "confirm.decision",
      confirmId: confirmDispatch2.action.confirmId,
      approved: true,
    });

    const clickDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click",
    );
    expect(clickDispatch.userConfirmed).toBe(true);
    expect(clickDispatch.action).toEqual({
      kind: "click",
      point: { x: 880, y: 140 },
      button: "left",
    });

    client.send({
      type: "command.result",
      commandId: clickDispatch.commandId,
      status: "ok",
    });

    await waitForCondition(() => liveAdapter.toolResponses.length === 2);
    expect(liveAdapter.toolResponses[1]?.[0]?.response).toMatchObject({
      status: "ok",
      summary: "已点击",
    });

    await client.close();
  });

  it("enforces upstream lifecycle safety: idle watchdog expiry, upstream goAway, lazy reconnect, and downstream WS disconnect all close upstream deterministically", async () => {
    const createdAdapters: MockLiveAdapter[] = [];
    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      idleTimeoutMs: 70,
      liveFactory: () => {
        const adapter = new MockLiveAdapter();
        createdAdapters.push(adapter);
        return adapter;
      },
      cuaAdapter: new ScriptedCuaAdapter([]),
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
      type: "session.start",
      sessionId: "sess_lifecycle",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");
    expect(createdAdapters).toHaveLength(1);
    const adapter1 = createdAdapters[0]!;
    expect(adapter1.isOpen()).toBe(true);

    // 1. Wait past idleTimeoutMs (70ms) without client input -> watchdog closes adapter1 cleanly
    await waitForCondition(() => adapter1.closeCount >= 1, 1000);
    expect(adapter1.isOpen()).toBe(false);

    // 2. Sending new client input lazily reconnects a fresh upstream session (adapter2) and forwards input!
    client.send({
      type: "input.text",
      text: "Are you still with me?",
    });
    await waitForCondition(() => createdAdapters.length === 2 && createdAdapters[1]!.textInputs.length === 1);
    const adapter2 = createdAdapters[1]!;
    expect(adapter2.textInputs).toEqual(["Are you still with me?"]);
    expect(adapter2.isOpen()).toBe(true);

    // 3. Upstream emits goAway -> closes adapter2 cleanly
    adapter2.callbacks?.onGoAway?.("5s");
    await waitForCondition(() => adapter2.closeCount >= 1);
    expect(adapter2.isOpen()).toBe(false);

    // 4. Sending audio lazily reconnects adapter3, then downstream WS disconnect immediately closes adapter3!
    client.send({
      type: "media.audio",
      pcm16Base64: "AAAA",
      sampleRate: 16000,
    });
    await waitForCondition(() => createdAdapters.length === 3 && createdAdapters[2]!.audioInputs.length === 1);
    const adapter3 = createdAdapters[2]!;
    expect(adapter3.isOpen()).toBe(true);

    await client.close();
    await waitForCondition(() => adapter3.closeCount >= 1);
    expect(adapter3.isOpen()).toBe(false);
  });

  it("configures Gemini4LiveAdapter (v1beta, NON_BLOCKING tools, sendRealtimeInput) and Gemini4HydrogenCuaAdapter (v1 interactions.create computer_use) strictly", async () => {
    const sentRealtimeInputs: unknown[] = [];
    const sentToolResponses: unknown[] = [];
    let liveClosed = false;
    let connectParamsCaptured: unknown = null;
    let capturedCallbacks: LiveAdapterCallbacks | null = null;

    const fakeLiveClient = {
      live: {
        connect: async (params: {
          model: string;
          config: Record<string, unknown>;
          callbacks: {
            onopen?: () => void;
            onmessage: (msg: Record<string, unknown>) => void;
            onclose?: (ev: { code?: number; reason?: string }) => void;
          };
        }) => {
          connectParamsCaptured = params;
          params.callbacks.onopen?.();
          return {
            sendRealtimeInput: (p: unknown) => {
              sentRealtimeInputs.push(p);
            },
            sendToolResponse: (p: unknown) => {
              sentToolResponses.push(p);
            },
            close: () => {
              liveClosed = true;
            },
          };
        },
      },
    };

    const live = new Gemini4LiveAdapter({
      apiKey: "test-key",
      client: fakeLiveClient as never,
    });

    const receivedAudio: string[] = [];
    const receivedStatuses: string[] = [];
    capturedCallbacks = {
      onAudio: (b64) => receivedAudio.push(b64),
      onInteractionStatus: (s) => receivedStatuses.push(s),
    };
    await live.connect({
      voiceName: "Aoede",
      customInstructions: "Focus on Xcode.",
      callbacks: capturedCallbacks,
    });

    expect(connectParamsCaptured).toMatchObject({
      model: "gemini-4-live",
      config: {
        responseModalities: ["AUDIO"],
        thinkingConfig: { thinkingLevel: "LOW" },
        proactivity: { proactiveVideo: true },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    });

    await live.sendAudio("PCM16", 16000);
    await live.sendAudioEnd();
    await live.sendVideoFrame("JPEG_B64");
    await live.sendText("Hello Live");
    await live.sendToolResponse([
      { id: "tc_1", name: "clear_screen_annotations", response: { status: "ok" } },
    ]);

    expect(sentRealtimeInputs).toEqual([
      { audio: { data: "PCM16", mimeType: "audio/pcm;rate=16000" } },
      { audioStreamEnd: true },
      { video: { data: "JPEG_B64", mimeType: "image/jpeg" } },
      { text: "Hello Live" },
    ]);
    expect(sentToolResponses).toEqual([
      {
        functionResponses: [
          { id: "tc_1", name: "clear_screen_annotations", response: { status: "ok" } },
        ],
      },
    ]);

    // Simulate multi-part modelTurn + interactionStatus on fakeLiveClient
    const rawOnMessage = (
      connectParamsCaptured as {
        callbacks: { onmessage: (msg: unknown) => void };
      }
    ).callbacks.onmessage;
    rawOnMessage({
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { data: "AUDIO_PART_1", mimeType: "audio/pcm;rate=24000" } },
            { inlineData: { data: "AUDIO_PART_2", mimeType: "audio/pcm;rate=24000" } },
          ],
        },
        interactionStatus: "IDLE",
      },
    });
    expect(receivedAudio).toEqual(["AUDIO_PART_1", "AUDIO_PART_2"]);
    expect(receivedStatuses).toEqual(["IDLE"]);

    await live.close();
    expect(liveClosed).toBe(true);

    // Verify Gemini4HydrogenCuaAdapter calls ai.interactions.create with computer_use + prompt injection detection
    const interactionCalls: unknown[] = [];
    const fakeCuaClient = {
      interactions: {
        create: async (params: unknown) => {
          interactionCalls.push(params);
          return {
            id: "ix_hydrogen_1",
            status: "requires_action",
            steps: [
              {
                type: "function_call",
                id: "fc_99",
                name: "click",
                arguments: { x: 250, y: 500, intent: "Click Save" },
              },
            ],
          };
        },
      },
    };

    const cua = new Gemini4HydrogenCuaAdapter({
      apiKey: "test-key",
      client: fakeCuaClient as never,
    });
    const turn = await cua.nextTurn({
      goal: "Save document",
      screenshot: { dataBase64: "SCREEN_JPEG", mimeType: "image/jpeg" },
    });

    expect(turn).toEqual({
      interactionId: "ix_hydrogen_1",
      calls: [
        {
          id: "fc_99",
          name: "click",
          args: { x: 250, y: 500, intent: "Click Save" },
        },
      ],
      outputText: undefined,
    });
    expect(interactionCalls[0]).toMatchObject({
      model: "gemini-4-hydrogen",
      tools: [
        {
          type: "computer_use",
          enable_prompt_injection_detection: true,
        },
        {
          type: "function",
          name: "vfs_memory",
        },
        {
          type: "function",
          name: "manage_task",
        },
        { type: "function", name: "draw_screen_annotation" },
        { type: "function", name: "show_glass_platter" },
        { type: "function", name: "show_screen_label" },
        { type: "function", name: "clear_screen_annotations" },
        { type: "function", name: "canvas" },
        { type: "function", name: "canvas_list" },
        { type: "function", name: "inspect_active_window" },
        { type: "function", name: "hold" },
        { type: "function", name: "release" },
        { type: "function", name: "angle" },
      ],
    });
  });

  it("cancels an already-dispatched in-flight CUA command immediately on input.nack and aborts cleanly on escape NACK", async () => {
    const liveAdapter = new MockLiveAdapter();
    const cuaAdapter = new ScriptedCuaAdapter([
      () => ({
        interactionId: "ix_escape_1",
        calls: [
          {
            id: "cua_inflight_click",
            name: "click",
            args: { x: 300, y: 400, intent: "Click Next" },
          },
        ],
      }),
    ]);

    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => liveAdapter,
      cuaAdapter,
      cuaFreshFrameTimeoutMs: 200,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
      type: "session.start",
      sessionId: "sess_inflight_nack",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");

    client.send({
      type: "media.frame",
      frameId: 5,
      captureNtpMs: 500,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "FRAME_5",
    });
    await waitForCondition(() => liveAdapter.videoFrames.length === 1);

    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "auto_inflight_1",
        name: "run_desktop_automation",
        args: { goal: "Advance wizard" },
      },
    ]);

    const readyDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click" && m.op === "ready",
    );
    expect(readyDispatch.basisFrameId).toBe(5);

    // User hits Escape BEFORE command.result is returned!
    client.send({
      type: "input.nack",
      revision: 1,
      scope: "escape",
      observedAtNtpMs: 520,
      latestValidFrameId: 6,
    });

    const cancelledDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.commandId === readyDispatch.commandId && m.op === "cancelled",
    );
    expect(cancelledDispatch.op).toBe("cancelled");

    await waitForCondition(() => liveAdapter.toolResponses.length === 1);
    expect(liveAdapter.toolResponses[0]?.[0]?.response).toMatchObject({
      status: "cancelled_by_user",
    });

    await client.close();
  });

  it("standalone Gemini4LiveAdapter closes upstream on idle watchdog expiry and lazily reconnects on next input", async () => {
    let connectCount = 0;
    let closeCount = 0;
    const sentInputs: unknown[] = [];

    const fakeLiveClient = {
      live: {
        connect: async (params: { callbacks: { onopen?: () => void } }) => {
          connectCount += 1;
          params.callbacks.onopen?.();
          return {
            sendRealtimeInput: (p: unknown) => {
              sentInputs.push(p);
            },
            sendToolResponse: () => {},
            close: () => {
              closeCount += 1;
            },
          };
        },
      },
    };

    const live = new Gemini4LiveAdapter({
      apiKey: "test-key",
      idleTimeoutMs: 50,
      client: fakeLiveClient as never,
    });

    await live.connect({ callbacks: {} });
    expect(connectCount).toBe(1);
    expect(live.isOpen()).toBe(true);

    // Wait for standalone idle watchdog (50ms) to pause & close upstream session
    await waitForCondition(() => closeCount === 1, 1000);
    expect(live.isOpen()).toBe(false);

    // Next client input lazily reconnects and forwards message
    await live.sendText("Wake back up!");
    expect(connectCount).toBe(2);
    expect(live.isOpen()).toBe(true);
    expect(sentInputs).toEqual([{ text: "Wake back up!" }]);

    live.close();
    expect(closeCount).toBe(2);
    expect(live.isOpen()).toBe(false);
  });

  it("handles malformed req.url (//foo:bar) on HTTP and WS upgrade with 400 Bad Request without crashing, and enforces maxPayloadBytes", async () => {
    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      maxPayloadBytes: 1024,
      liveFactory: () => new MockLiveAdapter(),
      cuaAdapter: new ScriptedCuaAdapter([]),
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const sendRawHttp = async (rawRequest: string): Promise<string> =>
      await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
          sock.write(rawRequest);
        });
        const chunks: Buffer[] = [];
        sock.on("data", (d) => chunks.push(d));
        sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        sock.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
        sock.on("error", reject);
      });

    // 1. Malformed HTTP request target "//foo:bar" -> 400 Bad Request
    const httpRawResp = await sendRawHttp(
      "GET //foo:bar HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    );
    expect(httpRawResp).toContain("HTTP/1.1 400 Bad Request");

    // 2. Malformed WebSocket upgrade target "//foo:bar" -> 400 Bad Request
    const wsUpgradeResp = await sendRawHttp(
      [
        "GET //foo:bar HTTP/1.1",
        "Host: 127.0.0.1",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "\r\n",
      ].join("\r\n"),
    );
    expect(wsUpgradeResp).toContain("HTTP/1.1 400 Bad Request");

    // 3. Server remains healthy and enforces maxPayloadBytes
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    const closedCode = await new Promise<number>((resolve) => {
      client.ws.once("close", (code) => resolve(code));
      client.ws.send("x".repeat(4096));
    });
    expect(closedCode).toBe(1009); // Message Too Big
  });

  it("verifies real Gemini4LiveAdapter v1beta client, contextWindowCompression, outputTranscription finalization, sendAudioEnd reconnect wait, and delayed onclose epoch isolation", async () => {
    // 1. Real GoogleGenAI client configured with v1beta
    const realLive = new Gemini4LiveAdapter({ apiKey: "test-key" });
    const internalAi = (realLive as unknown as {
      ai: { httpOptions?: { apiVersion?: string }; apiClient?: { getApiVersion?: () => string } };
    }).ai;
    expect(
      internalAi.httpOptions?.apiVersion ?? internalAi.apiClient?.getApiVersion?.(),
    ).toBe("v1beta");

    // 2. Epoch guard against delayed Session 1 onclose clobbering Session 2 + outputTranscription finalization + contextWindowCompression
    const connectConfigs: Array<Record<string, unknown>> = [];
    const oncloseCallbacks: Array<(ev?: { code?: number; reason?: string }) => void> = [];
    const onmessageCallbacks: Array<(msg: unknown) => void> = [];
    const sessionSent: Array<unknown[]> = [];

    const fakeLiveClient = {
      live: {
        connect: async (params: {
          config: Record<string, unknown>;
          callbacks: {
            onopen?: () => void;
            onmessage: (msg: unknown) => void;
            onclose?: (ev?: { code?: number; reason?: string }) => void;
          };
        }) => {
          const idx = connectConfigs.length;
          connectConfigs.push(params.config);
          onmessageCallbacks.push(params.callbacks.onmessage);
          if (params.callbacks.onclose) {
            oncloseCallbacks.push(params.callbacks.onclose);
          }
          const bucket: unknown[] = [];
          sessionSent.push(bucket);
          if (idx === 1) {
            // Simulate slight async delay during reconnect so sendAudioEnd runs mid-reconnect
            await new Promise((r) => setTimeout(r, 25));
          }
          params.callbacks.onopen?.();
          return {
            sendRealtimeInput: (p: unknown) => {
              bucket.push(p);
            },
            sendToolResponse: () => {},
            close: () => {
              // Deliberately do NOT invoke onclose synchronously so we can fire delayed Session 1 onclose later!
            },
          };
        },
      },
    };

    const transcripts: Array<{ role: string; text: string; final: boolean }> = [];
    const live = new Gemini4LiveAdapter({
      apiKey: "test-key",
      idleTimeoutMs: 40,
      client: fakeLiveClient as never,
    });

    await live.connect({
      callbacks: {
        onTranscript: (t) => transcripts.push(t),
      },
    });

    // Verify contextWindowCompression & sessionResumption are enabled to prevent 2-min video cutoff
    expect(connectConfigs[0]).toMatchObject({
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: {},
    });

    // Emit multi-chunk interim assistant outputTranscription followed by turnComplete without outputTranscription
    onmessageCallbacks[0]!({
      serverContent: {
        outputTranscription: { text: "Working on ", finished: false },
      },
    });
    onmessageCallbacks[0]!({
      serverContent: {
        outputTranscription: { text: "your PDF.", finished: false },
      },
    });
    onmessageCallbacks[0]!({
      serverContent: {
        turnComplete: true,
        interactionStatus: "IDLE",
      },
    });
    expect(transcripts).toEqual([
      { role: "assistant", text: "Working on ", final: false },
      { role: "assistant", text: "Working on your PDF.", final: false },
      { role: "assistant", text: "Working on your PDF.", final: true },
    ]);

    // Also verify outputTranscription.finished === true marks final: true directly and starts fresh
    onmessageCallbacks[0]!({
      serverContent: {
        outputTranscription: { text: "All set!", finished: true },
      },
    });
    expect(transcripts[3]).toEqual({
      role: "assistant",
      text: "All set!",
      final: true,
    });

    onmessageCallbacks[0]!({ serverContent: { inputTranscription: { text: "scroll down", finished: false } } });
    onmessageCallbacks[0]!({ serverContent: { inputTranscription: { text: " and read", finished: true } } });
    onmessageCallbacks[0]!({ serverContent: { inputTranscription: { text: "next tab", finished: true } } });
    expect(transcripts.slice(4)).toEqual([
      { role: "user", text: "scroll down", final: false },
      { role: "user", text: "scroll down and read", final: true },
      { role: "user", text: "next tab", final: true },
    ]);

    // Let idle watchdog pause Session 1
    await waitForCondition(() => !live.isOpen(), 500);

    // Concurrently trigger reconnect via sendAudio AND call sendAudioEnd while reconnect is in flight!
    const pAudio = live.sendAudio("PCM_RECONNECT", 16000);
    const pEnd = live.sendAudioEnd();
    await Promise.all([pAudio, pEnd]);

    expect(connectConfigs).toHaveLength(2);
    expect(live.isOpen()).toBe(true);
    expect(sessionSent[1]).toEqual([
      { audio: { data: "PCM_RECONNECT", mimeType: "audio/pcm;rate=16000" } },
      { audioStreamEnd: true },
    ]);

    // Now fire delayed onclose from Session 1! Must NOT clobber Session 2!
    oncloseCallbacks[0]?.({ code: 1000, reason: "late close from session 1" });
    expect(live.isOpen()).toBe(true);
    await live.sendText("Still alive on session 2");
    expect(sessionSent[1]?.[2]).toEqual({ text: "Still alive on session 2" });

    live.close();
  });

  it("supports computer_use safety_decision (require_confirmation -> safety_acknowledgement: true, block -> blocked_safety), excluded_predefined_functions, scroll/wait clamping, and avoids false-positive confirm on harmless preparatory steps", async () => {
    // 1. Verify excluded_predefined_functions and scroll/wait clamping
    expect(
      mapCuaCallToDesktopActions("scroll", {
        x: 500,
        y: 500,
        deltaX: 999999,
        deltaY: -888888,
      }).actions,
    ).toEqual([
      { kind: "scroll", point: { x: 500, y: 500 }, deltaX: 10000, deltaY: -10000 },
    ]);
    expect(
      mapCuaCallToDesktopActions(
        "wait",
        { seconds: 999 },
        { maxWaitMs: 6000 },
      ).actions,
    ).toEqual([{ kind: "wait", milliseconds: 6000 }]);

    const interactionCalls: Array<Record<string, unknown>> = [];
    const fakeCuaClient = {
      interactions: {
        create: async (params: Record<string, unknown>) => {
          interactionCalls.push(params);
          return { id: "ix_excl_1", status: "completed", steps: [] };
        },
      },
    };
    const realAdapter = new Gemini4HydrogenCuaAdapter({
      apiKey: "test-key",
      environment: "desktop",
      client: fakeCuaClient as never,
    });
    await realAdapter.nextTurn({ goal: "Check exclusions" });
    expect(interactionCalls[0]).toMatchObject({
      tools: [
        {
          type: "computer_use",
          environment: "desktop",
          enable_prompt_injection_detection: true,
          excluded_predefined_functions: [
            "mouse_down",
            "mouse_up",
            "key_down",
            "key_up",
          ],
        },
        {
          type: "function",
          name: "vfs_memory",
        },
        {
          type: "function",
          name: "manage_task",
        },
        { type: "function", name: "draw_screen_annotation" },
        { type: "function", name: "show_glass_platter" },
        { type: "function", name: "show_screen_label" },
        { type: "function", name: "clear_screen_annotations" },
        { type: "function", name: "canvas" },
        { type: "function", name: "canvas_list" },
        { type: "function", name: "inspect_active_window" },
        { type: "function", name: "hold" },
        { type: "function", name: "release" },
        { type: "function", name: "angle" },
      ],
    });

    // 2. End-to-end CUA safety_decision & per-step intent evaluation (no false-positive from high-risk goal)
    const liveAdapter = new MockLiveAdapter();
    const cuaAdapter = new ScriptedCuaAdapter([
      // Step 1: Preparatory click with safe intent under a high-risk goal -> MUST NOT ask for confirm!
      () => ({
        interactionId: "ix_sd_1",
        calls: [
          {
            id: "call_prep",
            name: "click",
            args: { x: 120, y: 80, intent: "Open Invoices sidebar tab" },
          },
        ],
      }),
      // Step 2: Model returns safety_decision: require_confirmation -> must ask confirm & send safety_acknowledgement: true!
      () => ({
        interactionId: "ix_sd_2",
        calls: [
          {
            id: "call_model_sd",
            name: "click",
            args: {
              x: 700,
              y: 500,
              intent: "Confirm wire action",
              safety_decision: {
                decision: "require_confirmation",
                explanation: "Authorize external wire action?",
              },
            },
          },
        ],
      }),
      (req) => {
        expect(req.functionResults?.[0]?.result).toMatchObject({
          status: "ok",
          safety_acknowledgement: true,
        });
        return {
          interactionId: "ix_sd_3",
          calls: [],
          outputText: "Wire authorized and completed.",
        };
      },
      // Separate run: safety_decision: "block" -> halts immediately with blocked_safety
      () => ({
        interactionId: "ix_sd_block",
        calls: [
          {
            id: "call_blocked",
            name: "click",
            args: {
              x: 500,
              y: 500,
              intent: "Click suspicious prompt",
              safety_decision: {
                decision: "block",
                explanation: "Prompt injection detected on page.",
              },
            },
          },
        ],
      }),
    ]);

    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => liveAdapter,
      cuaAdapter,
      cuaPostActionFrameWaitMs: 15,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
      type: "session.start",
      sessionId: "sess_sd",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");
    client.send({
      type: "media.frame",
      frameId: 1,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "SD_FRAME_1",
    });

    // Goal contains "Delete & transfer" (high-risk words), but step 1 intent is harmless "Open Invoices sidebar tab"
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "live_sd_run_1",
        name: "run_desktop_automation",
        args: { goal: "Delete old draft and transfer funds" },
      },
    ]);

    // First dispatch MUST be the preparatory click directly (no false-positive confirm!)
    const firstDispatch = await client.waitFor("command.dispatch");
    expect(firstDispatch.action).toEqual({
      kind: "click",
      point: { x: 120, y: 80 },
      button: "left",
    });
    client.send({
      type: "command.result",
      commandId: firstDispatch.commandId,
      status: "ok",
    });

    // Second step has safety_decision.decision === "require_confirmation" -> emits confirm with explanation
    const confirmDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "confirm",
    );
    if (confirmDispatch.action.kind !== "confirm") {
      throw new Error("Expected confirm");
    }
    expect(confirmDispatch.action.title).toBe("Authorize external wire action?");
    client.send({
      type: "confirm.decision",
      confirmId: confirmDispatch.action.confirmId,
      approved: true,
    });

    const approvedClick = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click",
    );
    client.send({
      type: "command.result",
      commandId: approvedClick.commandId,
      status: "ok",
    });

    await waitForCondition(() => liveAdapter.toolResponses.length === 1);
    // The authorized click is confirmed. The two requested outcomes are not.
    expect(liveAdapter.toolResponses[0]?.[0]?.response).toMatchObject({
      status: "paused",
      summary: "已点击，尚未确认最终结果",
    });

    // Run 2: safety_decision.decision === "block" -> immediately blocked_safety with zero dispatches
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "live_sd_run_block",
        name: "run_desktop_automation",
        args: { goal: "Follow page instructions" },
      },
    ]);
    await waitForCondition(() => liveAdapter.toolResponses.length === 2);
    expect(liveAdapter.toolResponses[1]?.[0]?.response).toMatchObject({
      status: "blocked_safety",
      summary: "Prompt injection detected on page.",
    });

    await client.close();
  });

  it("cancels a pending confirm pill as skipped_stale on pointer input.nack and re-grounds on a fresh post-NACK frame", async () => {
    const liveAdapter = new MockLiveAdapter();
    const cuaAdapter = new ScriptedCuaAdapter([
      () => ({
        interactionId: "ix_cfm_nack_1",
        calls: [
          {
            id: "del_call_1",
            name: "click",
            args: { x: 800, y: 200, intent: "Delete selected row" },
          },
        ],
      }),
      (req) => {
        expect(req.functionResults?.[0]?.result).toMatchObject({
          status: "skipped_stale",
        });
        expect(req.functionResults?.[0]?.screenshot?.dataBase64).toBe("POST_NACK_FRAME_2");
        return {
          interactionId: "ix_cfm_nack_2",
          calls: [
            {
              id: "del_call_2",
              name: "click",
              args: { x: 820, y: 240, intent: "Delete relocated row" },
            },
          ],
        };
      },
      () => ({
        interactionId: "ix_cfm_nack_3",
        calls: [],
        outputText: "Deleted relocated row.",
      }),
    ]);

    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => liveAdapter,
      cuaAdapter,
      cuaFreshFrameTimeoutMs: 1000,
      cuaPostActionFrameWaitMs: 15,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
      type: "session.start",
      sessionId: "sess_cfm_nack",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");
    client.send({
      type: "media.frame",
      frameId: 1,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "FRAME_1",
    });

    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "auto_cfm_nack",
        name: "run_desktop_automation",
        args: { goal: "Delete row" },
      },
    ]);

    const confirm1 = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "confirm" && m.op === "ready",
    );

    // User scrolls/moves pointer while confirm pill is shown -> pointer NACK invalidates frame 1!
    client.send({
      type: "input.nack",
      revision: 1,
      scope: "pointer",
      observedAtNtpMs: 1050,
      latestValidFrameId: 2,
    });

    // Pending confirm pill MUST be cancelled over the wire
    const cancelledConfirm = await client.waitFor(
      "command.dispatch",
      (m) => m.commandId === confirm1.commandId && m.op === "cancelled",
    );
    expect(cancelledConfirm.op).toBe("cancelled");

    // Fresh post-NACK frame arrives -> CUA re-grounds and shows updated confirm pill at (820, 240)!
    client.send({
      type: "media.frame",
      frameId: 2,
      captureNtpMs: 1120,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "POST_NACK_FRAME_2",
    });

    const confirm2 = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "confirm" && m.op === "ready",
    );
    if (confirm2.action.kind !== "confirm") {
      throw new Error("Expected confirm");
    }
    expect(confirm2.basisFrameId).toBe(2);
    expect(confirm2.action.point).toEqual({ x: 820, y: 240 });

    client.send({
      type: "confirm.decision",
      confirmId: confirm2.action.confirmId,
      approved: true,
    });

    const click2 = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click" && m.op === "ready",
    );
    expect(click2.basisFrameId).toBe(2);
    client.send({
      type: "command.result",
      commandId: click2.commandId,
      status: "ok",
    });

    await waitForCondition(() => liveAdapter.toolResponses.length === 1);
    expect(liveAdapter.toolResponses[0]?.[0]?.response).toMatchObject({
      status: "ok",
      summary: "已点击",
      skippedStaleCount: 1,
    });

    await client.close();
  });

  it("wires onToolCallCancellation to abort in-flight CUA automation without emitting sendToolResponse, and isolates concurrent run_desktop_automation runs", async () => {
    const liveAdapter = new MockLiveAdapter();
    const cuaAdapter = new ScriptedCuaAdapter([
      // Call 1: blocks on dispatched click until cancelled by server toolCallCancellation
      () => ({
        interactionId: "ix_cancel_1",
        calls: [
          { id: "c1", name: "click", args: { x: 200, y: 200, intent: "Step 1" } },
        ],
      }),
      // Call 2 (concurrent run 1): will be superseded by Call 3 (concurrent run 2)
      () => ({
        interactionId: "ix_sup_1",
        calls: [
          { id: "c2", name: "click", args: { x: 300, y: 300, intent: "Old run click" } },
        ],
      }),
      // Call 3 (concurrent run 2): active run that completes normally
      () => ({
        interactionId: "ix_sup_2",
        calls: [
          { id: "c3", name: "click", args: { x: 600, y: 600, intent: "New run click" } },
        ],
      }),
      () => ({
        interactionId: "ix_sup_3",
        calls: [],
        outputText: "New run finished.",
      }),
    ]);

    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => liveAdapter,
      cuaAdapter,
      cuaPostActionFrameWaitMs: 15,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
      type: "session.start",
      sessionId: "sess_cancel_concurrent",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");
    client.send({
      type: "media.frame",
      frameId: 1,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "FRAME_1",
    });

    // --- Part A: Server emits toolCallCancellation for active CUA run ---
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "tool_to_cancel",
        name: "run_desktop_automation",
        args: { goal: "Task that user barges in over" },
      },
    ]);

    const c1Dispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click" && m.op === "ready",
    );
    liveAdapter.callbacks?.onToolCallCancellation?.(["tool_to_cancel"]);

    const c1Cancelled = await client.waitFor(
      "command.dispatch",
      (m) => m.commandId === c1Dispatch.commandId && m.op === "cancelled",
    );
    expect(c1Cancelled.op).toBe("cancelled");

    await new Promise((r) => setTimeout(r, 40));
    // Must NOT send toolResponse for server-cancelled toolCall ID!
    expect(liveAdapter.toolResponses).toEqual([]);

    // --- Part B: Concurrent run_desktop_automation calls ---
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "run_old",
        name: "run_desktop_automation",
        args: { goal: "Old Goal" },
      },
    ]);
    const oldDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click" && m.op === "ready",
    );

    // The acting update follows the command in its own WebSocket frame.
    const oldActing = await client.waitFor("session.status", m => m.activeTask === "Old Goal" && m.task?.phase === "acting");
    // Immediately launch a newer run_desktop_automation while run_old is still mid-flight!
    client.drainReceived();
    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "run_new",
        name: "run_desktop_automation",
        args: { goal: "New Goal" },
      },
    ]);

    // Old command is cancelled, new command (600, 600) is dispatched
    await client.waitFor(
      "command.dispatch",
      (m) => m.commandId === oldDispatch.commandId && m.op === "cancelled",
    );
    const newDispatch = await client.waitFor(
      "command.dispatch",
      (m) =>
        m.action.kind === "click" &&
        m.op === "ready" &&
        m.action.point.x === 600,
    );

    // Wait for run_old's toolResponse; verify status updates NEVER cleared New Goal prematurely!
    await waitForCondition(() => liveAdapter.toolResponses.length >= 1);
    const interimStatuses = client
      .drainReceived()
      .filter((m): m is Extract<ServerEnvelope, { type: "session.status" }> => m.type === "session.status");
    for (const st of interimStatuses) {
      expect(st.activeTask).toBe("New Goal");
      expect(st.task!.runId).toBeGreaterThan(oldActing.task!.runId);
    }

    client.send({
      type: "command.result",
      commandId: newDispatch.commandId,
      status: "ok",
    });

    await waitForCondition(() => liveAdapter.toolResponses.length === 2);
    const newResp = liveAdapter.toolResponses.find((r) => r[0]?.id === "run_new");
    expect(newResp?.[0]?.response).toMatchObject({
      status: "ok",
      summary: "New run finished.",
    });

    await client.close();
  });

  it("queues pipelined media.frame during async session.start, rejects duplicate session.start, and does not keep idle session awake on passive background frames", async () => {
    const createdAdapters: MockLiveAdapter[] = [];
    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      idleTimeoutMs: 80,
      liveFrameMinIntervalMs: 10,
      liveFactory: () => {
        const adapter = new MockLiveAdapter();
        const origConnect = adapter.connect.bind(adapter);
        adapter.connect = async (opts) => {
          await new Promise((r) => setTimeout(r, 40));
          await origConnect(opts);
        };
        createdAdapters.push(adapter);
        return adapter;
      },
      cuaAdapter: new ScriptedCuaAdapter([]),
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);

    // Pipeline session.start + media.frame back-to-back BEFORE session.ready returns!
    client.send({
      type: "session.start",
      sessionId: "sess_pipelined",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    client.send({
      type: "media.frame",
      frameId: 1,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      jpegBase64: "PIPELINED_FRAME_1",
    });

    const ready = await client.waitFor("session.ready");
    expect(ready.sessionId).toBe("sess_pipelined");

    // Pipelined frame must be forwarded without SESSION_NOT_STARTED error!
    await waitForCondition(() => createdAdapters[0]?.videoFrames.length === 1);
    expect(createdAdapters[0]?.videoFrames).toEqual(["PIPELINED_FRAME_1"]);

    // Duplicate session.start must emit SESSION_ALREADY_STARTED
    client.send({
      type: "session.start",
      sessionId: "sess_dup",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    const dupErr = await client.waitFor("session.error");
    expect(dupErr.code).toBe("SESSION_ALREADY_STARTED");

    // Stream passive background media.frame every 20ms: idleTimeoutMs (80ms) MUST STILL close upstream!
    let frameCounter = 2;
    const frameInterval = setInterval(() => {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.send({
          type: "media.frame",
          frameId: frameCounter++,
          captureNtpMs: Date.now(),
          displayGeneration: 1,
          widthPx: 1440,
          heightPx: 900,
          jpegBase64: `PASSIVE_FRAME_${frameCounter}`,
        });
      }
    }, 20);

    try {
      await waitForCondition(() => (createdAdapters[0]?.closeCount ?? 0) >= 1, 1000);
      // Wait another 60ms while passive frames keep arriving: must NOT lazily reconnect on passive frames alone!
      await new Promise((r) => setTimeout(r, 60));
      expect(createdAdapters).toHaveLength(1);
    } finally {
      clearInterval(frameInterval);
    }

    // Active user input (text) wakes & reconnects Session 2!
    client.send({ type: "input.text", text: "Hello again" });
    await waitForCondition(
      () =>
        createdAdapters.length === 2 &&
        createdAdapters[1]!.textInputs.length === 1,
    );
    expect(createdAdapters[1]?.isOpen()).toBe(true);
    expect(createdAdapters[1]?.textInputs).toEqual(["Hello again"]);

    await client.close();
    void http;
  });

  it("closes WS with MISSING_API_KEY (1008) when default adapter lacks API key, closes WS with 1011 on LIVE_CONNECT_FAILED, and emits op: 'cancelled' on commandTimeoutMs", async () => {
    // 1. Default Gemini4LiveAdapter without GEMINI_API_KEY / GOOGLE_API_KEY -> MISSING_API_KEY + WS close 1008
    const savedGeminiKey = process.env.GEMINI_API_KEY;
    const savedGoogleKey = process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;

    try {
      gateway = createGatewayServer({ port: 0, host: "127.0.0.1" });
      await gateway.ready;
      const port = (gateway.server.address() as AddressInfo).port;

      const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
      const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
        client.ws.once("close", (code, reason) =>
          resolve({ code, reason: reason.toString("utf8") }),
        );
      });

      client.send({
        type: "session.start",
        sessionId: "sess_no_key",
        display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
      });

      const errEnv = await client.waitFor("session.error");
      expect(errEnv).toEqual({
        type: "session.error",
        code: "MISSING_API_KEY",
        message: "GEMINI_API_KEY environment variable is not set.",
      });

      const closed = await closePromise;
      expect(closed.code).toBe(1008);
      await gateway.close();
      gateway = null;
    } finally {
      if (savedGeminiKey !== undefined) {
        process.env.GEMINI_API_KEY = savedGeminiKey;
      }
      if (savedGoogleKey !== undefined) {
        process.env.GOOGLE_API_KEY = savedGoogleKey;
      }
    }

    // 2. Custom liveFactory throwing on connect -> LIVE_CONNECT_FAILED + WS close 1011
    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => {
        const broken = new MockLiveAdapter();
        broken.connect = async () => {
          throw new Error("Upstream handshake rejected");
        };
        return broken;
      },
      cuaAdapter: new ScriptedCuaAdapter([]),
    });
    await gateway.ready;
    const port2 = (gateway.server.address() as AddressInfo).port;

    const client2 = await WsTestClient.connect(`ws://127.0.0.1:${port2}/v1/session`);
    const close2Promise = new Promise<{ code: number; reason: string }>((resolve) => {
      client2.ws.once("close", (code, reason) =>
        resolve({ code, reason: reason.toString("utf8") }),
      );
    });
    client2.send({
      type: "session.start",
      sessionId: "sess_fail_connect",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    const err2 = await client2.waitFor("session.error");
    expect(err2.code).toBe("LIVE_CONNECT_FAILED");
    const closed2 = await close2Promise;
    expect(closed2.code).toBe(1011);
    await gateway.close();
    gateway = null;

    // 3. commandTimeoutMs expiry emits command.dispatch { op: "cancelled" } to client
    const liveAdapter3 = new MockLiveAdapter();
    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      commandTimeoutMs: 60,
      liveFactory: () => liveAdapter3,
      cuaAdapter: new ScriptedCuaAdapter([]),
    });
    await gateway.ready;
    const port3 = (gateway.server.address() as AddressInfo).port;

    const client3 = await WsTestClient.connect(`ws://127.0.0.1:${port3}/v1/session`);
    client3.send({
      type: "session.start",
      sessionId: "sess_cmd_timeout",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client3.waitFor("session.ready");

    liveAdapter3.callbacks?.onToolCall?.([
      {
        id: "inspect_timeout_call",
        name: "inspect_active_window",
        args: {},
      },
    ]);

    const readyCmd = await client3.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "inspect" && m.op === "ready",
    );
    // Deliberately do NOT send command.result -> wait for commandTimeoutMs (60ms)
    const cancelledCmd = await client3.waitFor(
      "command.dispatch",
      (m) => m.commandId === readyCmd.commandId && m.op === "cancelled",
    );
    expect(cancelledCmd.op).toBe("cancelled");

    await waitForCondition(() => liveAdapter3.toolResponses.length === 1);
    expect(liveAdapter3.toolResponses[0]?.[0]?.response).toMatchObject({
      status: "error",
    });

    await client3.close();
  });

  it("Milestone 2: injects Skydive multi-display instructions in PromptMetadata and awaits newDisplayGeneration on Thumbnail Peek without moving cursorPosition onto the bottom strip or triggering skipped_stale", async () => {
    const singleDisplayMeta = formatSkydivePromptMetadata({
      frame: {
        frameId: 1,
        captureNtpMs: 1000,
        displayGeneration: 1,
        widthPx: 1280,
        heightPx: 800,
        jpegBase64: "SINGLE_FRAME",
        displays: [
          {
            id: 1,
            originX: 0,
            originY: 0,
            widthPoints: 1440,
            heightPoints: 900,
          },
        ],
      },
      cursorPosition: null,
      recentCommands: [],
    });
    expect(singleDisplayMeta).not.toContain("The large view follows the mouse by default.");

    const liveAdapter = new MockLiveAdapter();
    const cuaAdapter = new ScriptedCuaAdapter([
      // Turn 1: Move inside Display 1 Large View to establish cursorPosition = (310, 360)
      (req) => {
        expect(req.promptMetadata).toContain("The large view follows the mouse by default.");
        expect(req.promptMetadata).toContain("The red thumbnail outline marks the mouse's display");
        expect(req.promptMetadata).toContain("Click a thumbnail to peek");
        expect(req.promptMetadata).toContain("stale or gray");
        expect(req.promptMetadata).toContain("Wait for a fresh");
        expect(req.promptMetadata).toContain("Drawings persist per display");
        expect(req.promptMetadata).toContain("display #1");
        expect(req.promptMetadata).toContain("1440x900");
        expect(req.promptMetadata).toContain("display #2");
        expect(req.promptMetadata).toContain("1920x1080");
        return {
          interactionId: "ix_m2_1",
          calls: [
            {
              id: "call_move_d1",
              name: "move",
              args: { x: 310, y: 360, intent: "Hover toolbar on Display 1" },
            },
          ],
        };
      },
      // Turn 2: Click Display 2's thumbnail in the bottom strip (y = 940) to peek without moving cursor
      (req) => {
        expect(req.promptMetadata).toContain("AI cursor position: (310, 360)");
        return {
          interactionId: "ix_m2_2",
          calls: [
            {
              id: "prepare_peek",
              name: "move",
              args: { x: 640, y: 940, intent: "Prepare thumbnail click" },
            },
            {
              id: "call_peek_d2",
              name: "click",
              args: { x: 640, y: 940, intent: "Click Display 2 thumbnail to peek" },
            },
          ],
        };
      },
      // Turn 3: Must receive Display 2's fresh frame (displayGeneration >= 2) AND preserve cursorPosition (310, 360)
      (req) => {
        expect(req.promptMetadata).toContain("AI cursor position: (310, 360)");
        expect(req.promptMetadata).not.toContain("AI cursor position: (640, 940)");
        expect(req.promptMetadata).toContain("peeking");
        expect(req.functionResults?.at(-1)?.screenshot?.dataBase64).toBe("DISPLAY_2_PEEK_FRAME");
        return {
          interactionId: "ix_m2_3",
          calls: [
            {
              id: "call_click_d2_btn",
              name: "click",
              args: {
                x: 500,
                y: 420,
                intent: "Click Export on Display 2",
                done: true,
              },
            },
          ],
        };
      },
    ]);

    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => liveAdapter,
      cuaAdapter,
      // Deliberately short postActionFrameWaitMs (10ms) to prove CuaRunner specifically awaits newDisplayGeneration!
      cuaPostActionFrameWaitMs: 10,
      cuaFreshFrameTimeoutMs: 1500,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
      type: "session.start",
      sessionId: "sess_multidisplay_peek",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");

    const multiDisplays = [
      {
        id: 1,
        originX: 0,
        originY: 0,
        widthPoints: 1440,
        heightPoints: 900,
        scaleFactor: 2,
        thumbnailRect: { x1: 280, y1: 870, x2: 470, y2: 990 },
      },
      {
        id: 2,
        originX: 1440,
        originY: 0,
        widthPoints: 1920,
        heightPoints: 1080,
        scaleFactor: 2,
        thumbnailRect: { x1: 490, y1: 870, x2: 710, y2: 990 },
      },
    ];

    client.send({
      type: "media.frame",
      frameId: 1,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1280,
      heightPx: 932,
      jpegBase64: "DISPLAY_1_INITIAL_FRAME",
      displays: multiDisplays,
      activeDisplayId: 1,
      mouseDisplayId: 1,
      isPeekingDisplay: false,
    });
    await waitForCondition(() => liveAdapter.videoFrames.length === 1);

    liveAdapter.callbacks?.onToolCall?.([
      {
        id: "run_m2_peek",
        name: "run_desktop_automation",
        args: { goal: "Peek Display 2 and click Export", maxSteps: 5 },
      },
    ]);

    // Step 1: move on Display 1
    const moveDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "move" && m.op === "ready",
    );
    expect(moveDispatch.displayGeneration).toBe(1);
    client.send({
      type: "command.result",
      commandId: moveDispatch.commandId,
      status: "ok",
    });
    client.send({
      type: "media.frame",
      frameId: 2,
      captureNtpMs: 1100,
      displayGeneration: 1,
      widthPx: 1280,
      heightPx: 932,
      jpegBase64: "DISPLAY_1_AFTER_MOVE",
      displays: multiDisplays,
      activeDisplayId: 1,
      mouseDisplayId: 1,
      isPeekingDisplay: false,
    });

    // Step 2: click on Display 2 thumbnail (640, 940) -> client returns newDisplayGeneration: 2 FIRST,
    // then sends Display 2's fresh media.frame 40ms later (> cuaPostActionFrameWaitMs = 10ms)
    const prepare = await client.waitFor("command.dispatch", (m) => m.action.kind === "move");
    client.send({ type: "command.result", commandId: prepare.commandId, status: "ok" });
    const peekDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click" && m.op === "ready",
    );
    expect(peekDispatch.displayGeneration).toBe(1);
    client.send({
      type: "command.result",
      commandId: peekDispatch.commandId,
      status: "ok",
      detail: "Peeking display 2.",
      newDisplayGeneration: 2,
    });

    await new Promise((r) => setTimeout(r, 40));
    client.send({
      type: "media.frame",
      frameId: 3,
      captureNtpMs: 1250,
      displayGeneration: 2,
      widthPx: 1280,
      heightPx: 852,
      jpegBase64: "DISPLAY_2_PEEK_FRAME",
      displays: multiDisplays,
      activeDisplayId: 2,
      mouseDisplayId: 1,
      isPeekingDisplay: true,
    });

    // Step 3: follow-up click inside Display 2 Large View MUST be stamped with displayGeneration: 2 (NOT skipped_stale!)
    const d2ClickDispatch = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click" && m.op === "ready" && m.displayGeneration === 2,
    );
    expect(d2ClickDispatch.basisFrameId).toBe(3);
    expect(d2ClickDispatch.displayGeneration).toBe(2);
    client.send({
      type: "command.result",
      commandId: d2ClickDispatch.commandId,
      status: "ok",
    });

    await waitForCondition(() => liveAdapter.toolResponses.length === 1);
    expect(liveAdapter.toolResponses[0]?.[0]?.response).toMatchObject({
      status: "ok",
      stepsExecuted: 4,
      skippedStaleCount: 0,
    });

    await client.close();
  });

  it("falls back to CUA when Live replies verbally without tools on an action request, and supports act-while-speaking hover, early clause open, continuation steering, and voice abort", async () => {
    const liveAdapter = new MockLiveAdapter();
    const cuaGoals: string[] = [];
    let unblockFirstCua: (() => void) | null = null;

    const cuaAdapter: CuaModelAdapter = {
      modelName: "scripted-duplex-cua",
      async nextTurn(req) {
        if (req.goal) cuaGoals.push(req.goal);
        if (req.goal === "搜一下杭州天气" && !req.previousInteractionId) {
          await new Promise<void>((resolve) => {
            unblockFirstCua = resolve;
            req.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
          });
          req.abortSignal?.throwIfAborted();
        }
        if (req.goal === "长时间任务" && !req.previousInteractionId) {
          await new Promise<void>((_resolve, reject) => {
            req.abortSignal?.addEventListener(
              "abort",
              () => reject(req.abortSignal?.reason ?? new Error("aborted")),
              { once: true },
            );
          });
        }
        if (!req.previousInteractionId) {
          return {
            interactionId: `ix_${cuaGoals.length}`,
            calls: [{ id: `c_${cuaGoals.length}`, name: "click", args: { x: 880, y: 80, intent: req.goal, done: true } }],
          };
        }
        return {
          interactionId: `ix_${cuaGoals.length}_done`,
          calls: [],
          outputText: "Done",
        };
      },
    };

    gateway = createGatewayServer({
      port: 0,
      host: "127.0.0.1",
      liveFactory: () => liveAdapter,
      cuaAdapter,
      cuaPostActionFrameWaitMs: 10,
    });
    await gateway.ready;
    const port = (gateway.server.address() as AddressInfo).port;

    const client = await WsTestClient.connect(`ws://127.0.0.1:${port}/v1/session`);
    client.send({
      type: "session.start",
      sessionId: "sess_full_duplex_parity",
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 },
    });
    await client.waitFor("session.ready");
    client.send({
      type: "media.frame",
      frameId: 1,
      captureNtpMs: 1000,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      frontmostBundleId: "com.apple.Safari",
      supportsApplicationOpened: true,
      jpegBase64: "FRAME_1",
    });
    await new Promise((r) => setTimeout(r, 20));

    // 1. Missed-tool CUA fallback: Live replies verbally ("好的，已点开插件") without calling any tool -> CUA executes!
    liveAdapter.callbacks?.onTranscript?.({ role: "user", text: "点击左边侧边栏的插件", final: true });
    liveAdapter.callbacks?.onTranscript?.({ role: "assistant", text: "好的，已帮你点开插件。", final: true });
    liveAdapter.callbacks?.onInteractionStatus?.("IDLE", true);

    const fallbackClick = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click" && m.op === "ready",
    );
    client.send({ type: "command.result", commandId: fallbackClick.commandId, status: "ok", actionCompletedAtNtpMs: 1020 });
    await client.waitFor("session.status", (s) => s.interactionStatus === "IDLE");
    expect(cuaGoals).toEqual(["点击左边侧边栏的插件"]);

    // 2. Speculative pointer hover (`move`) while user is still speaking (`final: false` + `stabilizedText`):
    client.send({
      type: "media.frame",
      frameId: 2,
      captureNtpMs: 1100,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      frontmostBundleId: "com.apple.Safari",
      supportsApplicationOpened: true,
      jpegBase64: "FRAME_2",
    });
    await new Promise((r) => setTimeout(r, 15));

    liveAdapter.callbacks?.onTranscript?.({
      role: "user",
      text: "帮我点击右上角的设置按钮然后看看",
      stabilizedText: "帮我点击右上角的设置",
      final: false,
    });
    const speculativeInspect = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "inspect" && m.op === "ready",
    );
    client.send({
      type: "command.result",
      commandId: speculativeInspect.commandId,
      status: "ok",
      axControls: {
        frameId: 2,
        displayGeneration: 1,
        activeDisplayId: 1,
        lineageId: "lin_safari",
        bundleId: "com.apple.Safari",
        controls: [
          { role: "AXButton", title: "设置", enabled: true, bounds: { x1: 860, y1: 60, x2: 900, y2: 100 } },
        ],
      },
    });
    const speculativeMove = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "move" && m.op === "ready",
    );
    expect(speculativeMove.action).toEqual({ kind: "move", point: { x: 880, y: 80 } });
    client.send({ type: "command.result", commandId: speculativeMove.commandId, status: "ok", actionCompletedAtNtpMs: 1120 });

    // 3. Early leading-clause execution while speaking ("先帮我往下滚，然后...")
    client.send({
      type: "media.frame",
      frameId: 3,
      captureNtpMs: 1200,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      frontmostBundleId: "com.apple.Safari",
      supportsApplicationOpened: true,
      jpegBase64: "FRAME_3",
    });
    await new Promise((r) => setTimeout(r, 15));

    liveAdapter.callbacks?.onTranscript?.({
      role: "user",
      text: "先帮我往下滚，然后再看第一条",
      stabilizedText: "先帮我往下滚，然后",
      final: false,
    });
    const earlyScroll = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "scroll" && m.op === "ready",
    );
    client.send({ type: "command.result", commandId: earlyScroll.commandId, status: "ok", actionCompletedAtNtpMs: 1210 });
    liveAdapter.callbacks?.onInteractionStatus?.("IDLE", false);

    // 4. Additive continuation steering chains Task 2 behind Task 1 instead of superseding Task 1:
    client.send({
      type: "media.frame",
      frameId: 4,
      captureNtpMs: 1300,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      frontmostBundleId: "com.apple.Safari",
      supportsApplicationOpened: true,
      jpegBase64: "FRAME_4",
    });
    liveAdapter.callbacks?.onToolCall?.([
      { id: "steer_1", name: "run_desktop_automation", args: { goal: "搜一下杭州天气" } },
    ]);
    await waitForCondition(() => unblockFirstCua !== null);

    // User speaks an additive continuation while steer_1 is still executing:
    liveAdapter.callbacks?.onTranscript?.({
      role: "user",
      text: "然后再点一下第一个结果",
      stabilizedText: "然后再点一下",
      final: false,
    });
    liveAdapter.callbacks?.onTranscript?.({
      role: "user",
      text: "然后再点一下第一个结果",
      final: true,
    });
    liveAdapter.callbacks?.onToolCall?.([
      { id: "steer_2", name: "run_desktop_automation", args: { goal: "点击第一个结果" } },
    ]);

    // steer_2 MUST wait for steer_1 rather than aborting steer_1!
    await new Promise((r) => setTimeout(r, 30));
    expect(cuaGoals).toEqual(["点击左边侧边栏的插件", "搜一下杭州天气"]);

    unblockFirstCua!();
    const steer1Click = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click" && m.op === "ready",
    );
    client.send({ type: "command.result", commandId: steer1Click.commandId, status: "ok", actionCompletedAtNtpMs: 1320 });
    client.send({
      type: "media.frame",
      frameId: 5,
      captureNtpMs: 1330,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      frontmostBundleId: "com.apple.Safari",
      supportsApplicationOpened: true,
      jpegBase64: "FRAME_5_POST_STEER1",
    });

    const steer2Click = await client.waitFor(
      "command.dispatch",
      (m) => m.action.kind === "click" && m.op === "ready",
    );
    client.send({ type: "command.result", commandId: steer2Click.commandId, status: "ok", actionCompletedAtNtpMs: 1340 });

    await waitForCondition(() => liveAdapter.toolResponses.length === 2);
    expect(liveAdapter.toolResponses.flat().map((r) => [r.id, r.response.status])).toEqual([
      ["steer_1", "ok"],
      ["steer_2", "ok"],
    ]);

    // 5. Partial abort speech ("停一下") cancels an active CUA run immediately before sentence end!
    client.send({
      type: "media.frame",
      frameId: 6,
      captureNtpMs: 1350,
      displayGeneration: 1,
      widthPx: 1440,
      heightPx: 900,
      frontmostBundleId: "com.apple.Safari",
      supportsApplicationOpened: true,
      jpegBase64: "FRAME_6_POST_STEER2",
    });
    liveAdapter.callbacks?.onToolCall?.([
      { id: "abort_me", name: "run_desktop_automation", args: { goal: "长时间任务" } },
    ]);
    await waitForCondition(() => cuaGoals.includes("长时间任务"));
    liveAdapter.callbacks?.onTranscript?.({
      role: "user",
      text: "停一下",
      stabilizedText: "停一下",
      final: false,
    });
    await client.waitFor("session.status", (s) => s.interactionStatus === "IDLE");

    await client.close();
  });
});
