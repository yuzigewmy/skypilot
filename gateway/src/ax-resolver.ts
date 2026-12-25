import type { RecordedFrame } from "./frame-fence.js";
import type { AXControl, AXControls, CommandResultEnvelope } from "./protocol.js";

const synonyms = [
  ["设置", "偏好设置", "settings", "preferences"],
  ["关闭", "close"], ["搜索", "search"], ["保存", "save"],
  ["取消", "cancel"], ["同意", "agree", "accept"], ["确定", "ok"],
];

function normalize(label: string): string {
  return label.normalize("NFKC").trim().toLowerCase().replace(/’/g, "'")
    .replace(/\s+/g, " ").replace(/\.+$/, "").trim();
}

// Require a complete ordered subsequence or strong adjacent-pair overlap.
function matchHan(query: string, title: string): boolean {
  if (!/^\p{Script=Han}{2,}$/u.test(query)) return false;
  let matched = 0;
  let pairs = 0;
  for (const char of title) {
    if (char === query[matched]) matched++;
  }
  if (matched === query.length) return true;
  for (let i = 1; i < query.length; i++) {
    if (title.includes(query.slice(i - 1, i + 1))) pairs++;
  }
  return pairs >= 2 && pairs >= (query.length - 1) * 0.8;
}

const negative = /[不勿别未否无莫]|拒绝|取消|禁止|放弃|跳过|忽略|\b(?:no|not|never|don'?t|without|cancel|disagree|deny|reject)\b/u;
const ordinal = /最后一?个|(?:倒数)?第([一二三四五六七八九]|[1-9]\d*)个/;

type FrameIdentity = Pick<RecordedFrame, "frameId" | "displayGeneration" | "activeDisplayId" | "frontmostBundleId" | "isPeekingDisplay">;

export class SemanticResolver {
  private snapshot?: AXControls;
  private revision = 0;

  public get currentRevision(): number { return this.revision; }

  public invalidate(): void {
    this.snapshot = undefined;
    this.revision++;
  }

  // Each inspect returns a complete local index, independent of the provider's TREE/DIFF text.
  public async inspect(request: Promise<CommandResultEnvelope>): Promise<CommandResultEnvelope> {
    this.invalidate();
    const revision = this.revision;
    const { axControls, ...result } = await request;
    if (revision === this.revision && result.status === "ok") this.snapshot = axControls;
    return result;
  }

  public current(frame: FrameIdentity | null): AXControls | undefined {
    const snapshot = this.snapshot;
    if (snapshot && (!frame || snapshot.frameId !== frame.frameId ||
        snapshot.displayGeneration !== frame.displayGeneration ||
        (frame.activeDisplayId !== undefined && snapshot.activeDisplayId !== frame.activeDisplayId) ||
        (!frame.isPeekingDisplay && frame.frontmostBundleId && snapshot.bundleId !== frame.frontmostBundleId))) {
      this.snapshot = undefined;
    }
    return this.snapshot;
  }

  public static resolve(
    description: string, controls: AXControl[], role?: string, mode: "description" | "title" = "description",
  ): AXControl | undefined {
    const label = normalize(description);
    // Recorded AX titles are literal labels. Never expand a click on 保存 to 保存并发布.
    const order = mode === "title" ? null : label.match(ordinal);
    const button = /(?:按钮|\bbutton)$/;
    const query = mode === "title" ? label : label.replace(ordinal, "").replace(button, "").trim();
    if (!query && !order) return undefined;
    const pair = query.match(/^(.+?)\s*\(([^()]+)\)$/);
    const aliases = synonyms.find(group => group.includes(query) ||
      (pair && group.includes(pair[1]!) && group.includes(pair[2]!)));
    let best = 0;
    const matches: AXControl[] = [];
    for (const control of controls) {
      if (role && role !== control.role) continue;
      if (mode === "description" && button.test(label) && !control.role.endsWith("Button")) continue;
      const title = normalize(control.title);
      const score = !query || query === title ? 3 : aliases?.includes(title) ? 2 :
        mode === "description" && !negative.test(query) && !negative.test(title) && matchHan(query, title) ? 1 : 0;
      if (!score || score < best) continue;
      if (score > best) matches.length = 0;
      best = score;
      matches.push(control);
    }
    // Disabled controls still occupy their visual position.
    if (!order) return matches.length === 1 && matches[0]?.enabled ? matches[0] : undefined;
    matches.sort((a, b) => a.bounds.y1 - b.bounds.y1 || a.bounds.x1 - b.bounds.x1);
    const digit = order[1] ?? "一";
    const index = Number(digit) || "一二三四五六七八九".indexOf(digit) + 1;
    const selected = matches.at(order[0].startsWith("第") ? index - 1 : -index);
    return selected?.enabled ? selected : undefined;
  }
}
