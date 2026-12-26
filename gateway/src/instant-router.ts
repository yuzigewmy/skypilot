import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { browserForBundleId, canonicalApplicationName, isKnownApplication, validateMacAppName } from "./macos-open.js";
import type { DesktopAction } from "./protocol.js";

export type InstantAction = Extract<DesktopAction, { kind: "scroll" | "hotkey" | "authorize_open" }>;

export { browserForBundleId };

function installed(name: string): boolean {
  return ["/Applications", "/System/Applications", "/System/Applications/Utilities", `${homedir()}/Applications`]
    .some(directory => existsSync(`${directory}/${name}.app`));
}

const shortcuts: [RegExp, string[], boolean?][] = [
  [/^(滚到底|scroll to bottom)$/, ["End"]],
  [/^(回到顶部|scroll to top)$/, ["Home"]],
  [/^(下一个标签页|next tab)$/, ["Command", "Shift", "]"]],
  [/^(上一个标签页|previous tab)$/, ["Command", "Shift", "["]],
  [/^(放大(一点)?|zoom in)$/, ["Command", "+"]],
  [/^(缩小(一点)?|zoom out)$/, ["Command", "-"]],
  [/^(实际大小|reset zoom)$/, ["Command", "0"]],
  [/^(刷新|reload)$/, ["Command", "R"], true],
  [/^(后退|go back)$/, ["Command", "["], true],
  [/^(前进|go forward)$/, ["Command", "]"], true],
  [/^(新建标签页|new tab)$/, ["Command", "T"], true],
];

// Only explicit user instructions naming a field and literal text qualify for a missing-tool check.
export function isFieldEntryRequest(raw: string): boolean {
  const text = raw.trim();
  if (text.length > 64 || /[?？\r\n]|然后|随后|顺便|之后|再把|并|怎么|如何|为什么|什么|怎样|[吗呢][。！!]?$|\b(and|then|after)\b/i.test(text)) return false;
  return /^(?:请)?(?:帮我)?(?:在|往|向)[\p{L}\d ._-]*(?:输入框|搜索框|文本框|搜索栏|地址栏)(?:中|里|内)? *(?:输入|键入|填入)(?!法) *[“「"]?[\p{L}\d][\p{L}\d ._-]*[”」"]?[。！!]?$/u.test(text) ||
    /^(?:please )?(?:type|enter) [\w\p{L}][\w\p{L} .-]* (?:in|into) (?:the )?[\w\p{L} .-]*(?:field|text box|search box|search bar|address bar)[.!]?$/iu.test(text);
}

