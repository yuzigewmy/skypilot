import { describe, expect, it, vi } from "vitest";
import { CuaRunner, type CuaFunctionCall, type CuaTurnRequest, type DesktopTaskProgress } from "../src/cua-runner.js";
import { createDocumentWork, reviseDocumentWork } from "../src/document-work.js";
import { CausalFrameFence } from "../src/frame-fence.js";
import type { DesktopAction } from "../src/protocol.js";

const goal = "打开会议记录，新建一份文档，写入两条行动项";
const first = "林青周三前交初稿。";
const second = "许宁复核，日期未定。";
const compact = "记录本：采购数量12本，小计金额96元。";
const spaced = "记录本：采购数量 12 本，小计金额 96 元。";
const notes = "决议 A：林青负责初稿，周三截止。决议 B：许宁复核，尚未定日期。";
const unrelated = "原有周报";
const open = { id: "open", name: "double_click", args: { x: 200, y: 300 } };
const create = { id: "create", name: "hotkey", args: { keys: ["Command", "N"] } };
const write = (text: string) => ({ id: "write", name: "type", args: { text, press_enter: false } });

type Fault = "drop" | "visual" | "prefix" | "late" | "noCreate" | "staleCreate" | "template" | "timeout" | "takeover" | "unreadable";

function desktop(fault?: Fault, afterOpen?: () => void, pointerAt?: number) {
  const fence = new CausalFrameFence();
  const progress: DesktopTaskProgress = { goal };
  const requests: CuaTurnRequest[] = [];
  const onOperation = vi.fn();
  const actions: DesktopAction[] = [];
  const documents = { home: "", source: notes, A: "", B: unrelated, template: "选择模板" };
  let tab: keyof typeof documents = "home";
  const apps = { source: "demo.editor", destination: "demo.editor" };
  const bundleId = () => tab === "source" ? apps.source : apps.destination;
  let insert: { id: string; ref: string; text: string; offset: number } | undefined;
  const expectedRefs: (string | undefined)[] = [];
  const navigation: { bundle?: string; mode?: string }[] = [];
  const pendingAtDispatch: boolean[] = [];
  let frameId = 0;
  let script: (CuaFunctionCall | CuaFunctionCall[])[] = [];
  let whileThinking: { at: number; run: (request: CuaTurnRequest) => void } | undefined;
  const visual: { document: { ref?: string; bodyFocused?: boolean; empty?: boolean }; drop?: boolean } = { document: {} };
  const updatePreview = vi.fn();
  const runner = new CuaRunner({
    fence, autoInspectOnStart: true, postActionFrameWaitMs: 1, freshFrameTimeoutMs: pointerAt ? 1000 : 50,
    execution: { prepareFirst: true, recoverPointer: !!pointerAt },
    adapter: {
      modelName: "script",
      async nextTurn(request) {
        requests.push(request);
        if (requests.length === pointerAt) {
          request.onStreamStart?.();
          const nack = { type: "input.nack", revision: 1, scope: "pointer", latestValidFrameId: frameId + 1,
            observedAtNtpMs: frameId * 50 + 5 } as const;
          fence.recordNack(nack);
          runner.notifyNack(nack);
          capture();
        }
        if (whileThinking?.at === requests.length) whileThinking.run(request);
        const call = script.shift();
        return { interactionId: String(requests.length), calls: call ? [call].flat() : [], outputText: call ? undefined : "完成" };
      },
    },
    callbacks: {
      updatePreview,
      async dispatchAndAwaitResult({ action, requiredBundleId, targetMode, documentCheck, onDispatched, onUncertainEffect }) {
        actions.push(action);
        const result = { type: "command.result", status: "ok", commandId: String(actions.length) } as const;
        onDispatched?.(result.commandId);
        if (action.kind === "inspect" && action.localOnly && documentCheck) {
          const document = { ref: tab, bodyFocused: tab === "A" || tab === "B" };
          if (fault === "visual") return { ...result, document: { ...document, ...visual.document } };
          if (insert && insert.id === documentCheck.writeCommandId && insert.ref === tab) {
            const added = documents[tab].slice(insert.offset);
            const writeMatch = added === insert.text ? "full" :
              added && insert.text.startsWith(added) ? "prefix" : "mismatch";
            return { ...result, document: { ...document, writeMatch,
              prefixLength: writeMatch === "prefix" ? added.length : undefined } };
          }
          return { ...result, document: { ...document, empty: !documents[tab] } };
        }
        if (action.kind === "inspect") return {
          ...result, axSnapshot: 'TREE:\nAXWindow "Editor"' + (fault !== "unreadable" && (tab === "A" || tab === "B")
            ? `\nAXTextArea "正文" value="${documents[tab]}" [focused] @(300,400)` : ""),
          axControls: { frameId, displayGeneration: 1, activeDisplayId: 1,
            bundleId: bundleId(), lineageId: "one-window", controls: [] },
        };
        if (action.kind === "double_click") {
          tab = "source";
          afterOpen?.();
        }
        if (action.kind === "hotkey" && !action.keys.includes("N")) {
          navigation.push({ bundle: requiredBundleId, mode: targetMode });
          if (targetMode === "documentNavigation" && requiredBundleId === bundleId()) tab = "source";
        }
        if (action.kind === "hotkey" && action.keys.includes("N")) {
          if (fault === "timeout") {
            onUncertainEffect?.();
            return { ...result, status: "error", detail: "Command timed out waiting for client result (5000ms)" };
          }
          if (fault === "staleCreate") {
            tab = "A";
            capture();
            return { ...result, status: "skipped_stale" };
          }
          if (fault !== "noCreate") tab = fault === "template" ? "template" : "A";
        }
        if (action.kind === "click") tab = action.point.x === 200 ? "source" : "A";
        if (action.kind === "type") {
          expectedRefs.push(documentCheck?.expectedRef);
          pendingAtDispatch.push(progress.work?.pending?.commandId === result.commandId);
          insert = { id: result.commandId, ref: tab, text: action.text, offset: documents[tab].length };
          if (fault !== "drop" && !visual.drop) documents[tab] += fault === "prefix" && !insert.offset
            ? action.text.slice(0, 2) : action.text;
          if (fault === "takeover" && !insert.offset) {
            const nack = { type: "input.nack", revision: 1, scope: "click", latestValidFrameId: frameId + 1,
              observedAtNtpMs: frameId * 50 + 5 } as const;
            fence.recordNack(nack);
            runner.notifyNack(nack);
          }
        }
        const actionCompletedAtNtpMs = frameId * 50 + 10;
        if (fault !== "late" || action.kind !== "type") capture();
        return { ...result, actionCompletedAtNtpMs };
      },
      async dispatchConfirmAndAwaitDecision() { throw new Error("Unexpected confirmation"); },
    },
  });
  function capture() {
    const frame = {
      frameId: ++frameId, captureNtpMs: frameId * 50, displayGeneration: 1, activeDisplayId: 1,
      frontmostBundleId: bundleId(), widthPx: 1440, heightPx: 900,
      jpegBase64: Buffer.from(tab + "/" + documents[tab]).toString("base64"),
    };
    fence.recordFrame(frame);
    runner.notifyFrameRecorded(frame);
  }
  capture();
  return {
    progress, requests, onOperation, actions, documents, apps, expectedRefs, pendingAtDispatch, capture, updatePreview,
    visual, navigation,
    onRequest(run: (request: CuaTurnRequest) => void, at = requests.length + 1) { whileThinking = { at, run }; },
    switchTab(next: keyof typeof documents = "B") { tab = next; capture(); },
    run(plan: (CuaFunctionCall | CuaFunctionCall[])[], maxSteps?: number) {
      script = [...plan];
      return runner.run({ goal: progress.goal, progress, maxSteps, onOperation, allowPointerRecovery: !!pointerAt });
    },
  };
}

