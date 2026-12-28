import type { DesktopTaskProgress } from "./cua-runner.js";
import type { AXControl, DesktopAction, NormalizedPoint } from "./protocol.js";
import type { RecordedFrame } from "./frame-fence.js";
import { classifyTaskRefinement, extractCompletedLeadingClause, quotedText, resolveInputDisposition } from "./instant-router.js";
import { canonicalApplicationName } from "./macos-open.js";

const stepLimit = /(?:(?:最多|至多|(?:不要|不能|请勿|别|不)超过|限制在|上限(?:是|为)?)\s*(?:执行|运行|操作|进行|走)?|(?:只|仅)?(?:执行|运行|操作|进行))\s*(\d+|[一二两三四五六七八九十]+)\s*(?:轮|步)|\b(?:at most|no more than|up to|within|(?:a )?max(?:imum)?(?: of)?|limit(?:ed)? to|only)\s+(\d+)\s+(?:turns?|steps?|rounds?)\b/iu;

function count(value: string) {
  const digits = (part: string) => "零一二三四五六七八九".indexOf(part.replace("两", "二"));
  const [tens, ones] = value.split("十");
  return Number(value) || (ones !== undefined ? (tens ? digits(tens) : 1) * 10 + digits(ones) : digits(value));
}

export function taskWaitMs(goal: string): number {
  const duration = goal.match(/(?:等(?:待)?|wait(?:\s+(?:up to|for))?)\s*(\d+|[一二两三四五六七八九十]+)\s*(分钟?|秒|minutes?\b|seconds?\b)/iu);
  if (!duration) return 300_000;
  return count(duration[1]!) * (/^分|^m/i.test(duration[2]!) ? 60_000 : 1000);
}

export function executionStepLimit(goal: string): number | undefined {
  const match = goal.replace(quotedText, "").match(stepLimit);
  if (match) return count(match[1] ?? match[2]!);
}

