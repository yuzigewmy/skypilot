import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mapCuaCallToDesktopActions } from "../src/cua-runner.js";
import { OPENAI_CUA_TOOLS, CUA_INPUT_TOOLS } from "../src/openai-cua.js";
import { ClientEnvelopeSchema, DesktopActionSchema, getActionFenceCategory, CommandDispatchSchema, CommandResultEnvelopeSchema, ServerEnvelopeSchema } from "../src/protocol.js";
import { LIVE_COPILOT_TOOLS, mapLiveToolCallToDesktopActions } from "../src/tools.js";

it("round-trips document navigation without changing the source bundle", () => {
  const dispatch = { type: "command.dispatch", commandId: "return", basisFrameId: 1, basisCaptureNtpMs: 10,
    displayGeneration: 1, op: "ready", requiredBundleId: "test.app", targetMode: "documentNavigation",
    action: { kind: "hotkey", keys: ["Command", "Tab"] } };
  expect(CommandDispatchSchema.parse(dispatch)).toEqual(dispatch);
  expect(CommandDispatchSchema.safeParse({ ...dispatch, targetMode: "unrestricted" }).success).toBe(false);
});

const point = { x: 200, y: 200 };
const points = [point, { x: 400, y: 350 }];
const rect = { x1: 100, y1: 200, x2: 700, y2: 800 };
const arc = { center: point, radius: 100, startAngleDeg: 12.5, endAngleDeg: 180 };
const selection = { kind: "ink", tool: "selection", points: [] };
const canvas = { kind: "canvas", canvasId: "board", action: "open", title: "Plans", rect };

it("keeps user references optional and independent of inspect reticles", () => {
  const result = { type: "command.result", commandId: "inspect", status: "ok" };
  for (const action of [{ kind: "inspect" }, { kind: "inspect", point }, { kind: "inspect", includeUserReference: true }]) {
    expect(DesktopActionSchema.parse(action)).toEqual(action);
  }
  for (const message of [result, { ...result, userPoint: point }]) {
    expect(CommandResultEnvelopeSchema.parse(message)).toEqual(message);
  }
  expect(CommandResultEnvelopeSchema.safeParse({ ...result, userPoint: { x: 1234, y: 5 } }).success).toBe(false);
  expect(mapCuaCallToDesktopActions("inspect", { includeUserReference: true }).actions).toEqual([{ kind: "inspect" }]);
});

it("preserves the optional input identity only between a prompt and its send error", () => {
  for (const identity of [{}, { inputId: "11111111-3333-4aaa-aaaa-222222222222" }]) {
    const prompt = { type: "input.text", text: "Summarize", ...identity };
    const failure = { type: "session.error", code: "LIVE_TEXT_SEND_FAILED", message: "failed", ...identity };
    expect(ClientEnvelopeSchema.parse(prompt)).toEqual(prompt);
    expect(ServerEnvelopeSchema.parse(failure)).toEqual(failure);
  }
});

it("keeps task receipts optional on session.status and independent of Live activity", () => {
  const idle = { type: "session.status", interactionStatus: "IDLE" };
  for (const message of [
    idle, { ...idle, interactionStatus: "IN_PROGRESS", activeTask: "Exporting PDF" },
    { ...idle, receipt: { kind: "success", text: "已填入", commandId: "cmd_45" } },
    { ...idle, interactionStatus: "IN_PROGRESS", receipt: { kind: "info", text: "已点击" } },
    { ...idle, receipt: { kind: "paused", text: "已暂停" } },
    { ...idle, receipt: { kind: "error", text: "未能打开" } },
  ]) expect(ServerEnvelopeSchema.parse(message)).toEqual(message);
  expect(ServerEnvelopeSchema.safeParse({ ...idle, receipt: { kind: "working", text: "工作中" } }).success).toBe(false);
});