// Legacy action-level success is not document delivery. Compare these gaps with the work-mode path.
describe("document delivery baseline without a work context", () => {
  it("keeps the rest of the goal pending after only opening the source", async () => {
    const d = desktop();
    const result = await d.run([open]);
    expect(d.requests.at(-1)?.functionResults?.[0]?.screenshot?.dataBase64)
      .toBe(Buffer.from("source/" + notes).toString("base64"));
    expect(d.actions.filter(a => a.kind !== "inspect")).toMatchObject([{ kind: "double_click" }]);
    expect(d.documents.A).toBe("");
    expect(result.status).toBe("ok");
    expect(d.progress.completed).toBe(false);
    expect(result.receipt?.kind).toBe("paused");
  });

  it("distinguishes a successful keyboard receipt from actual text", async () => {
    const d = desktop("drop");
    const result = await d.run([open, create, write(first + second)]);
    expect(d.actions.filter(a => a.kind === "type")).toMatchObject([{ text: first + second }]);
    expect(d.documents.A).toBe("");
    expect(result.status).toBe("ok");
    expect(d.progress.completed).toBe(false);
    expect(result.receipt?.kind).toBe("paused");
  });

  it("pauses before a resumed write when the focused field changed in the same window", async () => {
    const d = desktop();
    const pause = await d.run([open, create, write(first)], 3);
    expect(pause.receipt?.kind).toBe("paused");
    d.switchTab();
    const resumed = await d.run([write(second)]);
    expect(resumed.receipt?.kind).toBe("paused");
    expect(d.documents.A).toBe(first);
    expect(d.documents.B).toBe(unrelated);
    expect(d.expectedRefs).toEqual(["A"]);
  });

  it("does not replay an ordinary edit when the original field cannot be read back", async () => {
    const d = desktop("unreadable");
    await d.run([open, create, write(first)], 3);
    const resumed = await d.run([write(first)]);
    expect(resumed.receipt?.kind).toBe("paused");
    expect(d.documents.A).toBe(first);
    expect(d.expectedRefs).toEqual([undefined]);
  });

  it.each(["before", "during"])("pauses an ordinary edit on a same-title tab switch %s the resumed decision", async when => {
    const d = desktop();
    d.progress.goal = "输入第一项，然后输入第二项";
    await d.run([open, create, write(first)], 3);
    d.documents.B = first;
    if (when === "before") d.switchTab("B");
    else d.onRequest(() => d.switchTab("B"));
    const resumed = await d.run([write(second)]);
    expect(d.documents.B).toBe(first);
    expect(d.documents.A).toBe(first);
    expect(resumed.receipt?.kind).toBe("paused");
    expect(d.expectedRefs).toEqual(["A"]);
    expect(d.actions.filter(a => a.kind === "type")).toHaveLength(1);
  });

  it("resumes in the original tab without duplicating or changing unrelated text", async () => {
    const d = desktop();
    await d.run([open, create, write(first)], 3);
    const result = await d.run([write(second)]);
    expect(result.status).toBe("ok");
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect(d.documents).toEqual({ home: "", source: notes, A: first + second, B: unrelated, template: "选择模板" });
  });
});

const step = (args: Record<string, unknown>) => ({ id: String(args.op), name: "work_step", args });
const materials = step({ op: "source", location: "会议记录", items: ["A", "B"], pageComplete: true, endEvidence: "全文结束" });
const deliverable = { source: "会议记录", destination: "新的行动清单" };

it("retains the current source facts, pairs local results and never counts them as desktop edits", async () => {
  const d = desktop();
  d.progress.work = createDocumentWork(deliverable);
  const result = await d.run([open, [materials, step({ op: "read", item: "A", location: "决议", facts: "周三前交稿" })]]);
  const last = d.requests.at(-1)!;
  expect(last.workContext).toContain("周三前交稿");
  expect(last.workContext).toContain(goal);
  expect(last.workContext).not.toContain("commandId");
  expect(last.functionResults?.map(f => f.callId)).toEqual(["source", "read"]);
  expect(d.progress.work.source.ref).toBe("source");
  expect(result.stepsExecuted).toBe(1);
});

it("verifies the overall goal without using document probes when no deliverable was supplied", async () => {
  const d = desktop();
  await d.run([open]);
  expect(d.requests.every(r => r.workContext === undefined)).toBe(true);
  expect(d.requests.every(r => r.verifyGoal)).toBe(true);
  expect(d.expectedRefs).toEqual([]);
  expect(d.onOperation.mock.calls).toEqual([[{ stage: "model.tool", tool: "double_click" }]]);
});

it("keeps ordinary field entry on its single non-submitting turn", async () => {
  const d = desktop();
  d.switchTab("A");
  d.progress.goal = "只填上海，不敲回车";
  await d.run([{ id: "type", name: "type", args: { text: "上海", press_enter: false, done: true } }]);
  expect(d.actions.filter(a => a.kind !== "inspect")).toMatchObject([{ kind: "type", text: "上海", pressEnter: false }]);
  expect(d.requests).toHaveLength(1);
  expect(d.requests[0]?.workContext).toBeUndefined();
  expect(d.expectedRefs).toEqual([undefined]);
  expect(d.actions.some(a => a.kind === "inspect" && a.localOnly)).toBe(false);
});

it("keeps informational questions out of document mode", async () => {
  const d = desktop();
  d.progress.goal = "如何新建文档？";
  const result = await d.run([]);
  expect(result.stepsExecuted).toBe(0);
  expect(d.requests).toHaveLength(1);
  expect(d.requests[0]?.workContext).toBeUndefined();
  expect(d.actions.some(a => a.kind === "inspect" && a.localOnly)).toBe(false);
  expect(d.onOperation).not.toHaveBeenCalled();
});

it("starts the next item with the goal and a fresh frame, without orphaned tool results or the old draft", async () => {
  const work = createDocumentWork(deliverable);
  work.current = { item: "A", location: "P1", facts: "时间", draft: "第一项旧稿", offset: 0 };
  const d = desktop(undefined, () => {
    work.verified.push({ item: "A", location: "P1", evidence: "native" });
    work.current = undefined;
  });
  d.progress.work = work;
  await d.run([open]);
  expect(d.requests[0]?.workContext).toContain("第一项旧稿");
  const next = d.requests[1]!;
  expect(next.goal).toBe(goal);
  expect(next.screenshot?.dataBase64).toBe(Buffer.from("source/" + notes).toString("base64"));
  expect(next.previousInteractionId).toBeUndefined();
  expect(next.functionResults).toBeUndefined();
  expect(next.workContext).not.toContain("第一项旧稿");
  expect(JSON.parse(next.workContext!).verified).toEqual(["A"]);
});

it("replans instead of applying a provisional selection when speech finishes during model inference", async () => {
  const d = desktop();
  const work = d.progress.work = createDocumentWork(deliverable);
  work.awaitingInput = true;
  d.onRequest(() => {
    d.progress.goal = "只提取会议决议 B";
    delete work.awaitingInput;
  });
  await d.run([step({ op: "source", location: "记录", selectedIds: ["A"] })]);
  expect(work.scope.selectedIds).toBeUndefined();
  expect(d.requests[1]?.workContext).toContain(d.progress.goal);
  expect(d.requests[1]?.functionResults?.[0]?.result.status).toBe("skipped_stale");
});

