import crypto from "node:crypto";
import type { DesktopTaskProgress } from "./cua-runner.js";
import { documentShortcut } from "./document-work.js";
import { requestedItems, selectionId, selectionStates, updateSelection } from "./goal-progress.js";
import { forbidsSubmission, quotedText } from "./instant-router.js";
import type { DesktopAction, TaskView } from "./protocol.js";

export type Checkpoint = {
  taskId: number;
  revision: number;
  activity: TaskView["activity"];
  goal: {
    operation: TaskView["activity"] | "document" | "select_first" | "export";
    scope: string;
    restrictions: ("no_submit" | "no_save")[];
    total?: number;
  };
  verified: string[];
  next?: string;
  pending?: { effect: "submit" | "write" | "create" | "save" | "move" | "select" | "action"; object: string };
  wait?: { object: string; condition: "external"; timeoutMs: number };
  budget: { rounds: number; activeMs: number; limit?: number };
  queueOrder?: number;
  afterTaskId?: number;
};

export type InitialCheckpoint = Omit<Checkpoint, "taskId">;
export type ResumeDecision = "seek_target" | "inspect_pending" | "continue" | "complete";

const titles = {
  open: "打开应用", search: "查找内容", edit: "编辑内容", organize: "整理项目",
  read: "读取内容", submit: "提交内容", other: "桌面任务",
};

export function checkpointTitle(value: InitialCheckpoint): string {
  if (value.goal.operation === "document") return "整理文档";
  if (value.goal.operation === "select_first") return "选择项目";
  if (value.goal.operation === "export") return "导出文件";
  return titles[value.activity];
}

export function progressCounts(task: DesktopTaskProgress) {
  const work = task.work;
  const total = work ? work.scope.selectedIds
    ? new Set([...work.scope.selectedIds, ...work.verified.map(v => v.item)]).size
    : work.scope.endEvidence ? work.scope.items.length : undefined
    : task.scope?.total ?? requestedItems(task.goal.replace(quotedText, ""));
  const verified = work?.verified.length ?? task.scope?.keys?.filter(key => task.verifiedItems?.has(key)).length
    ?? task.verifiedItems?.size;
  return { verified, total };
}

// Item ordinals convey progress only. They never identify a target on a new screen.
export function projectCheckpoint(task: DesktopTaskProgress, activity: TaskView["activity"]): InitialCheckpoint {
  const { total, verified: count } = progressCounts(task);
  const work = task.work;
  const text = task.goal.replace(quotedText, "");
  const restrictions: Checkpoint["goal"]["restrictions"] = [];
  if (forbidsSubmission(task.goal)) restrictions.push("no_submit");
  if (/不(?:要)?保存|别保存|without saving|do not save/iu.test(text)) restrictions.push("no_save");
  const original = !task.steering && (!task.scope || task.scope.instruction === task.goal);
  const operation = work ? "document" : original && total && /^(?:请)?(?:勾选|选中|选择)前[一二两三四五六七八九十\d]+(?:个|项|行)[。！!]?$/u.test(task.goal)
    ? "select_first" : /导出|\bexport\b/iu.test(text) ? "export" : activity;
  const list = operation === "select_first" ? task.checklist : undefined;
  const verified = list ? list.keys.flatMap((key, index) => task.verifiedItems?.has(key) ? ["item:" + (index + 1)] : [])
    : Array.from({ length: count ?? 0 }, (_, i) => "item:" + (i + 1));
  const next = list ? list.keys.findIndex(key => !task.verifiedItems?.has(key)) : verified.length;
  return {
    revision: 1, activity,
    goal: { operation, scope: list?.scope ?? "reselect", restrictions, total },
    verified,
    next: total && next >= 0 && next < total ? "item:" + (next + 1) : undefined,
    budget: { rounds: task.rounds ?? task.requests ?? 0, activeMs: Math.round(task.activeMs ?? 0), limit: task.stepLimit },
  };
}

export function decideResume(value: Checkpoint, scope: string | undefined): ResumeDecision {
  if (value.goal.scope === "reselect" || scope !== value.goal.scope) return "seek_target";
  if (value.pending) return "inspect_pending";
  if (value.goal.total && value.verified.length === value.goal.total) return "complete";
  return "continue";
}

