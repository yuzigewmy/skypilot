import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { validateMacAppName } from "./macos-open.js";
import type { DesktopAction } from "./protocol.js";

export type InstantAction = Extract<DesktopAction, { kind: "scroll" | "hotkey" | "authorize_open" }>;

const browsers = new Map([
  ["com.apple.safari", "Safari"], ["com.google.chrome", "Google Chrome"],
  ["company.thebrowser.browser", "Arc"], ["com.microsoft.edgemac", "Microsoft Edge"],
  ["com.brave.browser", "Brave Browser"], ["org.mozilla.firefox", "Firefox"],
]);

export function browserForBundleId(bundleId: string | undefined): string | undefined {
  return browsers.get(bundleId?.toLowerCase() ?? "");
}

// macOS accepts arbitrary prose as an app name. Require an exact known or installed name.
const applications = new Map([
  ...browsers.values(), "Finder", "Notes", "Mail", "Calendar", "Contacts", "Reminders",
  "Photos", "Music", "Maps", "Messages", "Preview", "Calculator", "System Settings",
  "TextEdit", "Terminal", "Xcode", "Visual Studio Code", "Cursor", "Slack", "WeChat",
  "Spotify", "Pages", "Numbers", "Keynote", "Microsoft Word", "Microsoft Excel",
].map(name => [name.toLowerCase(), name]));
for (const [name, app] of [
  ["chrome", "Google Chrome"], ["edge", "Microsoft Edge"], ["brave", "Brave Browser"],
  ["微信", "WeChat"], ["备忘录", "Notes"], ["访达", "Finder"], ["日历", "Calendar"],
  ["邮件", "Mail"], ["终端", "Terminal"], ["计算器", "Calculator"], ["系统设置", "System Settings"],
] as const) applications.set(name, app);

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

export class InstantRouter {
  private last?: { action: InstantAction; at: number };

  public constructor(private readonly isInstalled = installed) {}

  public recordSuccess(action: InstantAction, at = Date.now()): void {
    this.last = { action, at };
  }

  public route(raw: string, frontmostBundleId?: string, now = Date.now()): InstantAction | undefined {
    if (raw.length > 64 || /然后|并且|顺便|再把|之后|\b(and|then|after)\b/i.test(raw)) return;
    const normalized = raw.trim().replace(/^[，。！？,.!?]+|[，。！？,.!?]+$/g, "").trim();
    const text = normalized.toLowerCase();
    if (/^(再来一次|再滚一点|继续|again|more)$/.test(text)) {
      if (!this.last || now - this.last.at > 15_000) return;
      const { action } = this.last;
      if (text === "再滚一点" && action.kind !== "scroll") return;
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
    const known = applications.get(name.toLowerCase());
    let appName: string;
    try {
      appName = validateMacAppName(known ?? name);
    } catch {
      return;
    }
    if (known || this.isInstalled(appName)) return { kind: "authorize_open", appName };
  }
}