function workDesktop(fault?: Fault) {
  const d = desktop(fault);
  d.progress.work = createDocumentWork(deliverable);
  return d;
}

const readItem = (item: string, facts: string) => step({ op: "read", item, facts, location: "会议记录" });
const start = [materials, readItem("A", first), step({ op: "create" }), create];
const prepare = [open, start];
const append = (text: string) => ({ id: "append", name: "type",
  args: { text, press_enter: false, clear_before_typing: false, safety_decision: { decision: "allow" }, done: true } });

const toSource = { id: "sourceTab", name: "click", args: { x: 200, y: 80 } };
const toTarget = { id: "targetTab", name: "click", args: { x: 700, y: 80 } };

it.each(["click", "batch", "scroll", "pause", "between"])("retains a created body through %s before appending", async mode => {
  const d = desktop();
  d.progress.goal = "输入第一项，然后输入第二项";
  const scroll = { id: "s", name: "scroll", args: { x: 300, y: 400, delta_y: -100 } };
  if (mode === "pause") {
    await d.run([open, create], 2);
    await d.run([write(first)], 1);
  } else if (mode === "batch") await d.run([open, create, [toTarget, write(first)]], 3);
  else if (mode === "between") await d.run([open, create, write(first), toTarget, write(second)], 5);
  else await d.run([open, create, mode === "scroll" ? scroll : toTarget, write(first)], 4);
  if (mode === "between") {
    expect(d.expectedRefs).toEqual(["A", "A"]);
    return;
  }
  d.documents.B = first;
  d.switchTab("B");
  await d.run([write(second)], 1);
  expect(d.documents.B).toBe(first);
  expect(d.documents.A).toBe(first);
  expect(d.expectedRefs).toEqual(["A"]);
});

it("does not authorize a positioned write from the identity of another focused document field", async () => {
  const d = desktop();
  await d.run([open, create, write(first), { ...write(second), args: { text: second, x: 100, y: 100 } }], 4);
  expect(d.expectedRefs).toEqual(["A"]);
  expect(d.documents.A).toBe(first);
});

it("retains the readback identity of an existing editor across a same-title tab switch", async () => {
  const d = desktop();
  d.progress.goal = "输入第一项，然后输入第二项";
  d.switchTab("A");
  await d.run([write(first)], 1);
  d.documents.B = first;
  d.switchTab("B");
  await d.run([write(second)], 1);
  expect(d.documents.B).toBe(first);
  expect(d.expectedRefs).toEqual([undefined]);
});

it("keeps ordinary input available after explicitly moving from a created document into another app", async () => {
  const d = desktop();
  d.apps.source = "demo.search";
  d.progress.goal = "新建文档输入第一项，再去搜索窗口输入第二项";
  await d.run([create, write(first), toSource, write(second)], 4);
  expect(d.expectedRefs).toEqual(["A", undefined]);
});

it.each([["Command", "Tab"], ["NextWindow"], ["Control", "Shift", "Tab"]].map(keys => ({ keys })))(
  "returnToSource checks the current window and rebinds the destination after $keys", async ({ keys }) => {
    const d = workDesktop();
    if (keys[0] !== "NextWindow") d.apps.source = "demo.reader";
    const back = { id: "return", name: "hotkey", args: { keys } };
    const plan = [...prepare, append(first), back, [readItem("B", second), toTarget], append(second)];
    await d.run(plan, plan.length);
    expect(d.navigation).toEqual([{ bundle: "demo.editor", mode: "documentNavigation" }]);
    const reads = d.requests.filter(r => r.functionResults?.[0]?.callId === "return");
    expect(reads.map(r => r.functionResults![0]!.screenshot?.dataBase64)).toEqual([Buffer.from("source/" + notes).toString("base64")]);
    expect(d.documents.source).toBe(notes);
    expect(d.documents.A).toBe(first + second);
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect(d.progress.work?.verified.map(v => v.item)).toEqual(["A", "B"]);
  },
);

describe("ordinary operation log", () => {
  it("reports rejected tools and the step limit without leaking arguments or tool names", async () => {
    const d = desktop();
    const result = await d.run([open, { name: "private tool", id: "secret", args: { text: first } }], 2);
    expect(result.receipt?.kind).toBe("paused");
    expect(d.onOperation.mock.calls.map(([event]) => event)).toEqual([
      { stage: "model.tool", tool: "double_click" },
      { stage: "model.tool", tool: "unknown" },
      { stage: "tool.skipped", reason: "invalid_tool" },
      { stage: "automation.limit", reason: "step_limit", step: 2 },
    ]);
  });

  it("identifies memory-only loops separately from model failures", async () => {
    const d = desktop();
    const result = await d.run(Array(5).fill({ name: "manage_task", id: "secret", args: { action: first } }));
    expect(result.status).toBe("error");
    expect(d.onOperation).toHaveBeenCalledWith({ stage: "tool.skipped", reason: "memory_disabled" });
    expect(d.onOperation).toHaveBeenLastCalledWith({ stage: "automation.error", reason: "memory_loop" });
    expect(JSON.stringify(d.onOperation.mock.calls)).not.toMatch(/secret|林青/);
  });

  it.each([["model_invalid_json", "model_invalid_json"], ["private error", "execution"]])(
    "distinguishes exceptions from exhausted steps (%s)", async (code, reason) => {
      const d = desktop();
      d.onRequest(() => { throw Object.assign(new Error("secret"), { code }); });
      expect((await d.run([])).status).toBe("error");
      expect(d.onOperation.mock.calls).toEqual([[{ stage: "automation.error", reason }]]);
    });
});

describe("document operation log", () => {
  it("records phase, target, focus, and model tools without document contents or IDs", async () => {
    const d = workDesktop();
    await d.run([...prepare, append(first), toSource]);
    const events = d.onOperation.mock.calls.map(([event]) => event);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "model.tool", tool: "work_step", action: "read" }),
      expect.objectContaining({ stage: "model.tool", tool: "hotkey" }),
      expect.objectContaining({ stage: "document.write", target: "destination", bodyFocused: true, step: 0 }),
      expect.objectContaining({ stage: "document.read", target: "source", bodyFocused: false, step: 1 }),
    ]));
    expect(JSON.stringify(events)).not.toMatch(/会议|决议|周三|林青|行动清单|demo.editor|"A"/);
  });

  it("distinguishes writes blocked before dispatch from an editor ignoring the text", async () => {
    const d = workDesktop("noCreate");
    await d.run([...prepare, append(first)]);
    expect(d.onOperation).toHaveBeenCalledWith(expect.objectContaining({ stage: "document.verify_create", target: "source" }));
    expect(d.onOperation).toHaveBeenCalledWith(expect.objectContaining({ stage: "tool.skipped", reason: "write_not_ready" }));
    expect(d.expectedRefs).toEqual([]);
  });

  it("does not label a blocked shortcut during write verification as pending creation", async () => {
    const d = workDesktop("drop");
    await d.run([...prepare, append(first), create]);
    expect(d.onOperation).toHaveBeenCalledWith(expect.objectContaining({ stage: "document.verify_write" }));
    expect(d.onOperation).toHaveBeenCalledWith({ stage: "tool.skipped", reason: "unsupported_action" });
  });

  it("logs a repeated click refusal without its coordinates", async () => {
    const d = workDesktop();
    const result = await d.run([open, [materials, toSource], toSource, toSource]);
    expect(result.status).toBe("error");
    expect(d.actions.filter(a => a.kind === "click")).toHaveLength(2);
    expect(d.onOperation).toHaveBeenCalledWith({ stage: "tool.skipped", reason: "repeated_click" });
  });

  it("redacts unknown tool names and work operations", async () => {
    const d = workDesktop();
    await d.run([step({ op: "private operation" }), { name: "private tool", id: "secret", args: { text: first } }]);
    expect(d.onOperation).toHaveBeenCalledWith(expect.objectContaining({ stage: "model.tool", tool: "unknown" }));
    expect(d.onOperation).toHaveBeenCalledWith({ stage: "tool.skipped", reason: "invalid_step" });
    expect(JSON.stringify(d.onOperation.mock.calls)).not.toMatch(/private|secret|林青/);
  });

  it.each([["model_invalid_tool", "model_invalid_tool"], ["private error", "execution"]])(
    "only reports known error codes (%s)", async (code, reason) => {
      const d = workDesktop();
      d.onRequest(() => { throw Object.assign(new Error("secret"), { code }); });
      expect((await d.run([])).status).toBe("error");
      expect(d.onOperation).toHaveBeenCalledWith({ stage: "document.error", reason });
      expect(JSON.stringify(d.onOperation.mock.calls)).not.toMatch(/private|secret/);
    });
});

