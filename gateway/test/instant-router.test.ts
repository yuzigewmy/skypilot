import { describe, expect, it } from "vitest";
import {
  InstantRouter,
  classifyTaskInterjection,
  extractCompletedLeadingClause,
  extractTargetLabelHint,
  isAbortOrCorrectionSpeech,
  isContinuationSpeech,
  isDesktopActionRequest,
  isFieldEntryRequest,
} from "../src/instant-router.js";
import { DesktopActionSchema, getActionFenceCategory } from "../src/protocol.js";
import { resolveMacOpen } from "../src/macos-open.js";

describe("InstantRouter", () => {
  const router = new InstantRouter(() => false);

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
