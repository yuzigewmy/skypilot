import { describe, expect, it } from "vitest";
import { CuaRunner } from "../src/cua-runner.js";
import { CausalFrameFence } from "../src/frame-fence.js";
import { SemanticResolver } from "../src/ax-resolver.js";
import { CommandResultEnvelopeSchema } from "../src/protocol.js";

const button = (title: string, x1 = 80, y1 = 40) => ({
  title, role: "AXButton", enabled: true, bounds: { x1, y1, x2: x1 + 40, y2: y1 + 30 },
});
const snapshot = {
  frameId: 42, displayGeneration: 3, activeDisplayId: 1, lineageId: "window1",
  bundleId: "test.editor", controls: [button("Save")],
};

describe("SemanticResolver", () => {
  it.each([
    ["设置", "Settings…"], ["偏好设置", "Preferences"], ["关闭", "Close"],
    ["保存（Save）", "Save"], ["设置 (Settings)", "设置"],
    ["Search", "搜索"], ["保存按钮", "Save"], ["Cancel", "取消"], ["同意", "Agree"],
    ["声音设置", "声音与触感设置"], ["自动同步设置", "自动同步设定"],
  ])("matches %s to %s and keeps its original AX label", (description, title) => {
    const control = button(title);
    expect(SemanticResolver.resolve(description, [control])).toEqual(control);
  });

  it.each([
    ["保存", "放弃保存"], ["保存", "跳过保存"], ["保存", "莫保存"], ["保存", "放弃自动保存"],
    ["保存", "不保存"], ["保存", "不要保存"], ["保存", "Don’t Save"], ["Save", "Don't Save"],
    ["保存", "Do not save"], ["保存", "取消保存"], ["同意", "我不同意"], ["同意", "Disagree"],
    ["别保存", "保存"], ["Save", "Unsaved"], ["设置", "重新设定"], ["", "Save"],
  ])("rejects %s against %s", (description, title) => {
    expect(SemanticResolver.resolve(description, [button(title)])).toBeUndefined();
  });

  it("chooses by visual order, rejects ambiguity, missing ordinals and disabled controls", () => {
    const items = [button("Save", 80, 70), button("Save", 500), button("Save"), button("不保存", 1)];
    expect(SemanticResolver.resolve("保存", items)).toBeUndefined();
    expect(SemanticResolver.resolve("第一个保存", items)).toBe(items[2]);
    expect(SemanticResolver.resolve("第二个保存按钮", items)).toBe(items[1]);
    expect(SemanticResolver.resolve("倒数第二个 Save", items)).toBe(items[1]);
    expect(SemanticResolver.resolve("最后一个", items)).toBe(items[0]);
    expect(SemanticResolver.resolve("第四个保存", items)).toBeUndefined();
    const pair = [{ ...button("Save"), enabled: false }, button("Save", 200)];
    expect(SemanticResolver.resolve("第一个保存", pair)).toBeUndefined();
    expect(SemanticResolver.resolve("第二个保存", pair)).toBe(pair[1]);
    expect(SemanticResolver.resolve("保存", pair)).toBeUndefined();
    expect(SemanticResolver.resolve("Save", [pair[0]!])).toBeUndefined();
    expect(SemanticResolver.resolve("Save", [button("Save")], "AXLink")).toBeUndefined();
  });

  it("respects an explicit button role before choosing by label or ordinal", () => {
    const field = { ...button("Search", 1), role: "AXTextField" };
    const search = button("Search", 250);
    const items = [field, search];
    expect(SemanticResolver.resolve("第一个按钮", items)).toBe(search);
    expect(SemanticResolver.resolve("搜索按钮", items)).toBe(search);
    expect(SemanticResolver.resolve("Search button", items)).toBe(search);
    expect(SemanticResolver.resolve("搜索", items)).toBeUndefined();
  });

  it("accepts a complete local snapshot only for the current app, display, and frame", async () => {
    const result = { type: "command.result", commandId: "c", status: "ok", axControls: snapshot };
    const ax = new SemanticResolver();
    await ax.inspect(Promise.resolve(CommandResultEnvelopeSchema.parse(result)));
    const frame = { frameId: 42, displayGeneration: 3, activeDisplayId: 1, frontmostBundleId: "test.editor" };
    expect(ax.current(frame)).toEqual(snapshot);
    expect(ax.current({ ...frame, frontmostBundleId: "other", isPeekingDisplay: true })).toEqual(snapshot);
    for (const change of [{ frameId: 43 }, { displayGeneration: 4 }, { activeDisplayId: 2 }, { frontmostBundleId: "other" }]) {
      await ax.inspect(Promise.resolve(CommandResultEnvelopeSchema.parse(result)));
      expect(ax.current({ ...frame, ...change })).toBeUndefined();
    }
    const invalid = { ...snapshot, controls: [button("Offscreen", 990)] };
    expect(CommandResultEnvelopeSchema.safeParse({ ...result, axControls: invalid }).success).toBe(false);
  });

  it("replaces DIFF and unchanged baselines without resurrecting a late, failed or absent snapshot", async () => {
    const ax = new SemanticResolver();
    const result = { type: "command.result", commandId: "inspect", status: "ok", axControls: snapshot } as const;
    let finish!: (value: typeof result) => void;
    const late = ax.inspect(new Promise(resolve => { finish = resolve; }));
    const fresh = { ...snapshot, lineageId: "window2", controls: [button("Cancel")] };
    await ax.inspect(Promise.resolve({ ...result, axSnapshot: "DIFF:\n...", axControls: fresh }));
    finish(result);
    await late;
    expect(ax.current(snapshot)).toEqual(fresh);
    await ax.inspect(Promise.resolve({ ...result, axSnapshot: "[unchanged]", axControls: { ...fresh, controls: [] } }));
    expect(ax.current(snapshot)?.controls).toEqual([]);
    await ax.inspect(Promise.resolve({ ...result, status: "error" }));
    expect(ax.current(snapshot)).toBeUndefined();
    await ax.inspect(Promise.resolve(result));
    await ax.inspect(Promise.resolve({ ...result, axControls: undefined }));
    expect(ax.current(snapshot)).toBeUndefined();
  });

  it.each([42, 43])("refreshes CUA bounds after an action and stamps the resolved frame %i", async frameId => {
    const fence = new CausalFrameFence();
    const frame = { frameId: 42, displayGeneration: 3, captureNtpMs: 1000, widthPx: 900, heightPx: 600, jpegBase64: "red" };
    fence.recordFrame(frame);
    const dispatched: string[] = [];
    const runner = new CuaRunner({
      fence, autoInspectOnStart: true,
      adapter: { modelName: "mock", nextTurn: async () => {
        fence.recordFrame({ ...frame, frameId });
        return { interactionId: "a", calls: [
          { id: "click", name: "click", args: { x: 56, y: 83 } },
          { id: "mark", name: "draw_screen_annotation", args: { kind: "box", targetDescription: "保存", done: true } },
        ] };
      } },
      callbacks: {
        dispatchAndAwaitResult: async ({ action, basisFrame }) => {
          dispatched.push(action.kind + "@" + basisFrame.frameId);
          const result = { type: "command.result", status: "ok", commandId: "cmd" } as const;
          return action.kind === "inspect"
            ? { ...result, axControls: { ...snapshot, frameId: basisFrame.frameId } } : result;
        },
        dispatchConfirmAndAwaitDecision: async () => "rejected",
      },
    });
    await runner.run({ goal: "mark Save", maxSteps: 1 });
    expect(dispatched).toEqual(["inspect@42", "click@42", "inspect@" + frameId, "shape@" + frameId]);
  });
});
