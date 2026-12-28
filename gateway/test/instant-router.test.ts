import { describe, expect, it } from "vitest";
import {
  InstantRouter,
  classifyTaskInterjection,
  classifyTaskChange,
  taskChangeGoal,
  extractCompletedLeadingClause,
  extractTargetLabelHint,
  forbidsSubmission,
  isAbortOrCorrectionSpeech,
  isContinuationSpeech,
  isDesktopActionRequest,
  isDocumentRequest,
  isFieldEntryRequest,
  isFillWithoutEnter,
  isGuidanceOnly,
  resolveInputDisposition,
} from "../src/instant-router.js";
import { DesktopActionSchema, getActionFenceCategory } from "../src/protocol.js";
import { resolveMacOpen } from "../src/macos-open.js";

describe("InstantRouter", () => {
  const router = new InstantRouter(() => false);

  it.each([
    ["不对，按日期排", "refine", "按日期排"],
    ["改成只做前三项", "refine", "改成只做前三项"],
    ["做完这个再做 B", "queue", "B"],
    ["做完归类再导出清单", "queue", "导出清单"],
    [" 做完归类再导出清单 ", "queue", "导出清单"],
    ["做完再做下一项", "queue", "下一项"],
    ["等页面加载完再点击下一步", "none", "等页面加载完再点击下一步"],
    ["做完归类再导出清单吗？", "none", "做完归类再导出清单吗？"],
    ["等当前任务完成后，再导出结果", "queue", "导出结果"],
    ["做完这个再输入“先做别的，再回来”", "queue", "输入“先做别的，再回来”"],
    ["先做 B，再回来", "insertAndReturn", "B"],
    ["先点击第二项，然后回来继续", "insertAndReturn", "点击第二项"],
    ["先做 B", "insert", "B"],
    ["先帮我打开地图", "insert", "帮我打开地图"],
    ["不要 A 了，改做 B", "replace", "B"],
    ["算了，改成点击下一页", "replace", "点击下一页"],
    ["暂停一下", "pause", "暂停一下"], ["继续", "resume", "继续"], ["继续任务 3", "resume", "继续任务 3"],
    ["停一下", "stop", "停一下"], ["停止当前任务", "stop", "停止当前任务"],
    ["输入“先做 B，再回来”", "none", "输入“先做 B，再回来”"],
    ["先做这个会怎么样？", "none", "先做这个会怎么样？"],
    ["先别提交", "none", "先别提交"], ["先不要切换窗口", "none", "先不要切换窗口"],
    ["给我解释做完这个再做 B", "none", "给我解释做完这个再做 B"],
    ["好", "none", "好"], ["有什么进展？", "none", "有什么进展？"],
    ["继续这盘棋，直到终局", "none", "继续这盘棋，直到终局"],
    ["打开地图", "none", "打开地图"],
  ] as const)("classifies task changes outside of payloads: %s", (text, change, goal) => {
    expect(classifyTaskChange(text)).toBe(change);
    expect(taskChangeGoal(text, change)).toBe(goal);
  });

  it("matches a named task with a classifier before the object", () => {
    expect(classifyTaskChange("做完归类再导出清单", "不同类型的图片归类")).toBe("queue");
  });

  it.each(["编辑文档", "勾选前两项，备注写“归类”", "勾选前两项，先不要归类", "先别归类，勾选前两项",
    "先不归类，勾选前两项", "勾选前两项，不归类", "勾选前两项，不做归类"])(
    "never schedules an export on an unrelated or excluded predecessor: %s", active => {
      expect(classifyTaskChange("做完归类再导出清单", active)).toBe("none");
    });

  it.each([
    ["帮我下一盘象棋", true],
    ["帮我把这些文件按月份归类", true],
    ["能帮我点击第一个结果吗？", true],
    ["只告诉我点击哪里，不要帮我操作", false],
    ["我刚才点击了第一个结果", false],
    ["怎么打开地图？", false],
    ["点击第一个结果", true],
    ["打开象棋，然后和电脑下一盘", true],
    ["帮我做完这份试卷", true],
    ["根据这份会议记录新建一个文档写入摘要", true],
  ] as const)("recognizes an unhandled desktop request after a verbal reply: %s", (text, expected) => {
    expect(isDesktopActionRequest(text)).toBe(expected);
    expect(resolveInputDisposition(text)).toBe(expected ? "act" : "answer");
  });

  it.each([
    "点击提交，别点，我来操作", "点击第一个结果，算了，取消", "点击第一个结果，算了，别动",
    "点击提交别点我来操作", "点击提交 别点 我自己来", "点击提交别点了我来接手", "点击提交别点",
    "点击第一个结果，停", "点击第一个结果，我自己来，不要点击", "打开地图，先别动",
  ])("blocks both the early action and any tool or fallback after withdrawal: %s", text => {
    expect(isGuidanceOnly(text)).toBe(true);
    expect(isDesktopActionRequest(text)).toBe(false);
    expect(extractCompletedLeadingClause(text)).toBeUndefined();
    expect(extractTargetLabelHint(text)).toBeUndefined();
  });

  it.each(["别发", "先别发", "不要发", "不发送", "不要点“发送”", "别按「提交」"])(
    "keeps a draft unsent without blocking the preceding search: %s", restriction => {
      const text = "搜索好友，在聊天框输入到家了，" + restriction;
      expect(forbidsSubmission(text)).toBe(true);
      expect(isFillWithoutEnter(text)).toBe(true);
      expect(isFillWithoutEnter(text, true)).toBe(false);
    });

  it.each([
    ["只填上海", true], ["只填上海，不要按回车", true], ["请在表单里只填写姓名", true], ["先只填入内容", true],
    ["只填写姓名，然后提交", false], ["输入“只填草稿”并发送", false], ["不只填姓名，还要提交", false],
  ] as const)("keeps explicit fill-only scope in %s", (text, restricted) => {
    expect(forbidsSubmission(text)).toBe(restricted);
    expect(isFillWithoutEnter(text)).toBe(restricted);
  });

  it.each(["搜索好友，不要回车", "搜索上海，别按回车键", "搜索好友，不要按回车发送", "Find them without pressing Enter"])(
    "still honors an explicit no-Enter request during search: %s", text => {
      expect(isFillWithoutEnter(text, true)).toBe(true);
    });

  it.each(["输入“先别点我来操作”", "搜索“先别发”", "输入「不要按回车」", "搜索不要发票的原因", "搜索如何区分不同发票", "搜索离别点"])(
    "keeps quoted or unrelated text out of action restrictions: %s", text => {
      expect(isDesktopActionRequest(text)).toBe(true);
      expect(forbidsSubmission(text)).toBe(false);
      expect(isFillWithoutEnter(text)).toBe(false);
    });

  it.each([
    "打开地图，不对，打开微信", "点击第一个，不对，点击第二个", "点击第一项，不是这个，点击第二项",
  ])("allows the corrected instruction without acting on its superseded prefix: %s", text => {
    expect(isGuidanceOnly(text)).toBe(false);
    expect(resolveInputDisposition(text)).toBe("act");
    expect(extractCompletedLeadingClause(text)).toBeUndefined();
    expect(extractTargetLabelHint(text)).toBeUndefined();
  });

  it.each([
    "帮我搜索如何申请护照", "在搜索框里输入如何申请护照", "帮我用地图搜索怎么去外滩",
    "搜索怎么去外滩", "你能帮我搜一下怎么给猫洗澡吗？", "请帮我把窗口关了", "帮我把这个文件删除了",
    "帮我打开今天的报告，看看有什么问题", "帮我打开刚才那个文件然后告诉我里面有什么",
    "点击第一个结果，不要提交", "输入“别点，我来操作”", "在搜索框里输入如何申请护照，不要提交",
  ])("accepts an instruction with a literal question, follow-up or scoped restriction: %s", text => {
    expect(isGuidanceOnly(text)).toBe(false);
    expect(isDesktopActionRequest(text)).toBe(true);
  });

  it.each([
    "怎么搜索上海天气", "搜索结果怎么打开", "输入法如何切换", "帮我搜索什么？",
    "请问搜索怎么用", "我想知道搜索怎么用", "点击第一个，不对，别点", "打开地图，不对，算了",
    "我把窗口关了", "刚才把这个文件删除了", "打开报告会怎样", "帮我搜索如何申请护照，别操作",
  ])("still rejects guidance, reports and withdrawn searches: %s", text => {
    expect(isGuidanceOnly(text)).toBe(true);
    expect(isDesktopActionRequest(text)).toBe(false);
  });

  it.each([
    ["可以帮我打开报告吗？", "act"], ["请帮我完成这份表格", "act"],
    ["帮我把选中的图片按大小分组", "act"], ["帮我下一局围棋", "act"],
    ["你帮我打开微信", "act"], ["你先点击第一个结果", "act"], ["打开文件但不要保存", "act"],
    ["帮我下盘棋", "act"], ["帮我整理选中的文件", "act"], ["帮我将选中的照片压缩", "act"],
    ["右上角点击设置", "act"], ["在浏览器里点击左侧的搜索按钮", "act"],
    ["点击按钮", "act"], ["帮我点击按钮", "act"], ["点一下按钮", "act"],
    ["输入“怎么打开地图”", "act"], ["先不要保存，打开文稿", "act"],
    ["搜索新建文稿需要什么权限", "act"],
    ["帮我先点击第一个结果再告诉我作者的名字", "act"], ["点击清除按钮", "act"],
    ["清空所有批注", "annotate"], ["清除刚才的标记", "annotate"], ["删除刚才的批注", "annotate"],
    ["Clear all annotations", "annotate"], ["清空所有批注，然后点击第一项", "act"],
    ["Could you click the first result?", "act"], ["在搜索框里输入上海", "act"],
    ["打开文档，编辑标题，不要保存", "act"], ["在输入框里键入上海，不要点击提交", "act"],
    ["Open the draft but do not send it.", "act"], ["总结原文并写入新文档，不要保存", "act"],
    ["请圈出保存按钮", "annotate"], ["不对，换一个", "steer"], ["在浏览器里", "steer"],
    ["暂停一下", "pause"], ["暂停。", "pause"], ["Pause!", "pause"], ["停止", "stop"],
    ["输入“暂停一下”", "act"], ["输入「停一下」", "act"],
    ["输入‘暂停一下’", "act"], ["输入'暂停一下'", "act"], ["输入『停一下』", "act"],
    ["请暂停一下", "pause"], ["先暂停一下", "pause"], ["请先暂停。", "pause"],
    ["暂停一下会怎样？", "answer"], ["不要暂停一下", "answer"],
    ["停一下", "stop"], ["帮我处理一下", "clarify"], ["帮我弄一下这个", "clarify"],
  ] as const)("routes a distinct input intent: %s", (text, expected) => {
    expect(resolveInputDisposition(text)).toBe(expected);
  });

  it.each([
    "第一个结果怎么点", "可以告诉我点击哪里吗？", "点击第一个结果会怎样", "请解释如何打开文档",
    "能帮我看看打开地图的方法吗？", "只说步骤，不要帮我点击", "请不要帮我打开地图", "别保存",
    "不要把这些照片归类", "在输入框里不要输入上海", "刚才已经打开了地图", "点击了第一个结果",
    "我在看搜索结果", "我喜欢这个打开动画", "搜索框是空的", "帮我推荐一个搜索引擎", "帮我想个标题",
    "帮我把这句话翻译成英文", "帮我把这些步骤解释一下", "帮我点击什么？", "你刚刚点击了第一个结果",
    "搜索结果很有意思", "点击第一个结果，先等等", "点击第一个结果还是第二个", "点击这里有什么用",
    "I already clicked Save", "Do not open the document", "Can you explain where to click?",
  ])("keeps guidance, prohibitions, reports and conversation out of automation: %s", text => {
    expect(resolveInputDisposition(text)).toBe("answer");
  });

  it.each([
    "只告诉我点击哪里，不要帮我操作", "我刚才点击了第一个结果", "怎么打开地图？", "请不要根据这份材料新建文档",
    "帮我把选中的几项不要提交", "帮我把这份资料先别动", "能帮我把这些文件的名字告诉我吗？",
    "在浏览器里没有点击保存", "点击了第一个结果", "请勿点击保存", "在浏览器中请勿点击发送按钮", "在浏览器里不能点击保存", "点击第一个结果会不会扣费", "点击失败了",
    "在浏览器里不需要点击保存", "在浏览器里不允许点击保存", "能帮我点击哪个按钮？", "能帮我点击哪一个？",
  ])("blocks a conflicting desktop tool for explicit guidance or denial: %s", text => {
    expect(isDesktopActionRequest(text)).toBe(false);
    expect(extractTargetLabelHint(text)).toBeUndefined();
    expect(isGuidanceOnly(text)).toBe(true);
  });

  it.each([
    "更新文档里的标题，不要保存", "你好", "帮我弄一下这个", "填写上海，不要提交", "打开文件不要保存", "在搜索栏里填写上海，别点提交",
    "能帮我点击第一个结果吗？", "输入“怎么打开地图”", "不要修改原文件直接把不同材料汇总到新文档里",
  ])("leaves permitted actions and ordinary input to the current tool: %s", text => {
    expect(isGuidanceOnly(text)).toBe(false);
  });

  it.each([
    "请继续下完这盘人机中国象棋，你执下方红棋。每次先看清当前选中状态，已有选中就直接点合法落点，不要重复点选。自己选择走法，通过右边的棋谱核对结果，等电脑应手，轮到红方再走，直到明确胜负或和棋。只点棋盘，不悔棋、不使用提示、不认输、不开新局。",
    "请继续填写剩余表格，不要点提交", "请继续处理完这批文件，不要修改原件",
    "请你继续，点击第二项，不要保存", "请继续完成剩余任务，不要发送", "帮我继续整理选中的文件，不要删除原件",
    "能帮我继续填写剩下的表格吗？", "继续填写剩下的表格，不要点提交",
    "继续填写剩余表格，提交由我来", "继续填写表格，最后提交我自己来", "继续帮我填完这张表，可以吗？",
    "请继续填写表格，提交由我来", "请继续填写表格，不要重复操作",
  ])("keeps explicit continuation requests actionable: %s", text => {
    expect(isGuidanceOnly(text)).toBe(false);
    expect(resolveInputDisposition(text)).toBe("act");
  });

  it.each([
    ["继续", "steer"], ["接着", "steer"], ["停一下", "stop"], ["请停止操作", "stop"],
    ["请继续说完这段话", "answer"], ["请继续讲完这个故事，不要操作", "answer"],
    ["请继续说明填写步骤", "answer"], ["请继续评论这份报告", "answer"],
    ["继续下完这盘棋真不容易", "answer"], ["继续下这场雨，很烦", "answer"], ["继续处理完这批文件真不容易", "answer"],
    ["我来继续处理完这批文件", "answer"], ["我自己继续填写剩余表格，不要帮忙", "answer"],
    ["请不要继续填写剩余表格", "answer"], ["请继续，不要点击提交", "answer"],
    ["继续处理完这批文件会怎样？", "answer"], ["请继续填写剩余表格吗？", "answer"],
    ["请继续处理完", "answer"], ["请继续读完这本书", "answer"],
  ] as const)("keeps non-action continuations on their original route: %s", (text, expected) => {
    expect(resolveInputDisposition(text)).toBe(expected);
  });

  it.each([
    "请继续填写剩余表格，我自己来，不要点击提交", "请继续填写表格吗，不要提交",
    "请继续填写表格？不要点提交", "请继续打开文件，不要操作",
    "帮我继续整理选中的文件，我自己来，不要删除", "帮我继续处理完这批文件吗，不要提交",
    "请继续填写表格，不要替我操作", "请继续填写表格，不要填了，我来接手",
    "请继续点击提交，别点，我来操作", "请继续介绍刚才的流程，不要打开应用",
    "请继续填写表格，先别动",
    "请继续填写表格，不要填了，我自己来吧", "请继续填写表格，不要实际操作", "请继续填写表格，先不要做任何操作",
  ])("blocks a conflicting tool on a continuation question or takeover: %s", text => {
    expect(isGuidanceOnly(text)).toBe(true);
  });

  it.each(["只要第三项，不要保存", "只做前三项", "只保留第 1、3 项，不要发送"])(
    "keeps a scope refinement available to the existing task: %s", text => {
      expect(resolveInputDisposition(text)).toBe("steer");
      expect(isGuidanceOnly(text)).toBe(false);
    });

  it("does not shortcut a question or pre-position the cursor for a denied click", () => {
    expect(router.route("打开地图？")).toBeUndefined();
    expect(router.route("Open Maps?")).toBeUndefined();
    expect(extractTargetLabelHint("不要点击保存按钮")).toBeUndefined();
    expect(extractTargetLabelHint("我刚才点击了第一个结果")).toBeUndefined();
    expect(extractTargetLabelHint("在搜索框输入上海，不要点击保存按钮")).toBeUndefined();
    expect(extractCompletedLeadingClause("打开地图，然后会发生什么？")).toBeUndefined();
  });

  it.each([
    "请把当前会议记录的两项决议逐项整理成行动清单，写进文本编辑中新建的一份空白文稿。每项一行，列出负责人、事项、截止时间。只写这两项，不要保存。",
    "把附件的摘要写入编辑器里创建的一个空白文档，别发送",
    "从这份报告提取结论，放进一份新的文稿，不要保存",
    "把选中的材料汇总到新的一份空白文稿中",
    "把会议记录整理成摘要，写入一份新建的文档",
    "把会议记录整理成摘要，写入一个新建的空白文档",
    "根据项目周报新建一份文稿，写入摘要",
  ])("allows source-based work in a newly created destination despite a trailing restriction: %s", text => {
    expect(isGuidanceOnly(text)).toBe(false);
    expect(resolveInputDisposition(text)).toBe("act");
    expect(isDocumentRequest(text)).toBe(true);
  });

  it.each([
    "请不要把这份记录的摘要写进新建的一份空白文稿",
    "把这份资料整理成摘要，不要写进编辑器中新建的一份空白文稿",
    "请勿将附件摘要写入新建的一份文稿",
    "根据这份资料，别在编辑器中新建一份文稿",
    "根据这份会议记录，不能写进新建的文稿",
    "请不要直接把材料写入新文稿",
    "把附件写进新建的一份文稿需要什么步骤",
    "只说说把附件摘要写入新文稿的操作步骤",
    "把这份会议记录写到新建的一份文稿，有哪些步骤",
    "教我把当前会议记录的两项决议逐项整理成行动清单，写进文本编辑中新建的一份空白文稿，不要保存",
    "怎么把附件的摘要写入新建的一个文档？",
  ])("blocks a document tool when the destination is prohibited or only a question: %s", text => {
    expect(isDocumentRequest(text)).toBe(false);
    expect(isGuidanceOnly(text)).toBe(true);
  });

  it.each([
    "总结新建的一份文稿的内容",
    "总结我在文本编辑中新建的一份文稿中的内容",
    "把新建的一份文稿中的资料写入原文",
  ])("does not turn a document used as a source into a new destination: %s", text => {
    expect(isDocumentRequest(text)).toBe(false);
    expect(resolveInputDisposition(text)).toBe("answer");
  });

  it.each([
    "打开桌面上的一份资料并且在编辑器中新建一个空白文档写解答",
    "根据当前合同提取双方义务，新建文档写入风险分析",
    "把会议纪要的第 1、3 项写入新文档，不保存",
    "把会议纪要整理成新文档", "把会议记录写入一个新文档",
    "根据附件创建一个新的空白文档写上结论",
    "把会议记录复制到一个新文档",
    "不要修改原文件直接把不同材料汇总到新文档里",
    "打开文稿，在编辑器里新建一份空白文档写答案",
    "打开项目周报，并在编辑器中新建文档撰写摘要",
    "新建文档并写入项目风险分析结果",
    "根据项目周报新建一份文档",
    "Summarize meeting notes in a new document.",
    "从当前页面摘录要点，放进一份新的 Word 文档",
    "请将这张截图的内容整理成一个新文档",
    "把这份 PDF 翻译成英文，放到新建的文档里",
    "总结这份调研报告，在 WPS 创建一个空白文档写入摘要",
    "Summarize this report and write the findings into a new document.",
    "Create a blank Word document with a translation of the attached memo.",
    "Turn the selected notes into a new doc.",
  ])("recognizes source-based work in a new document: %s", text => {
    expect(isDocumentRequest(text)).toBe(true);
  });

  it.each([
    "帮我打开桌面上的考研试卷", "打开新文档", "在当前文档末尾写入这份材料的摘要",
    "新建一份空白文稿，写你好", "打开昨天新建的一份文稿，检查摘要", "在当前文稿中整理附件摘要",
    "从新建的一份文稿中提取摘要，写入原文",
    "在 WPS 新建一个空白文档", "打开 WPS 新建文档写你好", "在新文档中输入上海",
    "打开编辑器，新建文档写你好", "把你好写入新文档", "把这份报告总结一下", "在地图输入框里输入上海，不要按回车",
    "在输入框输入“根据这份材料新建文档写入摘要”", "怎么把这份材料的摘要写进新文档？",
    "根据这份材料写摘要，别新建文档", "不要新建文档，直接把这份材料的摘要写在最后",
    "打开昨天新建的文档，修改里面的摘要", "把新文档里的要点整理到原文最后",
    "根据这份材料写摘要，不要在 WPS 中新建文档",
    "总结这份文件但不要写入新文档", "请不要把资料写入新文档",
    "Summarize this report but do not write it into a new document.",
    "从新文档中摘录要点写进邮件", "在搜索框输入根据这份材料新建文档写摘要",
    "把这份材料整理成新文档需要哪些步骤呢", "新建文档，写一首诗",
    "更新文档中的摘要", "总结新文档的内容", "Summarize the new document.",
    "Summarize the file in the current document.", "Create a new document and type hello.",
    "Do not create a new document. Summarize this report here.",
  ])("leaves ordinary requests outside document work: %s", text => {
    expect(isDocumentRequest(text)).toBe(false);
  });

  it("recognizes brief acknowledgments and app context during a task", () => {
    for (const text of ["可以的呀。", "对对对", "嗯，嗯。", "好的", "可以继续", "好，继续吧"]) {
      expect(classifyTaskInterjection(text), text).toBe("ack");
    }
    for (const text of [
      "在谷歌里，对对对。", "用谷歌浏览器", "在计算器中", "在 Chrome 里面", "用 Google Chrome", "在 WPS 里",
    ]) {
      expect(classifyTaskInterjection(text), text).toBe("steer");
    }
  });

  it.each([
    "只做第一项", "改成只做第一项", "只处理前两项", "只保留第 1、3 项，不要发送",
    "左边那个", "右上角那个。", "按日期排", "格式改成表格", "后面只要结论", "再加上单位",
    "剩下的按日期排，每项一行", "后面每项单独一行，再加上日期", "only include item 1", "also include the date",
    "只做第三题", "只保留第 1、3 题", "只做 1、3", "只选第一项", "只勾选前两项",
  ])("binds a standalone refinement to the current task: %s", text => {
    expect(classifyTaskInterjection(text)).toBe("steer");
  });

  it.each([
    "只做第一项可以吗？", "只做第一项，然后打开浏览器", "按日期排序后打开文稿", "左边那个是什么",
    "左边那个，点击它", "格式改成表格会怎样", "再加上单位吗", "后面只要结论还是全文", "算了，换成查天气",
    "后面每项单独一行，打开地图", "only include item 1?", "also include the date and open Maps",
    "格式改成表格会不会更好", "后面每项单独一行好不好", "格式改成了表格", "再加上单位，点击提交", "只写一封新的邮件",
  ])("keeps questions and separate commands out of task refinements: %s", text => {
    expect(classifyTaskInterjection(text)).toBeUndefined();
  });

  it("distinguishes a switch from a stop and preserves a standalone sort", () => {
    expect(resolveInputDisposition("算了，换成查天气")).toBe("steer");
    expect(resolveInputDisposition("算了")).toBe("stop");
    expect(isDesktopActionRequest("按日期排序")).toBe(true);
  });

  it("leaves stops, corrections, new instructions, questions and continuations on their existing paths", () => {
    for (const text of [
      "好，先停一下", "对对对，等等", "别用谷歌浏览器", "不用了", "可以了", "不对，改成 Safari",
      "在计算器中计算。", "用 WPS 新建文档", "在谷歌里面点第一个", "嗯嗯，切换到地图", "打开 Chrome",
      "可以吗", "对？", "在谷歌里吗", "用 Chrome？", "继续", "继续吧", "继续把它复制下来", "然后打开地图",
    ]) {
      expect(classifyTaskInterjection(text), text).toBeUndefined();
    }
  });

  it("recognizes only direct single-field requests for the missing-tool check", () => {
    for (const text of ["在地图输入框中输入上海", "请帮我在搜索栏里键入杭州。", "Type Seattle into the Maps search box."]) {
      expect(isFieldEntryRequest(text), text).toBe(true);
    }
    for (const text of [
      "在地图输入框中输入上海了吗？", "在搜索框中输入之后退出", "在搜索框里输入上海并回车", "在搜索框输入法失灵",
      "在输入框中输入上海会怎样", "在输入框里不要输入上海", "在输入框里输入。", "在输入框里输入什么",
      "Type Seattle and then Portland in the search field", "How do I type Seattle into the search box?",
    ]) {
      expect(isFieldEntryRequest(text), text).toBe(false);
    }
  });

  it.each([
    ["往下滚", -300], ["向下翻", -300], [" Scroll DOWN! ", -300], ["page down", -300],
    ["往上滚。", 300], ["向上翻", 300], ["scroll up", 300], ["page up", 300],
  ] as const)("scrolls in the correct direction for %s", (text, deltaY) => {
    expect(router.route(text)).toEqual({ kind: "scroll", point: { x: 500, y: 500 }, deltaX: 0, deltaY });
  });

  it.each([
    ["滚到底", "scroll to bottom", ["End"]],
    ["回到顶部", "scroll to top", ["Home"]],
    ["下一个标签页", "next tab", ["Command", "Shift", "]"]],
    ["上一个标签页", "previous tab", ["Command", "Shift", "["]],
    ["放大一点！", "zoom in", ["Command", "+"]],
    ["缩小", "zoom out", ["Command", "-"]],
    ["实际大小", "reset zoom", ["Command", "0"]],
  ] as const)("maps %s and %s to separate Swift key tokens", (zh, en, keys) => {
    for (const text of [zh, en]) expect(router.route(text)).toEqual({ kind: "hotkey", keys });
  });

  it.each([
    ["刷新", "reload", "R"], ["后退", "go back", "["],
    ["前进", "go forward", "]"], ["新建标签页", "new tab", "T"],
  ])("requires the exact foreground browser for %s and %s", (zh, en, key) => {
    for (const text of [zh, en]) {
      for (const id of ["com.google.Chrome", "com.apple.Safari", "company.thebrowser.Browser",
        "com.microsoft.edgemac", "com.brave.Browser", "org.mozilla.firefox"]) {
        expect(DesktopActionSchema.parse(router.route(text, id))).toEqual({
          kind: "hotkey", keys: ["Command", key], requiredBrowserBundleId: id,
        });
      }
      for (const id of [undefined, "com.apple.finder", "com.google.Chrome.helper", "fake.Safari"]) {
        expect(router.route(text, id)).toBeUndefined();
      }
    }
  });

  it("only repeats this session's successful action within 15 seconds, rechecking browser context", () => {
    const local = new InstantRouter();
    const down = local.route("往下滚")!;
    expect(local.route("继续")).toBeUndefined();
    local.recordSuccess(down, 1000);
    for (const text of ["再来一次", "再滚一点", "继续", "again", "more"]) {
      expect(local.route(text, undefined, 15999)).toEqual(down);
      expect(local.route(text, undefined, 16001)).toBeUndefined();
      expect(router.route(text, undefined, 1001)).toBeUndefined();
    }
    const back = local.route("后退", "com.apple.Safari")!;
    local.recordSuccess(back, 2000);
    expect(local.route("再滚一点", "com.apple.Safari", 2001)).toBeUndefined();
    expect(local.route("again", "org.mozilla.firefox", 2001)).toBeUndefined();
    expect(local.route("again", "com.apple.finder", 2001)).toBeUndefined();
    expect(local.route("again", "com.apple.Safari", 2001)).toEqual(back);
  });

  it("continueAfterMapsDoesNotReopenCalendar", () => {
    const local = new InstantRouter(() => false);
    const calendar = local.route("打开日历")!;
    local.recordSuccess(calendar, 0);
    expect(local.route("再来一次", undefined, 9000)).toEqual(calendar);
    expect(local.route("打开地图，在搜索框输入上海，不要回车")).toBeUndefined();
    local.clearLast();
    for (const at of [9000, 16000]) expect(local.route("继续", undefined, at)).toBeUndefined();
    const scroll = local.route("往下滚")!;
    local.recordSuccess(scroll, 0);
    expect(local.route("继续", undefined, 15000)).toEqual(scroll);
    expect(local.route("继续", undefined, 15001)).toBeUndefined();
    expect(isContinuationSpeech("继续")).toBe(false);
    expect(isContinuationSpeech("继续把它复制下来")).toBe(true);
  });

  it("matches exact installed app names outside the shortcuts without treating prose or URLs as names", () => {
    const local = new InstantRouter(name => ["飞书", "Figma", "Unknown Project", "example.com"].includes(name));
    expect(local.route("打开飞书")).toEqual({ kind: "authorize_open", appName: "飞书" });
    expect(local.route("open Figma")).toEqual({ kind: "authorize_open", appName: "Figma" });
    expect(local.route("open Unknown Project!")).toEqual({ kind: "authorize_open", appName: "Unknown Project" });
    expect(local.route("open example.com")).toBeUndefined();
    expect(local.route("open Figma search")).toBeUndefined();
  });

  it.each([
    ["地图", "Maps"], ["照片", "Photos"], ["天气", "Weather"], ["备忘录", "Notes"], ["chrome", "Google Chrome"],
    ["QQ音乐", "QQMusic"], ["qq音乐", "QQMusic"], ["QQ 音乐", "QQMusic"], ["QQ Music", "QQMusic"],
  ])("uses the same application for %s and %s in shortcuts and desktop tools", (alias, appName) => {
    for (const name of [alias, appName, appName.toLowerCase()]) {
      expect(router.route(`打开${name}`)).toEqual({ kind: "authorize_open", appName });
      expect(router.route(`open ${name}`)).toEqual({ kind: "authorize_open", appName });
      expect(resolveMacOpen({ appName: `  ${name}  ` })).toEqual({ appName });
    }
  });

  it.each([["打开 Safari。", "Safari"], ["open Google Chrome", "Google Chrome"], ["打开备忘录", "Notes"]])(
    "requires a mutating authorization for %s", (text, appName) => {
      const action = DesktopActionSchema.parse(router.route(text));
      expect(action).toEqual({ kind: "authorize_open", appName });
      expect(getActionFenceCategory(action)).toBe("mutating");
    },
  );

  it.each([
    "打开地图，在里面搜索上海", "打开地图然后搜索上海", "open Maps and search Shanghai",
    "往下滚然后放大", "打开 Safari 并且搜索", "打开Safari顺便搜索", "打开Safari再把网页关了",
    "打开 Safari 之后退出", "open Safari AND Mail", "open Safari then quit", "open Safari after lunch",
    "open Safari, zoom in", "open Safari search recipes", "open a new tab", "打开我的文件", "open example.com",
    "open -a", "open ../Safari", "open https://example.com", "scroll down\nmore", "how do I zoom in?",
    "open " + "A".repeat(100), "open Safari" + "!".repeat(100),
  ])("passes through ambiguous or compound input %s", text => expect(router.route(text)).toBeUndefined());

  it.each([
    ["打开地图并在搜索框输入上海，不要回车", "打开地图", "并在搜索框输入上海，不要回车"],
    ["请帮我打开地图并填入上海", "打开地图", "并填入上海"],
    ["Please open Maps and type Shanghai in the search box", "open Maps", "and type Shanghai in the search box"],
  ])("separates an explicit open and fill in %s", (text, firstClause, remainder) => {
    expect(extractCompletedLeadingClause(text)).toEqual({ firstClause, remainder });
  });

  it.each([
    "Open Music and TV", "Open Maps and Notes", "打开合并工具", "Type Rock and Roll",
    "Type open Maps and type Shanghai", "输入打开地图并在搜索框输入上海", "Open https://example.test/and/type",
  ])("does not split a name, literal or URL in %s", text => expect(extractCompletedLeadingClause(text)).toBeUndefined());

  it.each([
    "点第一个 PR。", "然后点第二个 PR", "接着，点第 3 项", "帮我搜上海。", "搜影视飓风",
    "切回到 GitHub 页面。", "再切回飞书", "然后，点第一个", "再帮我搜上海", "帮我搜不锈钢",
  ])("checks a missed spoken action without turning it into a shortcut: %s", text => {
    expect(isDesktopActionRequest(text)).toBe(true);
    expect(router.route(text)).toBeUndefined();
  });

  it.each([
    "八点十分", "少一点", "标点符号", "点心不错", "我刚才点第一个 PR 了", "点第一个 PR 吗？",
    "不要点第一个 PR", "别搜上海", "搜不到上海", "搜过上海了", "我切回到 GitHub 了",
    "点第一个 PR 会怎样", "切回到 GitHub 了。", "切回到", "再来一次", "停一下", "帮我推荐一首适合播放的歌",
    "点第一个 PR，等一下。", "点第一个 PR，先等等。", "点第一个还是第二个。", "搜什么好。",
    "点第一个先等一下", "点第一个 PR 先等等", "搜不出来", "搜不着",
  ])("does not act on an ambiguous or withdrawn spoken request: %s", text => {
    expect(isDesktopActionRequest(text)).toBe(false);
  });

  it("classifies general desktop action imperatives, abort/continuation speech, leading clauses, and target hints", () => {
    for (const actionText of [
      "点击左边侧边栏的插件",
      "帮我点一下右上角的设置按钮",
      "打开浏览器去百度搜一下今天杭州天气",
      "Click the Save button",
      "Search for flight tickets to Tokyo",
    ]) {
      expect(isDesktopActionRequest(actionText), actionText).toBe(true);
    }
    for (const nonAction of [
      "介绍这个页面",
      "解释一下这段报错是什么意思",
      "看看屏幕上有什么内容",
      "帮我圈出右上角的设置按钮",
      "怎么点击左边侧边栏的插件？",
      "不要点击保存按钮",
      "停一下",
      "Highlight the settings icon",
      "How do I open system settings?",
    ]) {
      expect(isDesktopActionRequest(nonAction), nonAction).toBe(false);
    }

    expect(isAbortOrCorrectionSpeech("停一下")).toBe(true);
    expect(isAbortOrCorrectionSpeech("请停止操作吗？")).toBe(false);
    expect(isAbortOrCorrectionSpeech("请停止操作按钮在哪里？")).toBe(false);
    expect(isAbortOrCorrectionSpeech("不要停止当前任务")).toBe(false);
    expect(isAbortOrCorrectionSpeech("不对，别点那个")).toBe(true);
    expect(isAbortOrCorrectionSpeech("stop")).toBe(true);
    expect(isAbortOrCorrectionSpeech("然后再点一下搜索")).toBe(false);

    expect(isContinuationSpeech("然后再点一下第一个结果")).toBe(true);
    expect(isContinuationSpeech("，顺便把窗口最大化")).toBe(true);
    expect(isContinuationSpeech("and then click search")).toBe(true);
    expect(isContinuationSpeech("打开系统设置")).toBe(false);

    expect(extractCompletedLeadingClause("先帮我打开 Safari，然后去搜")).toEqual({
      firstClause: "打开 Safari",
      remainder: "然后去搜",
    });
    expect(extractCompletedLeadingClause("打开 Google")).toBeUndefined();
    expect(extractCompletedLeadingClause("打开地图然后在搜索框输入上海")).toEqual({
      firstClause: "打开地图", remainder: "然后在搜索框输入上海",
    });

    expect(extractTargetLabelHint("帮我点一下右上角的设置按钮")).toBe("设置");
    expect(extractTargetLabelHint("Click the Save button")).toBe("Save");
    expect(extractTargetLabelHint("往下滚")).toBeUndefined();
  });
});