describe("drawing wire parity", () => {
  it("requires explicit geometry, supports an arc and two-corner rect / fill without rect", () => {
    for (const action of [
      { kind: "shape", shape: "arc", ...arc },
      { kind: "shape", shape: "rect", points },
      { kind: "shape", shape: "fill", rect, colorHex: "#FFFFFF", fillHex: "#0077BB" },
      { kind: "shape", shape: "fill", points },
      { kind: "shape", shape: "spotlight", windowTarget: "frontmost", dimOpacity: 0.6 },
      { kind: "shape", shape: "spotlight", rect },
      canvas, { kind: "canvas_list" },
    ]) {
      expect(DesktopActionSchema.parse(action)).toEqual(action);
    }
    expect(getActionFenceCategory(DesktopActionSchema.parse(canvas))).toBe("annotation");
    expect(getActionFenceCategory(DesktopActionSchema.parse({ kind: "canvas_list" }))).toBe("exempt");
    for (const action of [
      { kind: "shape", shape: "arc", rect }, { kind: "shape", shape: "arc", ...arc, radius: 0 },
      { kind: "shape", shape: "arc", ...arc, endAngleDeg: undefined },
      { kind: "shape", shape: "rect" }, { kind: "shape", shape: "fill", points: [point, point] },
      { kind: "shape", shape: "spotlight" }, { kind: "shape", shape: "spotlight", dimOpacity: 1.1, rect },
      { ...canvas, canvasId: "" }, { ...canvas, action: "delete" },
    ]) expect(DesktopActionSchema.safeParse(action).success).toBe(false);
  });

  it("distinguishes an empty streamed begin, selection edits and marker switches from empty strokes", () => {
    const begin = { kind: "ink", tool: "pen", points: [] };
    const dispatch = {
      type: "command.dispatch", commandId: "c", basisFrameId: 1, basisCaptureNtpMs: 0,
      displayGeneration: 1, op: "begin", action: begin,
    };
    expect(CommandDispatchSchema.parse(dispatch)).toEqual(dispatch);
    expect(CommandDispatchSchema.safeParse({ ...dispatch, op: "ready" }).success).toBe(false);
    for (const action of [
      { ...begin, op: "begin" }, { ...selection, selectionEdit: "copy" },
      { ...selection, selectionEdit: "cut" }, { ...selection, selectionEdit: "paste", pasteAt: point },
      { ...begin, tool: "bg", op: "off" }, { ...begin, tool: "bg", op: "on", colorHex: "#112233" },
      { ...begin, points, tool: "pen7", speed: 10000 }, { ...begin, points, tool: "eraser", speed: 1 },
      { ...begin, tool: "text1", points: [point], text: "Hi" },
    ]) expect(DesktopActionSchema.parse(action)).toEqual(action);
    for (const action of [
      begin, selection, { ...selection, selectionEdit: "delete" }, { ...selection, selectionEdit: "copy", pasteAt: point },
      { ...selection, points, speed: 4 }, { ...selection, points, colorHex: "#000" },
      { ...selection, points, lineWidth: 2 }, { ...begin, points, speed: 0 }, { ...begin, points, speed: 10001 },
      { ...begin, selectionEdit: "copy" }, { ...begin, points, tool: "text1", text: "Hi" },
      { ...begin, points, text: "Hi" },
    ]) expect(DesktopActionSchema.safeParse(action).success).toBe(false);
  });

  it("normalizes 11 label styles and preserves background color and original wire defaults", () => {
    const label = { kind: "label", point, text: "Hello", canvasId: "board", backgroundHex: "#223344" };
    for (const style of ["largeTitle", "title1", "title2", "title3", "headline", "body",
      "callout", "subheadline", "footnote", "caption1", "caption2"]) {
      expect(DesktopActionSchema.parse({ ...label, style: style.toUpperCase() })).toEqual({ ...label, style });
    }
    const legacy = { kind: "ink", points, tool: "highlighter" };
    expect(DesktopActionSchema.parse(legacy)).toEqual(legacy);
  });

  it.each([
    ["draw_screen_annotation", { kind: "rect", rect: {} }],
    ["draw_screen_annotation", { kind: "fill", points: [{ x: 100 }, { y: 800 }] }],
    ["draw_screen_annotation", { kind: "spotlight", rect: { x1: 50 } }],
    ["draw_screen_annotation", { kind: "ink", tool: "text1", points: [{}], text: "Label" }],
    ["show_screen_label", { point, text: "Label", canvasId: 7 }],
    ["show_glass_platter", { rect, title: "Note", body: "Body", canvasId: 7 }],
    ["draw_screen_annotation", { kind: "ink", tool: "selection", points: [{ y: 100 }] }],
    ["clear_screen_annotations", { canvasId: null }],
    ["clear_screen_annotations", { canvasId: 7 }],
    ["clear_screen_annotations", { canvasId: "" }],
  ] as [string, Record<string, unknown>][])("rejects malformed drawing targets in %s (%j)", (name, args) => {
    expect(() => mapLiveToolCallToDesktopActions(name, args)).toThrow();
    const mapped = mapCuaCallToDesktopActions(name, args);
    expect(mapped.actions).toEqual([]);
    expect(mapped.unsupportedReason).toBeTruthy();
  });

  it("offers the same canvas and drawing tools to Live and both CUA providers", () => {
    const calls: [string, Record<string, unknown>, unknown][] = [
      ["canvas", { action: "open", canvasId: "board", title: "Plans", rect }, canvas],
      ["canvas_list", {}, { kind: "canvas_list" }],
      ["draw_screen_annotation", { kind: "arc", ...arc }, { kind: "shape", shape: "arc", ...arc }],
      ["draw_screen_annotation", { kind: "spotlight", windowTarget: "frontmost" },
        { kind: "shape", shape: "spotlight", windowTarget: "frontmost" }],
      ["draw_screen_annotation", { ...selection, selectionEdit: "paste", pasteAt: point, canvasId: "board" },
        { ...selection, selectionEdit: "paste", pasteAt: point, canvasId: "board" }],
      ["show_screen_label", { point, text: "Hi", backgroundHex: "#000000", style: "FOOTNOTE", canvasId: "board" },
        { kind: "label", point, text: "Hi", backgroundHex: "#000000", style: "footnote", canvasId: "board" }],
      ["show_glass_platter", { rect, title: "A", body: "B", canvasId: "board" },
        { kind: "platter", rect, title: "A", body: "B", canvasId: "board" }],
      ["clear_screen_annotations", { canvasId: "board" }, { kind: "clear_annotations", canvasId: "board" }],
    ];
    for (const tool of ["pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7", "eraser", "highlighter", "bg"]) {
      const args = { kind: "ink", tool, speed: 3, points, canvasId: "board", lineWidth: 5 };
      calls.push(["draw_screen_annotation", args, args]);
    }
    for (const [name, args, expected] of calls) {
      for (const registry of [LIVE_COPILOT_TOOLS, CUA_INPUT_TOOLS, OPENAI_CUA_TOOLS.map(t => t.function)]) {
        expect(registry.some(t => t.name === name)).toBe(true);
      }
      expect(mapLiveToolCallToDesktopActions(name, args)).toEqual([expected]);
      expect(mapCuaCallToDesktopActions(name, args).actions).toEqual([expected]);
    }
    expect(mapCuaCallToDesktopActions("draw_screen_annotation", { ...selection, points, speed: 1 })
      .unsupportedReason).toMatch(/selection/i);
    expect(OPENAI_CUA_TOOLS[0]?.function.name).toBe("click");
    expect(JSON.stringify(OPENAI_CUA_TOOLS[0]?.function.parameters)).toContain('"allow"');
  });
});