function activeRequest(goal: string) {
  return goal.replace(stepLimit, "").trim()
    .replace(/^(?:然后|接着|随后|and then\b|then\b|next\b)[，,\s]*(?:再)?/iu, "")
    .replace(/^(?:不要|别|不用|无需|do not\b|don['’]?t\b)[^，,。；;]*[，,；;]\s*/iu, "")
    .split(/(?:不要|别再|不用|无需|(?<=[，,；;])\s*(?:先)?[不别]|\b(?:without|do not|don['’]?t)\b)/iu, 1)[0]!.replace(/[，,。;；.!\s]+$/u, "");
}

function outcomes(goal: string) {
  return activeRequest(goal).split(/\s*(?:[，,；;]|然后|接着|随后|之后|(?<!合)并且?|再(?!次)|\b(?:then|and)\b)\s*/iu).filter(Boolean);
}

// A quantity is part of the deliverable. An ordinal or an execution limit is not.
export function requestedItems(goal: string): number | undefined {
  const matches = activeRequest(goal).matchAll(/(?<!第)(?<![\d一二三四五六七八九十])(\d+|[一二两三四五六七八九十]+)\s*(?:个|项|份|张|条|行|页|封|次|files?\b|items?\b|rows?\b|options?\b)/giu);
  for (const [, value] of matches) {
    const n = count(value!);
    if (n > 1) return n;
  }
}

export function requiresGoalVerification(goal: string, openedApp?: string | true): boolean {
  const clauses = openedApp && extractCompletedLeadingClause(goal);
  if (clauses && (openedApp === true || canonicalApplicationName(clauses.firstClause.replace(/^(?:打开\s*|open\s+)/iu, "")) === openedApp)) {
    goal = clauses.remainder.replace(/^(?:然后|接着|并且?|再|and (?:then )?|then )/iu, "");
  }
  const text = activeRequest(goal.replace(quotedText, ""))
    .replace(/^(?:peek|move to|hover over) [^,]+? and (?=click\b|press\b|type\b)/iu, "");
  const steps = outcomes(text);
  if (steps.length === 2 && /输入|键入|填写?|\b(?:type|enter|fill)\b/iu.test(steps[0]!) &&
      /^(?:按下?|敲|press\s+)?(?:回车|enter|return)(?:键)?$/iu.test(steps[1]!)) return false;
  if (requestedItems(text) || steps.length > 1 || /按顺序|所有|这些|全部|每[个项条页]|逐[个一项条页]|\b(?:each|every|all)\b/iu.test(text)) return true;
  if (/^(?:(?:请)?(?:帮我)?(?:点击|点一下|双击|右键)|(?:please )?(?:(?:double|right)[ -])?click\b)/iu.test(text) &&
      !/直到|\buntil\b/iu.test(text)) return false;
  return /依次|批量|等待|直到|循环|完成|做完|分组|归类|整理|排序|排好|打包|另存为|保存为|导出|(?:玩|下|打)一?[盘局场]|找到|找出|\b(?:until|batch|afterwards|finish|complete|export)\b/iu.test(text);
}

export type RequestPlan = {
  intent: ReturnType<typeof resolveInputDisposition> | "undecided";
  goalMode: "single" | "verify" | "sustained";
  stepLimit?: number;
};

export function planRequest(raw: string, openedApp?: string | true): RequestPlan {
  const intent = resolveInputDisposition(raw);
  if (intent !== "act") return { intent, goalMode: "single" };
  const stepLimit = executionStepLimit(raw);
  const sustained = /直到|循环|每次|(?:下|玩|打)一[盘局]|\buntil\b/iu.test(raw.replace(quotedText, ""));
  const goalMode = sustained ? "sustained" : requiresGoalVerification(raw, openedApp) ? "verify" : "single";
  return { intent, goalMode, ...(stepLimit !== undefined && { stepLimit }) };
}

export function canFinishGoal(task: DesktopTaskProgress, effect: "action" | "verified" | "unknown", openedApp?: string | true): boolean {
  if (effect === "unknown" || task.remaining?.length) return false;
  if (selectionPending(task)) return false;
  return effect === "verified" || !(task.waited && task.pendingEffect) && !requiresGoalVerification(task.goal, openedApp);
}

export function goalContext(task: DesktopTaskProgress, includeGoal: boolean): string {
  return [
    includeGoal && "Full goal: " + task.goal,
    task.currentStep && task.currentStep !== task.goal && "Current step: " + task.currentStep,
    task.scope && "Updated scope: " + task.scope.instruction,
    task.lastVerified && "Last verified: " + task.lastVerified,
    !!task.remaining?.length && "Remaining: " + task.remaining.join(" / "),
    task.pendingEffect && "Confirm the previous commit using goal_step before acting. Expected: " + (task.pendingEffect.expected ?? "visible confirmation"),
    "For an external result or another participant use wait(until), then verify on the new screen.",
    "Continue to the full outcome. In goal_step quote a new visible result verbatim, never a click or a plan. Set complete only after verifying the final result.",
  ].filter(Boolean).join("\n");
}

// Only count independent controls whose state changed, never the number of issued clicks.
export function selectionStates(snapshot: string): Map<string, boolean> {
  const states = new Map<string, boolean>();
  for (const [row, label] of snapshot.matchAll(/^ *((?:AXCheckBox|AXRow|AXCell|AXRadioButton) "[^"\n]+")[^\n]*/gm)) {
    const center = row.match(/@\(\d+,\d+\)/)?.[0] ?? "";
    states.set(label! + center, /value="(?:1|true|on)"|\[selected\]/i.test(row));
  }
  return states;
}

function selectionCount(goal: string): number | undefined {
  return /勾选|点选|选中|选择|选项|\b(?:select|check|options?)\b/iu.test(goal) ? requestedItems(goal) : undefined;
}

export function isListSelection(goal: string): boolean {
  const request = goal.replace(stepLimit, "").trim().replace(/[，,。；;！!\s]+$/u, "");
  return /^(?:请)?(?:帮我)?勾选(?:待办)?(?:清单|列表)(?:里|中)?的?(?:未(?:勾选|选中|选)的)?(?:项目|选项|待办项)(?:[，,]\s*只做\s*[\d一二两三四五六七八九十]+\s*项)?$/u.test(request);
}

// A single, fully observed list supplies the missing quantity. Ignore boxes outside it.
function checklistStates(snapshot: string) {
  if (!snapshot.startsWith("TREE:") || snapshot.includes(" lines omitted)")) return;
  if (snapshot.match(/^ *AXList\b/gm)?.length !== 1) return;
  const rows = snapshot.match(/^( *)AXList\b[^\n]*((?:\n\1 +[^\n]+)+)/m)?.[2];
  if (!rows) return;
  const controls = rows.match(/^ *AXCheckBox\b[^\n]*/gm);
  if (!controls?.every(row => /value="(?:0|1|true|false|off|on)"/i.test(row))) return;
  const boxes = [...selectionStates(rows)].filter(([key]) => key.startsWith("AXCheckBox "));
  if (boxes.length === controls.length) return boxes;
}

export function observeListSelection(task: DesktopTaskProgress, snapshot: string): boolean {
  const boxes = checklistStates(snapshot);
  if (!boxes) return false;
  const keys = boxes.filter(([, checked]) => !checked).map(([key]) => selectionId(task, key));
  if (keys.length < 2) return false;
  const total = requestedScope(activeRequest(task.goal).split(/[，,]/u).at(-1)!)?.total ?? keys.length;
  task.scope = { instruction: task.goal, total, keys };
  return true;
}

export function selectionId(task: DesktopTaskProgress, key: string): string {
  return (task.target?.lineageId ?? task.target?.bundleId ?? "") + ":" + key;
}

export function verifiedSelectionCount(task: DesktopTaskProgress) {
  return task.scope?.keys?.filter(key => task.verifiedItems?.has(key)).length ?? task.verifiedItems?.size;
}

function selectionPending(task: DesktopTaskProgress): boolean {
  const total = task.scope?.keys ? task.scope.total : selectionCount(task.goal);
  return !!total && verifiedSelectionCount(task) !== (task.scope?.total ?? total);
}

export function requestedScope(input: string) {
  const change = input.split("\n").reverse().find(line => classifyTaskRefinement(line) === "scope");
  const match = change?.match(/(第|前|最后|后|item|section)?\s*([\d一二两三四五六七八九十]+(?:\s*[、,，]\s*[\d一二两三四五六七八九十]+)*)/iu);
  if (!change || !match) return;
  const numbers = match[2]!.split(/\s*[、,，]\s*/u).map(count);
  const first = match[1] === "前" || !match[1] && numbers.length === 1;
  const last = match[1] === "后" || match[1] === "最后";
  const total = first || last ? numbers[0]! : numbers.length;
  return { instruction: change, total, numbers, first, last };
}

export function recheckSelection(task: DesktopTaskProgress, snapshot: string) {
  if (task.scope?.keys && isListSelection(task.goal)) {
    const boxes = checklistStates(snapshot);
    const current = new Map(boxes?.map(([key, checked]) => [selectionId(task, key), checked]));
    if (!task.scope.keys.every(key => current.has(key))) return "changed";
    task.verifiedItems = new Set(task.scope.keys.filter(key => current.get(key)));
    return updateSelection(task, task.scope.total) ? "complete" : "continue";
  }
  const items = task.verifiedItems;
  if (!items?.size) return;
  const previous = items.size;
  for (const [key, selected] of selectionStates(snapshot)) {
    if (!selected) items.delete(selectionId(task, key));
  }
  if (items.size !== previous) updateSelection(task, task.scope?.total ?? selectionCount(task.goal)!);
}

// The user alone can narrow an established scope. Keep the original request and verified facts intact.
export function applyGoalScope(task: DesktopTaskProgress, input: string, snapshot?: string): boolean {
  const scope = requestedScope(input);
  if (!scope) return false;
  const { instruction, total, numbers, first, last } = scope;
  const observed = task.scope?.keys && isListSelection(task.goal) ? task.scope.keys : undefined;
  task.scope = { instruction, total };
  if (!snapshot || !observed && !selectionCount(task.goal)) return false;
  const keys = observed ?? [...selectionStates(snapshot).keys()].map(key => selectionId(task, key));
  if (observed && first && !instruction.includes("前")) task.scope.keys = observed;
  else task.scope.keys = first ? keys.slice(0, total) : last ? keys.slice(-total) : keys.filter((_, i) => numbers.includes(i + 1));
  return updateSelection(task, total) && !task.pendingEffect;
}

export function selectionAt(task: DesktopTaskProgress, snapshot: string, point: NormalizedPoint, control?: AXControl) {
  const match = [...selectionStates(snapshot).keys()].find(key => {
    if (!key.startsWith("AXCheckBox ")) return false;
    const center = key.match(/@\((\d+),(\d+)\)$/);
    if (!center) return false;
    const x = Number(center[1]), y = Number(center[2]);
    if (!control) return Math.abs(point.x - x) <= 1 && Math.abs(point.y - y) <= 1;
    const { x1, x2, y1, y2 } = control.bounds;
    return x >= x1 && x <= x2 && y >= y1 && y <= y2;
  });
  if (match) return selectionId(task, match);
}

export function readSelection(task: DesktopTaskProgress, before: string, after: string): boolean | undefined {
  const quantity = task.scope?.keys ? task.scope.total : selectionCount(task.goal);
  if (!quantity) return;
  const total = task.scope?.total ?? quantity;
  const prior = selectionStates(before);
  const items = task.verifiedItems ?? new Set<string>();
  let changed = false;
  for (const [key, selected] of selectionStates(after)) {
    if (prior.get(key) !== !selected) continue;
    const id = selectionId(task, key);
    if (selected && task.scope?.keys && !task.scope.keys.includes(id)) continue;
    if (selected) items.add(id);
    else items.delete(id);
    changed = true;
  }
  if (!changed) return;
  task.verifiedItems = items;
  return updateSelection(task, total);
}

export function updateSelection(task: DesktopTaskProgress, total: number): boolean {
  const count = verifiedSelectionCount(task) ?? 0;
  task.lastVerified = `已选中 ${count}/${total} 项`;
  if (count !== total) {
    task.remaining = [count < total ? `还需选中 ${total - count} 项` : "选中数量超过要求"];
    return false;
  }
  const steps = outcomes(task.goal);
  task.remaining = isListSelection(task.goal) ? [] : steps.slice(steps.findIndex(selectionCount) + 1);
  return !task.remaining.length;
}

export interface GoalObservation {
  frameId: number;
  action?: DesktopAction["kind"] | "open";
  commandId?: string;
  before?: string;
  after?: string;
  changed?: RecordedFrame["changedRect"];
  matchedLabel?: string;
}

// When the final clause names a specific visible target, a different new label cannot satisfy it.
function matchesFinalTarget(task: DesktopTaskProgress, evidence: string, action: GoalObservation["action"]): boolean {
  const steps = outcomes(task.goal);
  const last = steps.at(-1) ?? "";
  if (/滚动|向[上下]滚|\bscroll\b/iu.test(last) && action !== "scroll") return false;
  const requested = requestedItems(last);
  const total = requested && (task.scope?.total ?? requested);
  if (total && total > 1 && requestedItems(evidence) !== total) return false;
  if (/导出|\bexport\b/iu.test(last) &&
      !/已导出|导出.{0,12}(?:完成|成功)|\b(?:exported|export complete)\b|\.[a-z0-9]{2,5}\b/iu.test(evidence)) return false;
  const identified = task.lastVerified?.match(/^([^：:]+)[：:]\s*(.+)/u);
  if (identified && steps.some(step => step.includes(identified[1]!)) && !evidence.includes(identified[2]!)) return false;
  const until = last.match(/(?:直到|\buntil\b)\s*(?:出现|显示|看到)?\s*([^。.!?！？]+)/iu)?.[1];
  if (until && /[暂尚还]未|未到|未分|未完成|未就绪|等待|\b(?:not|waiting)\b/iu.test(evidence)) return false;
  if (until && /终局|胜负|\bgame over\b/iu.test(until)) {
    return /终局|对局结束|比赛结束|获胜|胜利|负于|(?<!胜)[胜负][!！。]?$|平局|和棋|\b(?:game over|won|lost|draw)\b/iu.test(evidence);
  }
  const target = until ?? last.match(/(?:查看|告诉我|找到|显示|打开|点击|搜索|选择|\b(?:show|tell me|find|open|click|search for|select)\b)\s*(.+)/iu)?.[1];
  if (!target) return true;
  const number = target.match(/\d+/)?.[0];
  if (number && !evidence.match(/\d+/g)?.includes(number)) return false;
  const owner = target.match(/^(.{2,}?)的/u)?.[1];
  if (owner && !evidence.includes(owner)) return false;
  const names = [...(owner ? target.slice(owner.length + 1) : target).matchAll(/(?=(\p{Script=Han}{2}))|\b([a-z]{2,})\b/giu)]
    .map(m => (m[1] ?? m[2]!).toLowerCase()).filter(name => !["the", "of", "一下"].includes(name));
  return !names.length || names.some(name => evidence.toLowerCase().includes(name));
}

const pastTense: Record<string, string> = {
  send: "sent", pay: "paid", submit: "submitted", delete: "deleted", publish: "published",
  overwrite: "overwritten", "commit move": "move committed",
};

export function effectKey(label: string): string {
  return pastTense[label.toLowerCase()] ?? label.replace(/^(?:已)?(发送|提交|支付|删除|覆盖|发布|走子|落子)(?:成功)?$/u, "$1");
}

function confirmedEffect(expected: string | undefined, evidence: string): boolean {
  if (/尚?未|没有|\bnot\b/iu.test(evidence)) return false;
  if (!expected) return /成功|已完成|\b(?:completed|confirmed)\b/iu.test(evidence);
  if (/^(?:发送|提交|支付|删除|覆盖|发布|走子|落子)$/u.test(expected)) {
    return evidence.includes("已" + expected) || evidence.includes(expected + "成功");
  }
  if (expected.match(/\d+/g)?.some(n => !evidence.match(/\d+/g)?.includes(n))) return false;
  const label = expected.toLowerCase();
  return evidence.toLowerCase().includes(pastTense[label] ?? label);
}

function usableResult(evidence: string): boolean {
  return !/失败|错误|断开|未成功|无法|正在|处理中|发送中|加载中|(?:成功|完成)之?后|\b(?:failed|failure|error|unavailable|loading|pending|cancelled|processing)\b/iu.test(evidence) &&
    !/^(?:倒计时|countdown|time left)?\s*\d+(?::\d+)*\s*(?:秒|s)?$/iu.test(evidence);
}

// A newly added label is a candidate for a read-only check, not a verified fact.
export function newGoalResults(task: DesktopTaskProgress, before: string, after: string, previous?: string, includeReplacements = false) {
  if (!before.startsWith("TREE:") || !after.startsWith("TREE:") || selectionPending(task)) return [];
  const controls = (tree: string) => tree.matchAll(/^ *(AX\w+) "([^"\n]+)"/gm);
  const growth = new Map<string, number>();
  for (const [, role] of controls(before)) growth.set(role!, (growth.get(role!) ?? 0) - 1);
  const current = [...controls(after)];
  for (const [, role] of current) growth.set(role!, (growth.get(role!) ?? 0) + 1);
  const visible = current.filter(m => includeReplacements || growth.get(m[1]!)! > 0).map(m => m[2]!.trim());
  const transient = /处理中|请稍候|\b(?:processing|please wait)\b|^(?:倒计时|countdown|time left)?[\p{N}\p{P}\p{Sm}\s]+(?:秒|s)?$/iu;
  return visible.filter(label => !transient.test(label) && usableResult(label) && !before.includes(label) && !previous?.includes(label));
}

export function citedGoalResult(text: string, labels: string[]): string | undefined {
  if (labels.includes(text)) return text;
  const clauses = text.split(/[，。！？；,;!?\n]|\.(?=\s|$)/u);
  const quotes = [...text.matchAll(/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|'[^']*'/gu)].map(m => m[0].slice(1, -1));
  const cited = quotes.length ? quotes : clauses.flatMap(part => part.split(/[：:|]/u)).flatMap(part => {
    const group = part.split("、").map(label => label.trim());
    return group.some(label => labels.includes(label)) ? group : [];
  });
  if (!usableResult(text) || !cited.every(label => labels.includes(label))) return;
  const denied = /未|没|不是|并非|不存在|不到|无|否认|\b(?:no|not|never|missing|wrong|without)\b|n['’]t\b/iu;
  if (clauses.some(part => {
    const rest = cited.reduce((s, label) => s.replaceAll(label, " "), part);
    return rest !== part && denied.test(rest);
  })) return;
  return cited.at(-1);
}

// AXTreePruner emits [title](url#N) for links and [title] for a URL-less AXLink.
export function visibleAXTitle(row: string): string | undefined {
  const line = row.trimStart().replace(/^\+\s*/, "");
  const title = /^AX\w+ "([^"]+)"/.exec(line)?.[1] ??
    /^AX\w+ \[(.+)\]\(url#\d+\)/.exec(line)?.[1] ??
    /^AXLink \[(.+?)\](?=$| (?:value=|\[(?:focused|selected|disabled)\]|@\(|\(actions:))/.exec(line)?.[1];
  return title?.trim();
}

// Compare whole visible labels on both frames. "尚未导出成功" must not match "导出成功" on either side.
function hasResultLabel(snapshot: string | undefined, evidence: string): boolean {
  return snapshot?.split("\n").some(row => {
    if (/^\s*- /.test(row) || !usableResult(row)) return false;
    const line = row.replace(/^TREE:\s*/, "").trim();
    return line === evidence || visibleAXTitle(line) === evidence || / value="([^"]+)"/.exec(line)?.[1]?.trim() === evidence;
  }) ?? false;
}

// AX indentation identifies the conversation containing the composer. A draft
// and a result can have the same value, so keep their roles distinct.
function submissionRows(tree: string) {
  const groups: { depth: number; title: string }[] = [];
  return tree.split("\n").filter(line => !/^\s*- /.test(line)).map(line => {
    const row = line.replace(/^(?:TREE:\s*|\+ )/, "");
    const depth = row.search(/\S/);
    while (groups.length && groups.at(-1)!.depth >= depth) groups.pop();
    const parents = groups.map(group => group.title);
    const title = visibleAXTitle(row) ?? (!row.trimStart().startsWith("AX") ? row : undefined);
    if (title && /^\s*AX(?:Group|Row|List|Cell) /.test(row)) groups.push({ title, depth });
    return { row, depth, title, parents, value: / value="([^"]+)"/.exec(row)?.[1],
      editable: /^\s*AX(?:TextArea|TextField|SearchField|ComboBox) /.test(row) };
  });
}

export function submissionState(view: GoalObservation, evidence: string, recipient?: string): "draft" | "pending" | "failed" | "sent" | "unknown" {
  if (!view.before || !view.after) return "unknown";
  const before = submissionRows(view.before);
  const after = submissionRows(view.after);
  const scope = before.findLast(r => r.editable && r.row.includes("[focused]"))?.parents ?? [];
  // A composer can be a sibling of the message list within the conversation.
  if (/^(?:编辑区|输入区|输入框|composer|message editor)$/iu.test(scope.at(-1) ?? "")) scope.pop();
  const inScope = (r: typeof after[number]) => scope.every((name, index) => r.parents[index] === name);
  // AXTreePruner can merge the body, time and delivery marker into one static label.
  const body = (title?: string) => title?.replace(/\s+(?:\d{1,2}:\d{2}\s+)?(?:已发送|发送成功|发送失败|发送中|sent|sending|send failed)$/iu, "");
  const matches = (r: typeof after[number]) => (r.title === evidence || r.value === evidence || body(r.title) === evidence) &&
    inScope(r) &&
    (!recipient || r.parents.includes(recipient) || evidence.startsWith(recipient + "：") || evidence.endsWith("给" + recipient)) &&
    !r.parents.some(p => /^(?:对方|收到的消息|incoming)$/iu.test(p));
  const output = (r: typeof after[number]) => matches(r) &&
    (r.row === evidence || /^\s*AX(?:StaticText|Row|Group|Cell) /.test(r.row));
  const seen = before.filter(output).length;
  const added = after.filter(output).slice(seen);
  const result = added.at(-1) ?? after.find(r => r.editable && matches(r));
  if (!result) return "unknown";
  let status = result.row;
  // Status may be a child or follow an intervening timestamp in the same group.
  for (const next of after.slice(after.indexOf(result) + 1)) {
    if (!inScope(next) || next.depth <= result.depth && !/^\s*AXStaticText /.test(next.row)) break;
    if (next.depth <= result.depth && !/^\d{1,2}:\d{2}$/.test(next.title ?? "")) {
      if (!output(next)) status += " " + next.row;
      break;
    }
    status += " " + next.row;
  }
  if (/(?:发送|提交|发布)失败|\b(?:failed to send|send failed|not sent)\b/iu.test(status)) return "failed";
  if (/(?:发送|提交|发布)中|\b(?:sending|pending|submitting)\b/iu.test(status)) return "pending";
  if (result.editable || /未(?:发送|提交|发布)|\b(?:unsent|not yet sent)\b/iu.test(status)) return "draft";
  return usableResult(result.row) ? "sent" : "unknown";
}

// A model may move on without citing a receipt. Only accept a new, complete status label.
export function verifyVisibleEffect(task: DesktopTaskProgress, view: GoalObservation): boolean {
  const pending = task.pendingEffect;
  const expected = pending?.expected;
  if (!expected || !view.before || !view.after) return false;
  const text = pending.submission?.text;
  if (text && verifyGoalStep(task, { evidence: text }, view)) return true;
  const key = effectKey(expected);
  return view.after.split("\n").some(row => {
    if (!/^\s*(?:\+ )?\s*AXStaticText /.test(row)) return false;
    const evidence = visibleAXTitle(row);
    return !!evidence && (effectKey(evidence) === key || effectKey(evidence) === pending.submission?.kind) &&
      verifyGoalStep(task, { evidence }, view);
  });
}

export function verifyGoalStep(task: DesktopTaskProgress, args: Record<string, unknown>, view: GoalObservation): boolean {
  const evidence = typeof args.evidence === "string" && args.evidence.trim();
  const pending = task.pendingEffect;
  if (!evidence || !pending?.submission && view.matchedLabel !== evidence && hasResultLabel(view.before, evidence)) return false;
  if (!usableResult(evidence)) return false;
  if (!task.pendingEffect && selectionPending(task)) return false;
  if (args.complete === true && !matchesFinalTarget(task, evidence, view.action)) return false;
  const changed = view.changed;
  const anchored = changed && typeof args.x === "number" && typeof args.y === "number" &&
    args.x >= changed.x1 && args.x <= changed.x2 && args.y >= changed.y1 && args.y <= changed.y2;
  if (!pending?.submission && !hasResultLabel(view.after, evidence) &&
      (view.after?.startsWith("TREE:") || view.after?.startsWith("DIFF:") || !anchored)) return false;
  if (pending) {
    if (view.commandId !== pending.commandId || view.frameId <= pending.frameId) return false;
    const submission = pending.submission;
    if (submission) {
      const english = { 发送: /\bsent\b/i, 提交: /\bsubmitted\b/i, 发布: /\bpublished\b/i }[submission.kind];
      if (evidence !== submission.text && !confirmedEffect(submission.kind, evidence) &&
          (!english.test(evidence) || /\bnot\b/i.test(evidence))) return false;
      if (submissionState(view, evidence, pending.recipient) !== "sent") return false;
    } else if (pending.recipient && !evidence.includes(pending.recipient) || !confirmedEffect(pending.expected, evidence)) return false;
    task.pendingEffect = undefined;
    task.submitted = false;
  }
  if (Array.isArray(args.remaining)) task.remaining = args.remaining.filter((item): item is string => typeof item === "string" && !!item.trim());
  task.lastVerified = pending?.submission?.text === evidence ? "已" + pending.submission.kind : evidence;
  return true;
}