it.each([
  ["请把这份表按日期排好", "act"],
  ["将这个压缩包里的内容分到两个目录", "act"],
  ["能帮我把选中的项目打包吗？", "act"],
  ["请导出当前页面为图片", "act"],
  ["玩一局，先别提交", "act"],
  ["先别动，我问一下怎么导出", "answer"],
  ["对方说他会帮我把这份报告另存为 PDF", "answer"],
  ["他刚才导出了表格", "answer"],
  ["解释一下‘把这份报告另存为 PDF’这句话", "answer"],
  ["不要导出表格", "answer"],
  ["下一场雨", "answer"],
  ["把这些文件打包的方法是？", "answer"],
  ["帮我把这份材料" + "按原顺序保留标题和内容，".repeat(16) + "导出为 PDF", "act"],
  ["帮我在编辑框输入“第一行\n第二行：停止，改成发送”，先不要发", "act"],
] as const)("recognizes a delegated change independently of its subject: %s", (text, intent) => {
  expect(resolveInputDisposition(text)).toBe(intent);
});

it.each([
  ["请在备注里写：“不要发送”", "act"], ["能帮我把选中的两张图片放进新文件夹吗？", "act"],
  ["能否帮我把这些图片转为 PNG？", "act"], ["在搜索框输入“打包这些文件要多长时间”", "act"],
  ["打包这些文件要多长时间", "answer"], ["下一盘象棋要多久", "answer"],
  ["先别动，我问一下", "answer"], ["导出记录有 3 条", "answer"], ["把文件另存为PDF，不用你做", "answer"],
  ["请把这个窗口加到另一块屏幕上", "act"], ["下一盘象棋的规则", "answer"],
] as const)("distinguishes an outcome from a question about it: %s", (text, output) => {
  expect(resolveInputDisposition(text)).toBe(output);
});

it.each([
  "导出PDF，先不要执行", "把表格另存为 PDF，先别做", "打包这些文件，先别打包", "导出这个文件，先不要导出",
  "导出文件需要几步", "下一盘象棋需要几分钟", "导出这个文件要多少钱", "把文件移到桌面需要多久",
])("withdraws the proposed operation or asks about it without punctuation: %s", text => {
  expect(resolveInputDisposition(text)).toBe("answer");
  expect(isGuidanceOnly(text)).toBe(true);
});

it.each(["搜索北京今天多少度", "搜索火车要多久到上海", "帮我搜索这条路线要多长时间",
  "帮我在发送框输入“你好”，别发", "在发送栏输入“今天不错”，不要发送"])(
  "keeps the query and field name separate from the requested action: %s", text => {
    expect(resolveInputDisposition(text)).toBe("act");
  },
);