it("round trips optional document checks and readback evidence without document contents", () => {
  const inspect = { type: "command.dispatch", commandId: "inspect", basisFrameId: 12,
    basisCaptureNtpMs: 100, displayGeneration: 1, op: "ready", action: { kind: "inspect" } };
  for (const documentCheck of [{}, { expectedRef: "tab" }, { writeCommandId: "insert" }]) {
    const message = { ...inspect, documentCheck };
    expect(CommandDispatchSchema.parse(message)).toEqual(message);
  }
  expect(CommandDispatchSchema.parse(inspect)).toEqual(inspect);
  const result = { type: "command.result", commandId: "inspect", status: "ok" };
  const document = { ref: "tab", bodyFocused: true, empty: false, writeMatch: "prefix", prefixLength: 5 };
  expect(CommandResultEnvelopeSchema.parse({ ...result, document: { ...document, text: "private" } }))
    .toEqual({ ...result, document });
  expect(CommandResultEnvelopeSchema.parse(result)).toEqual(result);
});

it("statusRoundTrip preserves legacy and versioned task messages on both clients", () => {
  const messages = JSON.parse(readFileSync(new URL("./fixtures/task-status.json", import.meta.url), "utf8"));
  for (const message of messages) {
    const schema = message.type.endsWith(".control") ? ClientEnvelopeSchema : ServerEnvelopeSchema;
    expect(schema.parse(message)).toEqual(message);
  }
});