describe("verified document delivery", () => {
  it("pauses when the model stops after only opening the source", async () => {
    const d = workDesktop();
    const result = await d.run([open]);
    expect(result.receipt?.kind).toBe("paused");
    expect(d.progress.completed).not.toBe(true);
    expect(d.documents.source).toBe(notes);
  });

  it("keeps a missing write pending despite a successful keyboard receipt and done=true", async () => {
    const d = workDesktop("drop");
    const result = await d.run([...prepare, append(first)]);
    expect(d.actions.filter(a => a.kind === "type")).toHaveLength(1);
    expect(d.documents.A).toBe("");
    expect(d.progress.work?.pending?.kind).toBe("write");
    expect(result.receipt?.kind).toBe("paused");
    expect(d.progress.completed).not.toBe(true);
  });

  it("checks both additions on the target including the final budgeted turn", async () => {
    const d = workDesktop();
    const opened = { ...open, args: { ...open.args, done: true } };
    const plan = [opened, start, append(first), toSource, [readItem("B", second), toTarget], append(second)];
    const result = await d.run(plan, plan.length);
    expect(d.documents).toEqual({ home: "", source: notes, A: first + second, B: unrelated, template: "选择模板" });
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect(d.progress.work?.verified.map(v => v.item)).toEqual(["A", "B"]);
    expect(d.requests).toHaveLength(plan.length);
    expect(d.progress.completed).toBe(true);
    expect(d.progress.work?.destination.lastWrite?.commandId).toBeDefined();
    expect(result.receipt).toEqual({ kind: "success", text: expect.stringContaining("2 项"),
      commandId: d.progress.work?.destination.lastWrite?.commandId });
  });

  it("does not write back into the source before creating the destination", async () => {
    const d = workDesktop();
    await d.run([open, [materials, readItem("A", first)], append(first)]);
    expect(d.expectedRefs).toEqual([]);
    expect(d.documents.source).toBe(notes);
  });

  it("does not stream a preview or prepare a first write into an unrelated editor tab", async () => {
    const d = workDesktop();
    d.switchTab();
    d.onRequest(request => {
      request.onStreamStart?.();
      const action = { kind: "type", text: "", clearFirst: false, pressEnter: false } as const;
      request.onToolPreview?.({ op: "begin", action, intent: "写入" });
      request.onToolPreview?.({ op: "delta", action: { ...action, text: first } });
      request.onFirstCandidate?.(append(first));
    });
    await d.run([append(first)]);
    expect(d.requests[0]?.onFirstCandidate).toBeUndefined();
    expect(d.updatePreview).not.toHaveBeenCalled();
    expect(d.expectedRefs).toEqual([]);
    expect(d.documents.B).toBe(unrelated);
  });

  it.each(["Command+V", "Delete"])("rejects %s as a substitute for checked text entry", async keys => {
    const d = workDesktop();
    await d.run([...prepare, { id: "shortcut", name: "hotkey", args: { keys } }]);
    expect(d.actions.filter(a => a.kind === "hotkey")).toEqual([{ kind: "hotkey", keys: ["Command", "N"] }]);
    expect(d.progress.work?.verified).toEqual([]);
  });

  it("binds a create marker to the following command for single-call models", async () => {
    const d = workDesktop();
    await d.run([open, ...start, append(first)]);
    expect(d.expectedRefs).toEqual(["A"]);
    expect(d.documents.A).toBe(first);
  });

  it("never adopts an existing blank tab clicked after an initial create marker", async () => {
    const d = workDesktop();
    const result = await d.run([open, [materials, readItem("A", first), step({ op: "create" }), toTarget], append(first)]);
    expect(d.actions.filter(a => a.kind === "click")).toEqual([]);
    expect(d.documents.A).toBe("");
    expect(d.progress.work?.destination.ref).toBeUndefined();
    expect(result.receipt?.kind).toBe("paused");
  });

  it.each(["noCreate", "staleCreate"] as const)("never adopts an old blank tab after %s", async fault => {
    const d = workDesktop(fault);
    const result = await d.run([...prepare, ...(fault === "noCreate" ? [toTarget] : []), append(first)]);
    expect(d.documents.A).toBe("");
    expect(d.expectedRefs).toEqual([]);
    expect(d.progress.work?.destination.ref).toBeUndefined();
    expect(result.receipt?.kind).toBe("paused");
  });

  it("allows an explicit blank-template click on the new document chooser", async () => {
    const d = workDesktop("template");
    const blank = { id: "blank", name: "click", args: { x: 500, y: 450 } };
    await d.run([...prepare, [step({ op: "create" }), blank], append(first)]);
    expect(d.expectedRefs).toEqual(["A"]);
    expect(d.documents.A).toBe(first);
    expect(d.documents.source).toBe(notes);
  });

  it("keeps a timed-out creation pending instead of issuing another Cmd+N", async () => {
    const d = workDesktop("timeout");
    await d.run([...prepare, [step({ op: "create" }), create]]);
    expect(d.actions.filter(a => a.kind === "hotkey")).toHaveLength(1);
    expect(d.progress.work?.pending?.kind).toBe("create");
    expect(d.progress.completed).not.toBe(true);
  });

  it("uses a new image after a switch instead of typing into the same batch", async () => {
    const d = workDesktop();
    await d.run([open, [...start, append(first)]]);
    expect(d.expectedRefs).toEqual([]);
    expect(d.documents.A).toBe("");
    expect(d.requests.at(-1)?.functionResults?.at(-1)?.result.status).toBe("skipped_stale");
  });

  it("never resumes writing into a different tab in the same editor", async () => {
    const d = workDesktop();
    await d.run(prepare, 2);
    expect(d.progress.work?.destination.ref).toBe("A");
    d.switchTab();
    await d.run([append(first)]);
    expect(d.documents.B).toBe(unrelated);
    expect(d.expectedRefs).toEqual([]);
  });

  it.each(["before", "during"])("checks the source ref after a same-title switch %s the resumed creation", async when => {
    const d = workDesktop();
    await d.run([open, [materials, readItem("A", first)]], 2);
    d.documents.B = notes;
    if (when === "before") d.switchTab();
    else d.onRequest(() => d.switchTab());
    const resumed = await d.run([[step({ op: "create" }), create], append(first)]);
    expect(resumed.receipt?.kind).toBe("paused");
    expect(d.progress.work?.source.ref).toBe("source");
    expect(d.actions.filter(a => a.kind === "hotkey" || a.kind === "type")).toEqual([]);
    expect(d.documents.B).toBe(notes);
  });

  it("resumeAfterUncertainWrite checks the original document after takeover, even when another tab has identical text", async () => {
    const d = workDesktop("takeover");
    await d.run([...prepare, append(first)]);
    const pending = d.progress.work?.pending;
    expect(d.progress.paused).toBe("takeover");
    expect(pending?.kind).toBe("write");
    d.documents.B = first;
    d.switchTab();
    const wrong = await d.run([append(first)]);
    expect(wrong.receipt?.kind).toBe("paused");
    expect(d.progress.work?.pending).toBe(pending);
    expect(d.progress.work?.verified).toEqual([]);
    d.switchTab("A");
    const result = await d.run([toSource, [readItem("B", second), toTarget], append(second)]);
    expect(result.receipt?.kind).toBe("success");
    expect(d.progress.work?.verified.map(v => v.item)).toEqual(["A", "B"]);
    expect(d.actions.filter(a => a.kind === "hotkey")).toHaveLength(1);
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect(d.documents.A).toBe(first + second);
    expect(d.documents.B).toBe(first);
  });

  it.each(["item", "paragraph", "prefix"])("resumes at the verified end after the editor finishes a delayed %s", async mode => {
    const d = workDesktop("prefix");
    const paragraph = first + "\n";
    const draft = mode === "paragraph" ? paragraph + second : first;
    const select = step({ ...materials.args, selectedIds: ["A"] });
    const read = step({ ...readItem("A", draft).args, draft });
    await d.run([open, [select, read, step({ op: "create" }), create], append(mode === "paragraph" ? paragraph : first)], 3);
    expect(d.progress.work?.current?.offset).toBe(2);
    d.documents.A = mode === "paragraph" ? paragraph : mode === "prefix" ? first.slice(0, 4) : first;
    d.capture();
    const resumed = await d.run([append(draft.slice(d.documents.A.length) || draft)]);
    expect(resumed.receipt?.kind).toBe("success");
    expect(d.documents.A).toBe(draft);
    expect(d.expectedRefs).toEqual(mode === "item" ? ["A"] : ["A", "A"]);
    expect(d.progress.work?.verified.map(v => v.item)).toEqual(["A"]);
  });

  it("accepts only the untyped suffix after reading back a partial insert", async () => {
    const d = workDesktop("prefix");
    await d.run([...prepare, append(first), append(first.slice(2))]);
    expect(d.documents.A).toBe(first);
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect(d.progress.work?.verified.map(v => v.item)).toEqual(["A"]);
  });

  it("splits a draft only between paragraphs and resumes at the first unwritten one", async () => {
    const d = workDesktop();
    const paragraph = "周三前交稿。\n";
    const rest = "林青负责。";
    const read = step({ ...readItem("A", first).args, draft: paragraph + rest });
    await d.run([open, [materials, read, step({ op: "create" }), create], append("周三前"), append(paragraph)], 4);
    expect(d.documents.A).toBe(paragraph);
    expect(d.progress.work?.verified).toEqual([]);
    await d.run([append(rest)]);
    expect(d.documents.A).toBe(paragraph + rest);
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect(d.progress.work?.verified.map(v => v.item)).toEqual(["A"]);
  });

  it("reconciles a late write on resume without dispatching it twice", async () => {
    const d = workDesktop("late");
    const stopped = await d.run([...prepare, append(first)], 3);
    expect(d.pendingAtDispatch).toEqual([true]);
    expect(stopped.receipt?.kind).toBe("paused");
    expect(d.progress.work?.pending?.kind).toBe("write");
    d.capture();
    await d.run([append(first)]);
    expect(d.progress.work?.verified.map(v => v.item)).toEqual(["A"]);
    expect(d.expectedRefs).toEqual(["A"]);
    expect(d.documents.A).toBe(first);
  });

  it.each(["native", "visual", "blank"])("rechecks the new document before the first write on resume (%s)", async mode => {
    const d = workDesktop(mode === "native" ? undefined : "visual");
    await d.run([...prepare, step({ op: "observe", blank: true })], 3);
    expect(d.progress.work?.destination.ref).toBe("A");
    if (mode !== "blank") d.documents.A = unrelated;
    d.capture();
    await d.run(mode === "blank" ? [step({ op: "observe", blank: true }), append(first)] : [append(first)]);
    expect(d.documents.A).toBe(mode === "blank" ? first : unrelated);
    expect(d.expectedRefs).toEqual(mode === "blank" ? ["A"] : []);
  });

  it("returns to the output after confirming a selection on the source", async () => {
    const d = workDesktop();
    await d.run([...prepare, append(first)], 3);
    reviseDocumentWork(d.progress.work!, "只做第一项");
    const select = step({ op: "source", location: "纪要", selectedIds: ["A"] });
    const result = await d.run([toSource, select, toTarget]);
    expect(result.receipt?.kind).toBe("success");
    expect(d.actions.filter(a => a.kind === "click")).toHaveLength(2);
    expect(d.documents.A).toBe(first);
  });

  it("keeps verified entries when the user narrows the first three items to one across applications", async () => {
    const d = workDesktop();
    d.apps.source = "demo.reader";
    const items = ["东区", "南区", "西区"];
    d.documents.source = "东区 18，南区 21，西区 15";
    d.progress.goal = "把统计资料整理到新文档，先做前三项";
    d.progress.work = createDocumentWork({ source: "统计资料", destination: "分区统计" });
    const inventory = step({ op: "source", location: "统计表", items, selectedIds: items });
    const read = step({ op: "read", location: "统计表", item: "东区", facts: "18" });
    await d.run([open, [inventory, read, step({ op: "create" }), create], append("东区 18")], 3);
    expect(d.progress.work.verified.map(v => v.item)).toEqual(["东区"]);
    const correction = "只做第一项";
    d.onRequest(() => {
      reviseDocumentWork(d.progress.work!, correction);
      d.progress.steering = correction;
    });
    const select = step({ ...inventory.args, selectedIds: ["东区"] });
    const resumed = await d.run([append("南区 21"), toSource, select, toTarget, append("西区 15")]);
    expect(resumed.receipt?.kind).toBe("success");
    expect(d.requests.at(-1)?.workContext).toContain("东区");
    expect(d.progress.work.scope.selectedIds).toEqual(["东区"]);
    expect(d.progress.work.verified.map(v => v.item)).toEqual(["东区"]);
    expect(d.actions.filter(a => a.kind === "hotkey")).toHaveLength(1);
    expect(d.expectedRefs).toEqual(["A"]);
    expect(d.documents.A).toBe("东区 18");
    expect(d.documents.source).toBe("东区 18，南区 21，西区 15");
  });

  it("keeps a format correction on the next meeting item after the old response and a pause", async () => {
    const d = workDesktop();
    const edit = "后面每项单独一行，再加上日期";
    await d.run([...prepare, append(first), toSource, [readItem("B", second), toTarget]], 5);
    d.onRequest(() => {
      reviseDocumentWork(d.progress.work!, edit);
      d.progress.steering = edit;
    });
    await d.run([append(second)], 2);
    expect(d.documents.A).toBe(first);
    expect(d.progress.steering).toBeUndefined();
    const revised = "\n许宁  复核  日期未定";
    const resumed = await d.run([append(revised)]);
    expect(d.requests.at(-1)?.workContext).toContain(edit);
    expect(resumed.receipt?.kind).toBe("success");
    expect(d.documents.A).toBe(first + revised);
    expect(d.documents.source).toBe(notes);
    expect(d.expectedRefs).toEqual(["A", "A"]);
  });

  it("uses the visible text of a custom editor without claiming native verification", async () => {
    const d = workDesktop("visual");
    await d.run([...prepare, step({ op: "observe", blank: true }), append(first),
      step({ op: "observe", item: "A", visibleText: first })]);
    expect(d.documents.A).toBe(first);
    expect(d.progress.work?.verified).toMatchObject([{ item: "A", evidence: "visual" }]);
  });

  const backOnTarget = [...prepare, step({ op: "observe", blank: true }), append(first),
    step({ op: "observe", item: "A", visibleText: first }), toSource, [readItem("B", second), toTarget]];

  it("prompts for the next reading on the source and checks the insertion point on return", async () => {
    const d = workDesktop("visual");
    await d.run(backOnTarget);
    const source = JSON.parse(d.requests[backOnTarget.length - 1]!.workContext!);
    expect(source.active).toBe("source");
    expect(source.next).toContain("读取B");
    const target = JSON.parse(d.requests[backOnTarget.length]!.workContext!);
    expect(target.next).toContain("visibleEnd");
  });

  it.each(["missing", "wrong", "moved"])("requires a fresh visual check of the insertion point after returning (%s)", async reason => {
    const d = workDesktop("visual");
    const check = reason === "missing" ? [] :
      [step({ op: "observe", visibleEnd: reason === "wrong" ? "别的段落" : first })];
    const result = await d.run([...backOnTarget, ...(reason === "moved" ? [[...check, toTarget]] : check), append(second)]);
    expect(d.documents.A).toBe(first);
    expect(d.expectedRefs).toEqual(["A"]);
    expect(result.receipt?.kind).toBe("paused");
    const context = JSON.parse(d.requests[backOnTarget.length]!.workContext!);
    expect(context.tail).toBeUndefined();
    expect(context.next).toContain("visibleEnd");
    expect(context.next).toContain("完整");
    expect(context.next).not.toContain(first);
  });

  it.each([[compact, spaced], [spaced, compact]] as const)(
    "distinguishes automatic spacing from actual spaces without revealing the expected text (%s)", async (text, wrong) => {
      const d = workDesktop("visual");
      const result = await d.run([...prepare, step({ op: "observe", blank: true }), append(text),
        step({ op: "observe", item: "A", visibleText: text }), toSource, [readItem("B", second), toTarget],
        [step({ op: "observe", visibleEnd: wrong }), append("错误写入")],
        [step({ op: "observe", visibleEnd: text }), append(second)],
        step({ op: "observe", item: "B", visibleText: second })]);
      expect(d.documents.A).toBe(text + second);
      expect(d.expectedRefs).toEqual(["A", "A"]);
      expect(d.requests).toHaveLength(10);
      expect(result.receipt?.kind).toBe("success");
      for (const index of [7, 8, 4]) {
        const context = d.requests[index]!.workContext!;
        expect(context).not.toContain(text);
        const { next } = JSON.parse(context);
        expect(next).toContain(index === 4 ? "visibleText" : "visibleEnd");
        expect(next).toMatch(/自动排版间距.*空格/);
        expect(next).toContain("保留实际空格和符号");
      }
    },
  );

  it("compares visible additions and the previous tail without trailing line breaks", async () => {
    const d = workDesktop("visual");
    const result = await d.run([...prepare, step({ op: "observe", blank: true }), append(first + "\n\n"),
      step({ op: "observe", item: "A", visibleText: first }), toSource, [readItem("B", second), toTarget],
      [step({ op: "observe", visibleEnd: first }), append(second)],
      step({ op: "observe", item: "B", visibleText: second })]);
    expect(d.documents.A).toBe(first + "\n\n" + second);
    expect(result.receipt?.kind).toBe("success");
  });

  it("skips remaining desktop actions once a visual observation completes the delivery", async () => {
    const d = workDesktop("visual");
    const result = await d.run([...backOnTarget, [step({ op: "observe", visibleEnd: first }), append(second)],
      [step({ op: "observe", item: "B", visibleText: second }), toSource]]);
    expect(result.receipt?.kind).toBe("success");
    expect(d.actions.filter(a => a.kind === "click")).toHaveLength(2);
  });

  it("reports limited coverage when the last entry is only visible at the edges", async () => {
    const d = workDesktop("visual");
    const result = await d.run([...backOnTarget, [step({ op: "observe", visibleEnd: first }), append(second)],
      step({ op: "observe", item: "B", visibleStart: "许宁", visibleEnd: "未定。" })]);
    expect(d.documents.A).toBe(first + second);
    expect(d.progress.completed).toBe(true);
    expect(result.receipt).toMatchObject({ kind: "info", text: expect.stringContaining("仅核对首尾") });
    expect(result.summary).toBe(result.receipt?.text);
  });
});