// A list can be re-identified only from its full window, ordered distinct labels and sharing scope.
// Neither the original labels nor the process-specific AX keys leave this session.
export function identifyChecklist(task: DesktopTaskProgress, snapshot: string, singleWindow?: boolean) {
  const app = task.target?.bundleId;
  const title = /^ *AXWindow "([^"\n]+)"/m.exec(snapshot)?.[1];
  const total = requestedItems(task.goal);
  if (!app || singleWindow === undefined || !title || !total || !snapshot.startsWith("TREE:") || snapshot.includes(" lines omitted)")) return;
  const states = [...selectionStates(snapshot)];
  const labels = states.map(([key]) => key.replace(/@\(\d+,\d+\)$/, ""));
  const points = states.map(([key]) => key.match(/@\(\d+,\d+\)$/)?.[0]);
  if (states.length < total || new Set(labels).size !== states.length || new Set(points).size !== states.length ||
      states.length !== snapshot.match(/^ *AXCheckBox "[^"\n]+"[^\n]*value="(?:0|1|true|false|off|on)"/gmi)?.length ||
      states.some(([key]) => !key.startsWith("AXCheckBox ") || !/@\(\d+,\d+\)$/.test(key))) return;
  const groups = snapshot.match(/^ *(?:AXGroup|AXList|AXTable|AXOutline|AXTabGroup)(?: "[^"\n]*")?/gm);
  const scope = crypto.createHash("sha256").update(JSON.stringify([singleWindow, app, title, groups, labels])).digest("hex");
  const keys = states.slice(0, total).map(([key]) => selectionId(task, key));
  const selected = keys.filter((_, index) => states[index]![1]);
  return { scope, keys, selected, points, checked: states.map(([, selected]) => selected) };
}

export function reconcileChecklist(task: DesktopTaskProgress, value?: Checkpoint): ResumeDecision {
  const list = task.checklist;
  const decision = value && decideResume(value, list?.scope);
  if (!list || decision === "seek_target" || decision === "inspect_pending" && value?.pending?.effect !== "select") return "seek_target";
  task.scope = { total: list.keys.length, keys: list.keys, instruction: task.goal };
  task.verifiedItems = new Set(list.selected);
  return updateSelection(task, list.keys.length) ? "complete" : "continue";
}

export function checklistIndex(task: DesktopTaskProgress, action: DesktopAction): number {
  if (action.kind !== "click" || !task.checklist || (action.button ?? "left") !== "left" || (action.clickCount ?? 1) !== 1) return -1;
  const point = "@(" + action.point.x + "," + action.point.y + ")";
  return task.checklist.points.indexOf(point);
}

export function checkpointEffect(task: DesktopTaskProgress, action: DesktopAction, intent = ""): Checkpoint["pending"] {
  const object = "item:" + ((progressCounts(task).verified ?? 0) + 1);
  if (task.pendingEffect?.submission) return { effect: "submit", object };
  if (action.kind === "type") return { effect: action.pressEnter ? "submit" : "write", object };
  const button = action.kind === "click" || action.kind === "double_click" ? intent : "";
  if (task.work?.pending?.kind === "create" || action.kind === "hotkey" && documentShortcut(action.keys, true) ||
      /新建|创建|\b(?:new|create)\b/iu.test(button)) {
    return { effect: "create", object: "destination" };
  }
  if (/保存|另存|\bsave\b/iu.test(button) || action.kind === "hotkey" &&
      /^(?:command|cmd|meta|⌘)\+(?:shift\+)?s$/iu.test(action.keys.join("+"))) return { effect: "save", object };
  if (action.kind === "drag" || action.kind === "hold" && action.button) return { effect: "move", object };
  if (action.kind === "click" && /勾选|选中|选择|\b(?:check|select)\b/iu.test(task.goal)) {
    const index = checklistIndex(task, action);
    return { effect: "select", object: index < 0 ? task.checklist ? "target" : object : "item:" + (index + 1) };
  }
  if (task.pendingEffect) return { effect: "action", object };
}