export function isFillWithoutEnter(text: string): boolean {
  return /输入|键入|填|粘贴|\b(?:type|enter|fill|paste)\s+/iu.test(text) &&
    /(?:(?:别|不要|不用|先不)\s*(?:按下?|敲)?\s*(?:回车|提交|发送|enter|return)(?:键)?|\b(?:do not|don['’]?t|without)\s+(?:(?:press(?:ing)?|hit(?:ting)?)\s+(?:enter|return)|submit(?:ting)?|send(?:ing)?))(?=$|[\s，,。.!！；;])/iu.test(text);
}

export const correction = /^(?:不对|不是这个|改成|换一?个|wrong one)\s*[，,。！!\s]+\S/iu;

export function isAbortOrCorrectionSpeech(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;
  return /^(?:停|停下|停止|停一?下|别动|别点|别操作|不要了?|不对|不是这个|算了|取消|等一?下|等等|慢着|重来|换一?个|改成)(?:[，,。！!\s]|$)/u.test(text) ||
    /(?:先别点|不要点了|点错了|停一?下|马上停止)/u.test(text) ||
    /^(?:stop|halt|wait|hold on|cancel|abort|never mind|no,? don'?t|wrong one)\b/iu.test(text);
}

export function isBareContinuation(raw: string): boolean {
  return /^(?:(?:(?:好的?|可以)[，,\s]*)?继续[吧做]?|接着|continue|resume)$/i.test(raw.trim().replace(/^[，。！？,.!\s]+|[，。！？,.!\s]+$/g, ""));
}

export function classifyTaskInterjection(raw: string): "ack" | "steer" | undefined {
  const text = raw.trim().replace(/\s*[，,。！!]\s*/gu, "");
  const context = text.replace(/(?:对{1,4}|嗯{1,4}|好|可以|行|是的|没问题|ok)的?[呀啊]?(?:继续吧?)?$/iu, "").trim();
  if (text && !context) return "ack";
  // An application qualifier must stand alone. A following command starts its own task.
  const app = /^(?:在|用)\s*(.+?)(?:里面|里|中|内|上)?$/u.exec(context)?.[1]?.trim();
  if (app && (isKnownApplication(app) || /^(?:谷歌(?:浏览器)?|浏览器|桌面|Google|GitHub|WPS(?: Office)?)$/iu.test(app))) {
    return "steer";
  }
}

export function isContinuationSpeech(raw: string): boolean {
  const text = raw.trim().replace(/^[，。！？,.!?\s]+/u, "");
  if (!text || isAbortOrCorrectionSpeech(text) || isBareContinuation(text)) return false;
  return /^(?:继续|然后|接着|随后|之后|再帮我|再去|再点|再把|再搜|再打开|顺便|另外|还有|并且|接着再)/u.test(text) ||
    /^(?:continue|and then|then|after that|next|also)\b/iu.test(text);
}

// A new destination alone (e.g. create a blank document and type a literal) is ordinary automation.
export function isDocumentRequest(raw: string): boolean {
  const text = raw.trim().replace(/[“「"][^”」"]*[”」"]/gu, "…");
  // Require creation or movement into a new document. “更新文档” edits an existing one.
  const target = /(?:(?:新建|创建|另建)(?:一?[份个])?新?|(?:入|到|进|成|在|向|至|往|生成)(?:一?[份个])?新)的?\s*(?:空白)?\s*(?:word|wps)?\s*文档/iu.exec(text)
    ?? /\b(?:create|make|start|into|in|to)\s+(?:a\s+)?(?:new|blank)\s+(?:(?:blank|word|wps)\s+)*doc(?:ument)?\b/iu.exec(text);
  if (!target || isAbortOrCorrectionSpeech(text)) return false;
  if (/[?？]|怎么|如何|[吗呢么][。！!]*$|只告诉我|不要操作|(?:框|栏).{0,3}(?:输入|键入)|\bhow (?:to|do i)\b/iu.test(text)) return false;
  const before = text.slice(0, target.index);
  if (/(?:刚才|之前|已经|昨天)\s*$/u.test(before)) return false;
  if (/(?:不(?:要|用|需要)?|无需|别|禁止)(?:再|另|在[^，,。]*?[中里]|(?:把|将)[^，,。]*)?(?:写|整理|汇总|复制|放|保存)?\s*$/u.test(before) ||
      /\b(?:do not|don['’]t|never)(?:\s+(?:write|copy|put|save|turn)\b[^,.;]*)?\s*$/iu.test(before)) return false;
  // A transformation implies material. A plain write needs a separate reference to its source.
  if (/根据|基于|依据|参考|整理成|汇总[成到]|复制[到进至]|提炼|摘录|提取|总结|摘要|翻译|分析结果|解答|写(?:出|入)?答案|\b(?:based on|summari[sz]e|translat\w*|extract)\b/iu.test(text)) return true;
  const material = /从|这份|这张|这些|当前|选中|附件|桌面上|第.+项|资料|材料|记录|原文|纪要|中的|里的|\b(?:from|this|these|selected|attached)\b/iu.test(text);
  return material &&
    /写|整理|概括|汇总|复制|放进|放到|生成|\b(?:write|copy|turn|compile)\b/iu.test(text);
}

export function isDesktopActionRequest(raw: string): boolean {
  const text = raw.trim();
  if (text.length < 2 || text.length > 160 || /[\r\n]/.test(text)) return false;
  if (isAbortOrCorrectionSpeech(text)) return false;
  if (/[?？]$|(?:吗|呢|么|嘛)[。！!.]*$/u.test(text)) return false;
  if (/(?:怎么|如何|为什么|为啥|是什么|哪个是|在哪里|在哪儿|能不能告诉我|\b(?:how to|how do i|what is|why is|where is|can you explain)\b)/iu.test(text)) {
    return false;
  }
  if (/^(?:请)?(?:帮我)?(?:介绍|解释|总结|概括|分析|翻译|读一下|念一下|讲讲|说说|告诉我|看看.*有什么|看一下.*是什么|\b(?:explain|summarize|describe|translate|read aloud|what's on)\b)/iu.test(text)) {
    return false;
  }
  if (/(?:圈出|标出|框出|指出来|指给我看|用箭头|\b(?:circle|highlight|annotate|point out)\b)/iu.test(text)) {
    return false;
  }
  if (/(?:不要|别|不用|无需|禁止)\s*(?:点|点击|打开|输入|键入|填入|关闭|动|操作)/u.test(text) ||
      /\b(?:do not|don'?t|never)\s+(?:click|open|type|enter|close|press|scroll)\b/iu.test(text)) {
    return false;
  }
  // Match short spoken verbs only at the start of an instruction with a target.
  const command = text.replace(/^(?:(?:然后|接着|继续|顺便|再)[，,\s]*)?(?:请)?(?:帮我|替我|麻烦你?)?(?:再|先)?\s*/u, "")
    .replace(/[。！!.]+$/u, "");
  if (!/[，,。；;！？!?]|怎样|还是|什么|等一下|等等|了$/u.test(command) &&
      (/^点\s*(?:第|最后)\s*[\d一二三四五六七八九十]/u.test(command) ||
       /^(?:搜(?!不(?:到|出来|着)|[过了到的完狗])|切回到?(?!到))\s*[“「"]?[\p{L}\d]/u.test(command))) return true;
  return /(?:点击|点一下|点开|双击|右键|长按|按住|按下|按一下|打开|启动|关闭|关掉|退出|最小化|最大化|切换|切到|转到|前往|跳转到|访问|进入|搜索|搜一下|查一下|查找|输入|键入|填入|填写|粘贴|复制|剪切|删除|清空|选中|选择|勾选|下拉|滚动|往下|往上|向下|向上|翻页|刷新|后退|前进|新建|创建|保存|提交|发送|确认|登录|下载|上传|拖拽|拖动|拖到)/u.test(text) ||
    /\b(?:click|double[- ]click|right[- ]click|tap|press|open|launch|close|quit|switch to|go to|navigate to|visit|search|look up|type|enter|fill|paste|copy|delete|clear|select|scroll|refresh|reload|new tab|save|submit|send|drag)\b/iu.test(text);
}

const LEADING_CLAUSE_SPLIT = /^(.{2,48}?)(?:[，,。；;！!]\s*(?:然后|接着|随后|之后|再|顺便|并)?\S.*|\s*(?:然后|接着|随后|之后|再帮我|再去|再点|再搜|顺便)\S*|\s+(?:and then|then)\s+\S.*)$/iu;
const OPEN_AND_FILL = /^((?:打开 *|open +)[\p{L}\d ._-]{1,40}?)(?:\s*并(?:且)?\s*(?:在[^，,。；;！!]{1,20})?(?:输入|键入|填入|填写|填)\s*\S.*|\s+and\s+(?:type|enter|fill)\s+\S.*)$/iu;

export function extractCompletedLeadingClause(
  stabilizedText: string,
): { firstClause: string; remainder: string } | undefined {
  const trimmed = stabilizedText.trim();
  if (!trimmed || isAbortOrCorrectionSpeech(trimmed)) return undefined;
  const text = trimmed
    .replace(/^(?:先|首先)?(?:请)?(?:帮我|麻烦你?|替我)?\s*/u, "")
    .replace(/^(?:first\s+)?(?:please\s+)?/iu, "")
    .trim();
  const match = OPEN_AND_FILL.exec(text) ?? LEADING_CLAUSE_SPLIT.exec(text);
  const firstClause = match?.[1]?.trim();
  if (!firstClause) return undefined;
  const remainder = text.slice(firstClause.length).replace(/^[，,。；;！!\s]+/u, "").trim();
  return { firstClause, remainder };
}

const GENERIC_TARGET_STOPWORDS = new Set([
  "这里", "那里", "这个", "那个", "一下", "它", "看看", "屏幕", "页面", "窗口",
  "here", "there", "this", "that", "it", "screen", "window", "page",
]);

export function extractTargetLabelHint(stabilizedText: string): string | undefined {
  const text = stabilizedText.trim();
  if (!text || isAbortOrCorrectionSpeech(text) || /[?？]|怎么|如何|为什么/u.test(text)) return undefined;
  const zhMatch = /(?:点击|点一下|点开|双击|右键|移到|悬停在?)(?:一下)?\s*(?:屏幕|窗口|页面|左上角|右上角|左下角|右下角|左边|右边|顶部|底部|中间|侧边栏|工具栏|菜单栏)*(?:里|上|中|内|的)*\s*[“「"']?([\p{L}\d][\p{L}\d _-]{0,18}?)[”」"']?(?:按钮|图标|选项|菜单|标签)?(?:[，,。；;！!\s]|然后|接着|之后|$)/u.exec(text);
  const enMatch = zhMatch ? null : /\b(?:click|double[- ]click|right[- ]click|hover)(?: on)?\s+(?:the\s+)?(?:(?:top|bottom)[ -](?:left|right)\s+|left\s+|right\s+)?["']?([a-z0-9][a-z0-9 _-]{1,24}?)["']?(?:\s+(?:button|icon|tab|menu))?(?:[,.;!]|(?:\s+(?:then|and)\b)|$)/iu.exec(text);
  const candidate = (zhMatch?.[1] ?? enMatch?.[1] ?? "").trim();
  if (!candidate || GENERIC_TARGET_STOPWORDS.has(candidate.toLowerCase())) return undefined;
  return candidate;
}

export class InstantRouter {
  private last?: { action: InstantAction; at: number };

  public constructor(private readonly isInstalled = installed) {}

  public recordSuccess(action: InstantAction, at = Date.now()): void {
    this.last = { action, at };
  }

  public clearLast(): void {
    this.last = undefined;
  }

  public route(raw: string, frontmostBundleId?: string, now = Date.now()): InstantAction | undefined {
    if (raw.length > 64 || /然后|并且|顺便|再把|之后|\b(and|then|after)\b/i.test(raw)) return;
    const normalized = raw.trim().replace(/^[，。！？,.!?]+|[，。！？,.!?]+$/g, "").trim();
    const text = normalized.toLowerCase();
    if (/^(再来一次|再滚一点|again|more)$/.test(text) || isBareContinuation(text)) {
      if (!this.last || now - this.last.at > 15_000) return;
      const { action } = this.last;
      if ((text === "再滚一点" || isBareContinuation(text)) && action.kind !== "scroll") return;
      if (action.kind === "hotkey" && action.requiredBrowserBundleId &&
          action.requiredBrowserBundleId !== frontmostBundleId) return;
      return action;
    }

    const down = /^(往下滚|向下翻|scroll down|page down)$/.test(text);
    if (down || /^(往上滚|向上翻|scroll up|page up)$/.test(text)) {
      return { kind: "scroll", point: { x: 500, y: 500 }, deltaX: 0, deltaY: down ? -300 : 300 };
    }
    for (const [pattern, keys, browserOnly] of shortcuts) {
      if (!pattern.test(text)) continue;
      if (!browserOnly) return { kind: "hotkey", keys };
      if (!browserForBundleId(frontmostBundleId)) return;
      return { kind: "hotkey", keys, requiredBrowserBundleId: frontmostBundleId };
    }

    const name = /^(?:打开 *|open +)(.+)$/i.exec(normalized)?.[1];
    if (!name || name.includes(".")) return;
    let appName: string;
    try {
      appName = canonicalApplicationName(validateMacAppName(name));
    } catch {
      return;
    }
    if (isKnownApplication(appName) || this.isInstalled(appName)) return { kind: "authorize_open", appName };
  }
}