describe("document turn budget", () => {
  const view = { id: "view", name: "take_screenshot", args: {} };
  const views = (count: number) => Array<CuaFunctionCall>(count).fill(view);
  const readSecond = [readItem("B", second), toTarget];
  const identify = (item: string) => step({ op: "source", location: "会议记录", items: [item] });
  const deliver = (item: string) => [toSource, [readItem(item, item), toTarget], append(item)];

  function sourceItems(d: ReturnType<typeof desktop>, count: number) {
    const items = Array.from({ length: count }, (_, i) => `核对第${i + 1}条决议。`);
    d.documents.source = items.join("\n");
    d.progress.goal = `打开会议记录，新建一份文档，写入${count}条行动项`;
    return items;
  }

  function delivery(d: ReturnType<typeof desktop>, count: number) {
    const items = sourceItems(d, count);
    const all = step({ ...materials.args, items });
    const item = items[0]!;
    const plan = [open, [all, readItem(item, item), step({ op: "create" }), create],
      append(item), ...items.slice(1).flatMap(deliver)];
    return { items, plan };
  }

  it("uses a newly confirmed pair on turn 12 and a newly verified item on turn 24", async () => {
    const d = workDesktop();
    const items = sourceItems(d, 10);
    const result = await d.run([open, ...items.slice(0, -1).map(identify), step({ ...materials.args, items }),
      [step({ op: "create" }), create], ...items.flatMap(deliver)]);
    expect(d.requests).toHaveLength(42);
    expect(JSON.parse(d.requests[12]!.workContext!).created).toBe(true);
    expect(d.requests[12]?.previousInteractionId).toBe("12");
    expect(JSON.parse(d.requests[24]!.workContext!).verified).toEqual(items.slice(0, 4));
    expect(d.requests[24]?.previousInteractionId).toBeUndefined();
    expect(d.documents.A).toBe(items.join(""));
    expect(result.receipt?.kind).toBe("success");
  });

  it("stalls on repeated screenshots without reusing a verified item on resume", async () => {
    const d = workDesktop();
    await d.run([...prepare, append(first), ...views(30)]);
    expect(d.requests).toHaveLength(6);
    expect(d.progress.paused).toBe("stalled");
    await d.run(views(20));
    expect(d.requests).toHaveLength(9);
    expect(d.progress.paused).toBe("stalled");
    const result = await d.run([toSource, readSecond, append(second)]);
    expect(d.documents.A).toBe(first + second);
    expect(result.receipt?.kind).toBe("success");
  });

  it.each([[0, 1], [1, 1], [12, 12], [12.6, 13], [100, 50]])(
    "honors explicit maxSteps=%s regardless of confirmed progress", async (maxSteps, turns) => {
      const d = workDesktop();
      const { items, plan } = delivery(d, 18);
      await d.run(plan, maxSteps);
      expect(d.requests).toHaveLength(turns);
      expect(d.progress.paused).toBe("step_limit");
      expect(d.progress.work?.verified.map(v => v.item)).toEqual(items.slice(0, Math.floor(turns / 3)));
    });

  it("checks the last insertion before enforcing an explicit 50-turn cap", async () => {
    const d = workDesktop();
    const items = sourceItems(d, 17);
    const all = step({ ...materials.args, items });
    const result = await d.run([open, [all, step({ op: "create" }), create], ...items.flatMap(deliver)], 50);
    expect(d.requests).toHaveLength(50);
    expect(d.documents.A).toBe(items.slice(0, 16).join(""));
    expect(d.progress.work?.verified.map(v => v.item)).toEqual(items.slice(0, 16));
    expect(result.receipt?.kind).toBe("paused");
    expect(d.progress.paused).toBe("step_limit");
  });

  it.each([materials, readItem("A", first)])(
    "stalls on repeated $id records without counting them as desktop actions", async record => {
      const d = workDesktop();
      await d.run([open, [materials, readItem("A", first)]], 2);
      const records = await d.run(Array(16).fill(record));
      expect(d.requests).toHaveLength(5);
      expect(records.stepsExecuted).toBe(0);
      expect(d.progress.paused).toBe("stalled");
    });

  it("stalls on repeated scrolling without new source material", async () => {
    const d = workDesktop();
    await d.run([open, materials], 2);
    const repeated = await d.run(Array(16).fill([materials, { id: "scroll", name: "scroll", args: { deltaY: -300 } }]));
    expect(d.requests).toHaveLength(5);
    expect(repeated.stepsExecuted).toBe(3);
    expect(d.progress.paused).toBe("stalled");
  });

  it("does not retry an ordinary stale action beyond the last allowed turn", async () => {
    const d = desktop("staleCreate");
    const result = await d.run([create, create], 1);
    expect(result.skippedStaleCount).toBe(1);
    expect(d.requests).toHaveLength(1);
  });

  it("pauses on an empty source with a confirmed end and no remaining page", async () => {
    const d = workDesktop();
    d.documents.source = "";
    const empty = step({ ...materials.args, items: [] });
    const result = await d.run([open, [empty, step({ op: "create" }), create], ...views(20)]);
    expect(d.requests).toHaveLength(5);
    expect(result.receipt?.kind).toBe("paused");
    expect(d.progress.paused).toBe("stalled");
  });

  const beforeTail = (text: string) => [
    materials, readItem("A", text), step({ op: "create" }), create, step({ op: "observe", blank: true }),
    append(text), step({ op: "observe", item: "A", visibleText: text }), toSource, readItem("B", second), toTarget,
  ];
  const visualWrite = [...beforeTail(first), step({ op: "observe", visibleEnd: first }), append("\n" + second)];
  const observed = step({ op: "observe", item: "B", visibleText: second });
  const blockedOnTail = [...beforeTail(compact), step({ op: "observe", visibleEnd: spaced }), append("错误写入")];
  const recheck = step({ op: "observe", visibleEnd: compact });

  it("continues after correcting the tail on turn 13 following a rejected write", async () => {
    const d = workDesktop("visual");
    d.switchTab("source");
    const result = await d.run([...blockedOnTail, recheck, append("\n" + second), observed]);
    expect(d.requests).toHaveLength(15);
    expect(d.documents.A).toBe(compact + "\n" + second);
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect([...d.progress.facts!].join("\n")).not.toContain(compact);
    expect(result.receipt?.kind).toBe("success");
  });

  it("stalls after switching away and rechecking the same tail for the same item again", async () => {
    const d = workDesktop("visual");
    d.switchTab("source");
    await d.run([...blockedOnTail, recheck, toSource, toTarget, recheck, append(second)]);
    expect(d.requests).toHaveLength(16);
    expect(d.progress.paused).toBe("stalled");
    expect(d.expectedRefs).toEqual(["A"]);
  });

  it("does not count reconfirming a blank target as a verified tail", async () => {
    const d = workDesktop("visual");
    d.switchTab("source");
    const blank = step({ op: "observe", blank: true });
    await d.run([...start, blank, toSource, toTarget, view, view, blank, append(first)]);
    expect(d.requests).toHaveLength(10);
    expect(d.progress.paused).toBe("stalled");
    expect(d.expectedRefs).toEqual([]);
  });

  it.each(["wrong", "unfocused", "empty", "source", "limit"])("stops at the tail recheck on %s", async mode => {
    const d = workDesktop("visual");
    d.switchTab("source");
    d.onRequest(() => {
      if (mode === "unfocused") d.visual.document.bodyFocused = false;
      if (mode === "empty") d.visual.document.empty = true;
      if (mode === "source") d.visual.document.ref = "source";
    }, 13);
    const check = mode === "wrong" ? step({ op: "observe", visibleEnd: spaced }) : recheck;
    await d.run([...blockedOnTail, check, append(second)], mode === "limit" ? 13 : undefined);
    expect(d.requests).toHaveLength(13);
    expect(d.progress.paused).toBe(mode === "limit" ? "step_limit" : "stalled");
    expect(d.expectedRefs).toEqual(["A"]);
  });

  it("checks the changed target once after a visual write on turn 12", async () => {
    const d = workDesktop("visual");
    d.progress.goal += "，每项一行";
    d.switchTab("source");
    const result = await d.run([...visualWrite, observed]);
    expect(d.requests).toHaveLength(13);
    const writing = d.requests[11]!.workContext!;
    expect(writing).toContain('"text":"\\n本项正文"');
    expect(JSON.parse(writing).append.rule).toMatch(/type\.text.*每项一行.*上行末.*已在新行.*单独.*回车/);
    expect(d.requests.filter(r => JSON.parse(r.workContext!).append)).toEqual([d.requests[11]]);
    expect(d.actions.filter(a => a.kind === "type")).toMatchObject([
      { text: first, pressEnter: false }, { text: "\n" + second, pressEnter: false },
    ]);
    expect(d.requests[12]!.promptMetadata).toMatch(/work_step.*observe/);
    expect(d.requests[12]!.functionResults![0]!.screenshot?.dataBase64)
      .toBe(Buffer.from("A/" + first + "\n" + second).toString("base64"));
    expect(d.progress.work?.verified).toMatchObject([{ item: "A" }, { item: "B", evidence: "visual" }]);
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect(result.receipt?.kind).toBe("success");
  });

  it("finishes on turn 13 when the source page and its end were reported on item reads", async () => {
    const d = workDesktop("visual");
    d.switchTab("source");
    const inventory = step({ op: "source", location: "采购记录", items: ["item1", "item2"] });
    const page = { op: "read", page: 1, pageCount: 1, pageComplete: true };
    const notebooks = step({ ...page, item: "item1", location: "第一项", facts: "记录本，12 本，每本 8 元，小计 96 元。",
      endEvidence: "第一项：记录本 12 本，每本 8 元。" });
    const boxes = step({ ...page, item: "item2", location: "第二项", facts: "档案盒，7 个，每个 15 元，小计 105 元。",
      endEvidence: "以上均为虚构测试资料。" });
    const text = "档案盒：采购数量 7 个，小计金额 105 元。";
    const result = await d.run([inventory, notebooks, step({ op: "create" }), create, step({ op: "observe", blank: true }),
      append(spaced), step({ op: "observe", item: "item1", visibleText: spaced }), toSource, boxes, toTarget,
      step({ op: "observe", visibleEnd: spaced }), append(text), step({ op: "observe", item: "item2", visibleText: text }),
      inventory, boxes, toSource]);
    expect(d.requests).toHaveLength(13);
    const initial = JSON.parse(d.requests[2]!.workContext!).scope;
    expect(initial.pages).toEqual([1]);
    expect(initial.endEvidence).toBeUndefined();
    expect(d.progress.work?.scope).toMatchObject({ pages: [1], pageCount: 1, endEvidence: "以上均为虚构测试资料。" });
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect(result.receipt?.kind).toBe("success");
  });

  it.each(["wrong text", "wrong operation", "partial", "replay", "empty"])("ends the single visual check on %s", async mode => {
    const d = workDesktop("visual");
    d.switchTab("source");
    const check = mode === "replay" ? [append(second), create, toSource] : mode === "empty" ? []
      : mode === "partial" ? step({ op: "observe", item: "B", visibleStart: "\n许宁", visibleEnd: "未定。" })
      : [mode === "wrong operation" ? materials : step({ op: "observe", item: "B", visibleText: first }), observed];
    const result = await d.run([...visualWrite, check, observed]);
    expect(d.requests).toHaveLength(13);
    expect(d.progress.work?.pending?.kind).toBe("write");
    expect(d.actions.filter(a => a.kind !== "inspect").map(a => a.kind)).toEqual(["hotkey", "type", "click", "click", "type"]);
    expect(d.documents.A).toBe(first + "\n" + second);
    expect(result.receipt?.kind).toBe("paused");
  });

  it("retains the unresolved write and the provider error if the check fails", async () => {
    const d = workDesktop("visual");
    d.switchTab("source");
    d.onRequest(() => { throw new Error("unavailable"); }, 13);
    const result = await d.run([...visualWrite, observed]);
    expect(result).toMatchObject({ status: "error", summary: "unavailable" });
    expect(d.progress.paused).toBe("document_check");
    expect(d.progress.work?.pending?.kind).toBe("write");
    expect(d.expectedRefs).toEqual(["A", "A"]);
  });

  it("drops the rest of the check batch before continuing to another item", async () => {
    const d = workDesktop("visual");
    d.switchTab("source");
    const all = step({ ...materials.args, items: ["A", "B", "C"] });
    await d.run([all, ...visualWrite.slice(1), [observed, toSource, create, append(second)], toSource]);
    expect(d.requests).toHaveLength(15);
    expect(JSON.parse(d.requests[13]!.workContext!)).toMatchObject({ active: "destination", verified: ["A", "B"] });
    expect(JSON.parse(d.requests[14]!.workContext!).active).toBe("source");
    expect(d.actions.filter(a => a.kind === "click")).toHaveLength(3);
    expect(d.expectedRefs).toEqual(["A", "A"]);
  });

  it.each(["limit", "time", "stalled", "unfocused", "empty", "source", "unchanged"])("does not extend turn 12 on %s", async mode => {
    const d = workDesktop("visual");
    d.switchTab("source");
    d.onRequest(() => {
      if (mode === "time") d.progress.activeMs = 600_000;
      if (mode === "unfocused") d.visual.document.bodyFocused = false;
      if (mode === "empty") d.visual.document.empty = true;
      if (mode === "source") d.visual.document.ref = "source";
      if (mode === "unchanged") d.visual.drop = true;
    }, 12);
    const plan: (CuaFunctionCall | CuaFunctionCall[])[] = [...visualWrite];
    if (mode === "stalled") {
      plan.splice(0, 4, [materials, readItem("A", first)], [step({ op: "create" }), create]);
      plan.splice(9, 0, view, view);
    }
    const result = await d.run([...plan, observed], mode === "limit" ? 12 : undefined);
    expect(d.requests).toHaveLength(12);
    expect(d.progress.work?.pending?.kind).toBe("write");
    expect(result.receipt?.kind).toBe("paused");
  });

  it("honors a takeover during the visual check without retrying the write", async () => {
    const d = desktop("visual", undefined, 13);
    d.progress.work = createDocumentWork(deliverable);
    d.switchTab("source");
    const result = await d.run([...visualWrite, observed, append(second)]);
    expect(result.status).toBe("cancelled_by_user");
    expect(d.requests).toHaveLength(13);
    expect(d.expectedRefs).toEqual(["A", "A"]);
    expect(d.progress.work.pending?.kind).toBe("write");
  });

  it("pauses on an unverified write at turn 12 and never replays it on resume", async () => {
    const d = workDesktop("drop");
    const items = sourceItems(d, 9);
    const item = items[0]!;
    const result = await d.run([open, ...items.map(identify), [readItem(item, item), step({ op: "create" }), create],
      append(item), append(item)]);
    expect(d.requests).toHaveLength(12);
    expect(d.expectedRefs).toHaveLength(1);
    expect(d.progress.work?.pending).toMatchObject({ kind: "write", mismatch: true });
    expect(result.receipt?.kind).toBe("paused");
    expect(d.progress.paused).toBe("document_check");
    await d.run([append(item)]);
    expect(d.expectedRefs).toEqual(["A"]);
    expect(d.progress.work?.pending).toMatchObject({ kind: "write", mismatch: true });
  });

  it.each([4, 8, 18])("checks the last insertion without a further request for %i items", async count => {
    const d = workDesktop();
    const { items, plan } = delivery(d, count);
    const result = await d.run(plan);
    expect(d.requests).toHaveLength(count * 3);
    expect(d.documents.A).toBe(items.join(""));
    expect(d.progress.work?.verified.map(v => v.item)).toEqual(items);
    expect(d.expectedRefs).toEqual(items.map(() => "A"));
    expect(result.receipt?.kind).toBe("success");
  });

  async function interruptRead(pointerAt: number, maxSteps?: number) {
    vi.useFakeTimers();
    try {
      const d = desktop(undefined, undefined, 1 + pointerAt);
      d.progress.work = createDocumentWork(deliverable);
      const items = sourceItems(d, maxSteps ?? pointerAt);
      await d.run([open], 1);
      const reads = items.map(identify);
      reads.splice(pointerAt, 0, reads[pointerAt - 1]!);
      const run = d.run(reads, maxSteps);
      await vi.advanceTimersByTimeAsync(600);
      await run;
      expect(vi.getTimerCount()).toBe(0);
      return { d, items };
    } finally {
      vi.useRealTimers();
    }
  }

  it.each([23, 24])("counts pointer recovery against the explicit limit on turn %i", async pointerAt => {
    const { d } = await interruptRead(pointerAt, 24);
    expect(d.requests).toHaveLength(1 + 24);
    expect(d.requests.at(-1)?.regroundAfterPointer).toEqual(pointerAt === 23 ? { goal: d.progress.goal } : undefined);
    expect(d.progress.paused).toBe(pointerAt === 23 ? "step_limit" : "takeover");
  });

  it.each([11, 12, 13, 49, 50, 51])("recovers a read on turn %i without a default cap", async pointerAt => {
    const { d, items } = await interruptRead(pointerAt);
    expect(d.requests).toHaveLength(1 + pointerAt + 2);
    expect(d.requests.at(-2)?.regroundAfterPointer).toEqual({ goal: d.progress.goal });
    expect(d.progress.work?.scope.items).toEqual(items);
    expect(d.progress.paused).toBe("document_check");
  });
});
