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

export const quotedText = /“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"]*"|(?<![a-zA-Z0-9])'[^']*'(?![a-zA-Z0-9])/gu;

const noEnter = /(?:(?:别|不要|不用|不|禁止|无需|勿)\s*(?:按下?|敲)?\s*(?:回车|enter|return)(?:键)?|\b(?:do not|don['’]?t|without)\s+(?:press(?:ing)?|hit(?:ting)?)\s+(?:enter|return))(?=$|[\s，,。.!！；;]|发送|提交)/iu;

export function forbidsSubmission(text: string): boolean {
  const instruction = text.replace(/(点击?|按下?)\s*[“「"](提交|发送|发布)[”」"]/gu, "$1$2").replace(quotedText, "内容");
  if (/(?<!不)(?:只|仅)填/u.test(instruction) && !/发送|提交|发布|发出去/iu.test(instruction) &&
      (!/回车|\benter\b/iu.test(instruction) || noEnter.test(instruction))) return true;
  return /(?:别|不要|不用|不|禁止|无需|勿)\s*(?:点击?|按下?)?\s*(?:提交|发送|发出去|发布|发(?=$|[\s，,。.!！；;]))|\b(?:do not|don['’]?t|without|never)\s+(?:submit(?:ting)?|send(?:ing)?|publish(?:ing)?)\b/iu.test(instruction);
}

export function isFillWithoutEnter(text: string, search = false): boolean {
  return !search && forbidsSubmission(text) ||
    noEnter.test(text.replace(quotedText, "内容"));
}

export const correction = /^(?:(?:不对|不是这个|改成|换一?个|wrong one)\s*[，,。！!\s]+\S|算了[，,。！!\s]+(?:换成|改成)\s*(\S.*))/iu;

export function isPauseRequest(raw: string): boolean {
  return /^(?:请?先?暂停(?:一下)?|(?:please\s+)?pause)[。！!.]?$/iu.test(raw.trim());
}

export function isAbortOrCorrectionSpeech(raw: string): boolean {
  const text = raw.trim().replace(quotedText, "内容");
  if (!text) return false;
  return /^(?:停|停下|(?:请)?停止(?:当前)?(?:操作|任务)?|停一?下|别动|别点|别操作|不要了?|不对|不是这个|算了|取消|等一?下|等等|慢着|重来|换一?个|改成)(?:[，,。！!\s]|$)/u.test(text) ||
    /(?:先别点|不要点了|点错了|(?<!暂)停一?下|马上停止)/u.test(text) ||
    /^(?:stop|halt|wait|hold on|cancel|abort|never mind|no,? don'?t|wrong one)\b/iu.test(text);
}

export function isBareContinuation(raw: string): boolean {
  return /^(?:(?:(?:好的?|可以)[，,\s]*)?继续[吧做]?|接着|continue|resume)$/i.test(raw.trim().replace(/^[，。！？,.!\s]+|[，。！？,.!\s]+$/g, ""));
}

export function classifyTaskRefinement(raw: string): "scope" | "format" | undefined {
  const text = raw.trim().replace(/[。！!.]+$/u, "");
  if (/[?？]|[吗呢么]$|怎么|如何|什么|怎样|还是|会不会|好不好|改成了|然后|打开|点击|切换到|启动|停止|取消|\b(?:open|launch|stop|click)\b/iu.test(text)) return;
  if (/^(?:改成)?只(?:做|写|整理|保留|处理|要|选|勾选)\s*(?:第|前|后|最后)?\s*[\d一二两三四五六七八九十]+(?:\s*[、，,]\s*[\d一二两三四五六七八九十]+)*\s*[个项份张条行页封次题]?(?:[，,]?\s*(?:不要|别)(?:保存|发送|提交))?$/u.test(text) ||
      /^only (?:do|include|write) (?:item|section|the |\d)/iu.test(text)) return "scope";
  if (/^(?:后面|接下来|剩下的)?按[\p{L}\d]{1,16}(?:排序?|分组|归类)(?:[，,]每项一行)?$/u.test(text) ||
      /^(?:(?:后面|接下来|剩下的)(?:每项|只要|改成|不要|只写)|再加上|格式改成|also include )\S+/iu.test(text)) return "format";
}

export type TaskChange = "refine" | "queue" | "insert" | "insertAndReturn" | "replace" | "pause" | "resume" | "stop" | "none";

const queuePrefix = /^(?:请)?(?:(?:做完|完成|等)(?:这个|这一项|当前(?:的)?任务)(?:做完|完成|结束)?|做完([\p{L}\d]*?))(?:之后|后)?[，,、\s]*再(?:做(?!完))?\s*/u;
const replacePrefix = /^(?:不要[^，,。！？]+了|算了|取消(?:这个|当前)?任务)[，,\s]*(?:改做|改成|换成)\s*/u;
const insertPrefix = /^(?:请)?先(?:做|去)?\s*/u;
const returnSuffix = /[，,、\s]*(?:然后|再)(?:回来(?:继续)?|继续(?:这个|刚才的|原来的)(?:任务)?)[。！!]*$/u;
const refinePrefix = /^(?:不对|不是这个)[，,。！!\s]+/u;

export function taskChangeGoal(raw: string, change: TaskChange): string {
  const text = raw.trim();
  switch (change) {
    case "refine": return text.replace(refinePrefix, "");
    case "queue": return text.replace(queuePrefix, "");
    case "replace": return text.replace(replacePrefix, "");
    case "insertAndReturn": return text.replace(insertPrefix, "").replace(returnSuffix, "");
    case "insert": return text.replace(insertPrefix, "");
    default: return text;
  }
}

// Only the outer instruction can change an existing desktop task.
export function classifyTaskChange(raw: string, activeGoal?: string): TaskChange {
  const text = raw.trim().replace(quotedText, "内容");
  if (isPauseRequest(text)) return "pause";
  if (isBareContinuation(text) || /^继续(?:任务)?\s*#?\d+[。！!]?$/u.test(text)) return "resume";
  if (classifyTaskRefinement(text.replace(refinePrefix, ""))) return "refine";
  if (replacePrefix.test(text) && text.replace(replacePrefix, "") && !/[?？]$/u.test(text)) return "replace";
  if (isAbortOrCorrectionSpeech(text)) return "stop";
  if (/[?？]|[吗呢][。！!]*$/u.test(text)) return "none";
  const queue = queuePrefix.exec(text);
  if (queue && text.length > queue[0].length) {
    const name = queue[1];
    if (!name || !activeGoal || activeGoal.replace(quotedText, "").split(/[，,。；;]/u).some(part => {
      const index = part.split(restriction, 1)[0]!.indexOf(name);
      return index >= 0 && !/不(?:做)?\s*$/u.test(part.slice(0, index));
    })) return "queue";
  }
  if (insertPrefix.test(text) && !/^(?:请)?先(?:别|不|暂停|停|等|确认|只|告诉我|问)/u.test(text)) {
    if (returnSuffix.test(text)) return "insertAndReturn";
    if (/^(?:请)?先做/u.test(text) || isDesktopActionRequest(text.replace(insertPrefix, ""))) return "insert";
  }
  return "none";
}

export function classifyTaskInterjection(raw: string): "ack" | "steer" | undefined {
  const text = raw.trim().replace(/\s*[，,。！!]\s*/gu, "");
  const context = text.replace(/(?:对{1,4}|嗯{1,4}|好|可以|行|是的|没问题|ok)的?[呀啊]?(?:继续吧?)?$/iu, "").trim();
  if (text && !context) return "ack";
  if (classifyTaskRefinement(raw) ||
      /^(?:[左右上下](?:边|面|侧)|[左右][上下]角|中间)的?[这那](?:个|项|条|行)$/u.test(context)) return "steer";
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

const documentGuidance = /^请?(?:教我|只?说说).*文[档稿]|文[档稿][，,\s]*(?:需要|有)(?:什么|哪些)步骤/u;

// A new destination alone (e.g. create a blank document and type a literal) is ordinary automation.
export function isDocumentRequest(raw: string): boolean {
  const text = raw.trim().replace(/[“「"][^”」"]*[”」"]/gu, "…");
  // Require creation or movement into a new document. “更新文档” edits an existing one.
  const target = /(?:(?:新建|创建|另建)(?:一?[份个])?新?|(?:入|到|进|成|在|向|至|往|生成)(?:一?[份个])?新)的?\s*(?:空白)?\s*(?:word|wps)?\s*文档/iu.exec(text)
    ?? /(?:[入进到至成](?:[\p{L}\d ._-]+[中里])?(?:一?[份个])?(?:新建|创建|另建|新)的?|(?:新建|创建|另建))(?:一?[份个])?\s*(?:空白)?\s*(?:word|wps)?\s*文[档稿]/iu.exec(text)
    ?? /\b(?:create|make|start|into|in|to)\s+(?:a\s+)?(?:new|blank)\s+(?:(?:blank|word|wps)\s+)*doc(?:ument)?\b/iu.exec(text);
  if (!target || isAbortOrCorrectionSpeech(text) || documentGuidance.test(text)) return false;
  if (/[?？]|怎么|如何|[吗呢么][。！!]*$|只告诉我|不要操作|(?:框|栏).{0,3}(?:输入|键入)|\bhow (?:to|do i)\b/iu.test(text)) return false;
  const before = text.slice(0, target.index);
  if (/(?:刚才|之前|已经|昨天)\s*$/u.test(before)) return false;
  if (/(?:不(?:要|用|需要|能|允许)?|无需|别|禁止|勿)(?:再|另|在[^，,。]*?[中里]|(?:直接)?(?:把|将)[^，,。]*)?(?:写|整理|汇总|复制|放|保存)?\s*$/u.test(before) ||
      /\b(?:do not|don['’]t|never)(?:\s+(?:write|copy|put|save|turn)\b[^,.;]*)?\s*$/iu.test(before)) return false;
  // A transformation implies material. A plain write needs a separate reference to its source.
  if (/根据|基于|依据|参考|整理成|汇总[成到]|复制[到进至]|提炼|摘录|提取|总结|摘要|翻译|分析结果|解答|写(?:出|入)?答案|\b(?:based on|summari[sz]e|translat\w*|extract)\b/iu.test(text)) return true;
  const material = /从|这份|这张|这些|当前|选中|附件|桌面上|第.+项|资料|材料|记录|原文|纪要|中的|里的|\b(?:from|this|these|selected|attached)\b/iu.test(text);
  return material &&
    /写|整理|概括|汇总|复制|放进|放到|生成|\b(?:write|copy|turn|compile)\b/iu.test(text);
}

const delegation = /^(?:(?:能不能|可不可以|能否|能|可以)?(?:帮我|替我|给我)|麻烦你?(?:帮我)?|(?:can|could|would|will) you (?:please )?(?:help me )?)/iu;
const restriction = /不要|别|不用|无需|禁止|勿|不能|不允许|不需要|没有|\b(?:do not|don['’]?t|never)\b/iu;
const inlineCorrection = /[，,。；;！!]\s*(?:不对|不是这个|改成|换一?个|wrong one)[，,。；;！!\s]+/iu;

type InputDisposition = "answer" | "act" | "annotate" | "steer" | "pause" | "stop" | "clarify";

function classifyInput(raw: string): InputDisposition | "guidance" {
  const text = raw.trim();
  if (isPauseRequest(text)) return "pause";
  if (isAbortOrCorrectionSpeech(text)) return correction.test(text) ? "steer" : "stop";
  if (isBareContinuation(text)) return "steer";

  const unquoted = text.replace(quotedText, "内容").replace(/[\r\n]+/gu, "，");
  if (unquoted !== text && (/^内容(?:$|[，,。！!]|这)/u.test(unquoted) ||
      /(?:说|写道|提到)[：:]\s*内容$/u.test(unquoted))) return "guidance";
  const replacement = unquoted.split(inlineCorrection).at(-1)!;
  if (replacement !== unquoted) return classifyInput(replacement) === "act" ? "act" : "guidance";
  const request = unquoted
    .replace(/^(?:(?:然后|接着|继续|顺便|再|先|then\b|next\b|and then\b)[，,\s]*)?(?:please\s+|请?你?)(?:先|再)?\s*/iu, "")
    .replace(/^(?:不要|别|不用|无需)[^，,。；;]+?(?:[，,；;]\s*|(?=直接(?:把|将)))/u, "");
  const delegated = delegation.test(request);
  // A polite request can end in a question mark. Instructions and reports still require no action.
  if (!delegated && /[?？]$|[吗呢么嘛][。！!.]*$/u.test(text)) return "guidance";
  const phrase = request.replace(delegation, "").replace(/^(?:再|先|依次|按顺序|只)?\s*/u, "")
    .replace(/[。！!.?？]*$/u, "");
  const intent = (delegated || text.startsWith("请")) && /^(?:把|将).+了$/u.test(phrase)
    ? phrase.slice(0, -1).replace(/关$/u, "关闭") : phrase.replace(/[吗呢嘛]$/u, "");
  if (/^(?:(?:如果|假如)(?!.*(?:就|请))|我(?:自己|会自己|问一下|在.+了))|^[^，,。；;]+(?:让我|(?:刚才|刚刚|已经)(?:把|将).+了)/u.test(intent)) return "guidance";
  // A later clause can withdraw the whole request before we route its positive part.
  const withdrawal = /[，,。；;]\s*(?:但|先)?(?:别|不要|不用|无需)(?:你)?(?:真(?:的)?|实际)?([\p{Script=Han}]+?)(?:了)?$/u.exec(intent);
  if (withdrawal) {
    const action = intent.slice(0, withdrawal.index).trim(), denied = withdrawal[1]!;
    if (/^(?:做|操作|执行)$/u.test(denied) || action.replace(/^(?:在|给).+?(?=写|安排|规划)/u, "").startsWith(denied) || action.endsWith(denied)) return "guidance";
  }
  if (/^(?:点击|点一下|双击|点第).+(?:别|不要)点$/u.test(intent) ||
      /(?:别|不要)点了?\s*我(?:自己)?来(?:操作|接手|吧)?$/u.test(intent) || intent.split(/[，,。；;！!]\s*/u).some(part =>
    /^我(?:自己)?来(?:操作|接手|吧?$)/u.test(part) || isAbortOrCorrectionSpeech(part.replace(/^先/u, "")))) return "guidance";
  if (documentGuidance.test(intent) || /(?:之?前[，, ]*先问我|(?:不要|别|不用)(?:[帮替]我)?(?:实际|做?任何)?操作)/u.test(intent)) return "guidance";
  if (/(?:^|[，,。；;])\s*(?:只(?:告诉我|说|说明|解释).*(?:步骤|方法|流程)|(?:不用|不要|无需)你(?:做|操作|执行))/u.test(intent)) return "guidance";
  // A question can be the search text or the follow-up to an explicit action.
  const instruction = intent.split(/(?:然后|再|[，,。；;])\s*(?:告诉我|看看|看一下)/u, 1)[0]!
    .replace(/^((?:继续)?(?:(?:在|往|向|用|去)[^，,。；;]*?[，,]?\s*)?(?:搜索|搜一下|查一下|查找|输入|键入|填入|填写|粘贴)\s*)(?:(?:怎么|如何|为什么|为啥)[^，,。；;]+|[^，,。；;]*(?:多少|多久|多长时间|有哪些|需要几|什么.)[^，,。；;]*)/u, "$1内容");
  if (/怎么|如何|为什么|为啥|[是有]什么|哪[个一里]|在哪|会怎样|会不会|什么|还是|有哪些|多久|多少|多长时间|(?:需要?|要|分)几|的(?:规则|步骤|方法|流程)$|有\s*\d+\s*[条项个]$|\b(?:how to|how do i|what is|why is|where is|where to)\b/iu.test(instruction)) return "guidance";
  if (/^(?:我?(?:刚才|刚刚|已经|之前|昨天|不需要|不想)|告诉我|解释|口头回复|\b(?:explain|tell me|i (?:already|just))\b)|(?:点击|打开|输入|提交|保存)(?:了|过)|(?:失败|了|等一下|等等)$/iu.test(intent)) return "guidance";

  // Use the positive instruction for routing only. The executor still receives the complete request.
  let command = intent.split(restriction, 1)[0]!.replace(/[，,。；;\s]*(?:但|先)?$/u, "");
  if (isDocumentRequest(command) || isFieldEntryRequest(text) ||
      /^整理(?:好)?(?:这[些个]|选中|当前|所有|全部|桌面|文件|目录|文档|资料|照片)/u.test(command)) return "act";
  if (/^只(?:做|写|整理|保留|处理|要)\s*(?:第|前|后|最后|\d)/u.test(request) && !/[，,。；;]/u.test(command)) return "steer";
  if (text.length < 2) return "answer";
  if (/^(?:点击|打开|按住|打包|导出|(?:现在就?)?开始一[次场轮]|(?:在.+(?:框|栏)(?:里|中|内)?)?(?:输入|键入|填入))$/u.test(command) ||
      command === "点一下" && !isContinuationSpeech(text)) return "clarify";
  if (/^(?:介绍|总结|概括|分析|翻译|读一下|念一下|讲讲|说说|看看|看一下|推荐|(?:把|将).*(?:解释|翻译|总结|概括)|\b(?:summarize|describe|translate|read aloud|what's on)\b)/iu.test(command)) return "answer";
  if (/圈出|标出|框出|指出来|指给我看|用箭头|\b(?:circle|highlight|annotate|point out)\b/iu.test(command) ||
      /^(?:(?:清空|清除|删除|移除|擦掉)(?:(?:所有|全部|刚才|之前|当前|屏幕上)的?)*(?:批注|标注|标记)|(?:clear|remove) (?:all |the )?annotations?)$/iu.test(command)) return "annotate";

  const continued = command.startsWith("继续") && (delegated || /^(?:请你?|你)继续/u.test(text));
  if (continued) {
    if (/[?？]|[吗呢么嘛][，,。；;]/u.test(intent)) return "guidance";
    command = command.replace(/^继续[，,\s]*/u, "").replace(delegation, "");
  }

  // A disposal construction names the object before the requested result.
  if (/^(?:把|将).+(?:(?:排(?:好|一下)|打包)(?:$|[，,。；;])|(?:[分移放加调归][到进]|移入|(?:另存|导出|转(?:换)?|设置?)[成为]).+|[一二两三四五六七八九十百\d.]+(?:度|倍|%|像素)$)/u.test(command) ||
      /^(?:导出|打包|另存为)(?!过|了|的|失败|成功|按钮|方法|完成|时)\s*[\p{L}\d]/u.test(command) ||
      /^(?:在|给)[^，,。；;]+(?:(?:安排|规划|写)[一几\d]?[个次场条份封]\S+|写[：:]\s*内容)/u.test(command) ||
      /^(?:现在就?)?(?:开始一[轮次场]|(?:下|玩|打)一[盘局](?!.*(?:很|真|不容易|有意思)))/u.test(command)) return "act";
  // Match short spoken verbs only at the start of an instruction with a target.
  if (!/[，,。；;！？!?]|怎样|还是|什么|等一下|等等|了$/u.test(command) &&
      (/^点\s*(?:第|最后)\s*[\d一二三四五六七八九十]/u.test(command) ||
       /^(?:搜(?!不(?:到|出来|着)|[过了到的完狗索])|切回到?(?!到))\s*[“「"]?[\p{L}\d]/u.test(command))) return "act";
  // Require an imperative or a target/location before the verb. A mention in ordinary prose is insufficient.
  if (/^(?:(?:在|往|向|用|从|把|将|对|到|去|按|直接|[左右][上下]角|这个窗口)[^，,。；;]*?[，,]?\s*)?(?:点击|点一下|点开|双击|右键|长按|按住|按下|按一下|打开|启动|关闭|关掉|退出|最小化|最大化|切换|切到|转到|前往|跳转到|访问|进入|搜索(?!结果|引擎)|搜一下|查一下|查找|输入|键入|填入|填写|粘贴|复制|剪切|删除|清空|选中|选择|勾选|下拉|滚动|往下|往上|向下|向上|翻页|刷新|后退|前进|新建|创建|保存|提交|发送|确认|登录|下载|上传|拖拽|拖动|拖到|移到|悬停|改名|重命名|移动|压缩|更新|修改|归类|分类|分组|排序|归档)(?!了|过|的|框|栏|法|失败)/u.test(command) ||
      /^(?:click|double[- ]click|right[- ]click|tap|press|open|launch|close|quit|switch to|go to|navigate to|visit|search|look up|type|enter|fill|paste|copy|delete|clear|select|scroll|refresh|reload|new tab|save|submit|send|drag|hover)\b/iu.test(command)) return "act";
  if ((delegated || continued) && /^(?:(?:下|玩|打)完?[这那]?[一两三四五六七八九十\d]*(?:盘|局|轮|场)|(?:做完|完成|填完|处理完|整理)(?:这|那|当前|剩下|剩余|第|已?选中).+)/u.test(command)) return "act";
  if (delegated && /^(?:处理|弄|搞定|操作)(?:一下)?(?:这个|那个|它)?$/u.test(command)) return "clarify";
  if (classifyTaskInterjection(text) === "steer") return "steer";
  return restriction.test(intent) || /告诉我/u.test(intent) ? "guidance" : "answer";
}

export function isGuidanceOnly(raw: string): boolean {
  return classifyInput(raw) === "guidance";
}

export function resolveInputDisposition(raw: string): InputDisposition {
  const input = classifyInput(raw);
  return input === "guidance" ? "answer" : input;
}

export function isDesktopActionRequest(raw: string): boolean {
  return resolveInputDisposition(raw) === "act";
}

const LEADING_CLAUSE_SPLIT = /^(.{2,48}?)(?:[，,。；;！!]\s*(?:然后|接着|随后|之后|再|顺便|并)?\S.*|\s*(?:然后|接着|随后|之后|再帮我|再去|再点|再搜|顺便)\S*|\s+(?:and then|then)\s+\S.*)$/iu;
const OPEN_AND_FILL = /^((?:打开 *|open +)[\p{L}\d ._-]{1,40}?)(?:\s*并(?:且)?\s*(?:在[^，,。；;！!]{1,20})?(?:输入|键入|填入|填写|填)\s*\S.*|\s+and\s+(?:type|enter|fill)\s+\S.*)$/iu;

export function extractCompletedLeadingClause(
  stabilizedText: string,
): { firstClause: string; remainder: string } | undefined {
  const trimmed = stabilizedText.trim();
  if (!trimmed || inlineCorrection.test(trimmed) || isAbortOrCorrectionSpeech(trimmed) || isGuidanceOnly(trimmed)) return undefined;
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
  if (inlineCorrection.test(stabilizedText) || resolveInputDisposition(stabilizedText) !== "act") return undefined;
  const text = stabilizedText.split(restriction, 1)[0]!.trim();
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
    if (raw.length > 64 || /[?？]|然后|并且|顺便|再把|之后|\b(and|then|after)\b/i.test(raw)) return;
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
