import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { RecordedFrame } from "./frame-fence.js";
import type { AXControl, NormalizedPoint } from "./protocol.js";

const execFileAsync = promisify(execFile);

const browsers = new Map([
  ["com.apple.safari", "Safari"], ["com.google.chrome", "Google Chrome"],
  ["company.thebrowser.browser", "Arc"], ["com.microsoft.edgemac", "Microsoft Edge"],
  ["com.brave.browser", "Brave Browser"], ["org.mozilla.firefox", "Firefox"],
]);

export function browserForBundleId(bundleId: string | undefined): string | undefined {
  return browsers.get(bundleId?.toLowerCase() ?? "");
}

export const localizedApplications = new Map([
  ["Maps", { title: "地图", bundleId: "com.apple.Maps" }],
  ["Photos", { title: "照片", bundleId: "com.apple.Photos" }],
  ["Weather", { title: "天气", bundleId: "com.apple.weather" }],
  ["QQMusic", { title: "QQ音乐", bundleId: "com.tencent.QQMusicMac" }],
]);

// macOS accepts arbitrary prose as an app name. Require an exact known or installed name.
const applications = new Map([
  ...browsers.values(), "Finder", "Notes", "Mail", "Calendar", "Contacts", "Reminders",
  ...localizedApplications.keys(), "Music", "Messages", "Preview", "Calculator", "System Settings",
  "TextEdit", "Terminal", "Xcode", "Visual Studio Code", "Cursor", "Slack", "WeChat",
  "Spotify", "Pages", "Numbers", "Keynote", "Microsoft Word", "Microsoft Excel",
].map(name => [name.toLowerCase(), name]));
for (const [name, app] of [
  ["chrome", "Google Chrome"], ["edge", "Microsoft Edge"], ["brave", "Brave Browser"],
  ["微信", "WeChat"], ["备忘录", "Notes"], ["访达", "Finder"], ["日历", "Calendar"],
  ["邮件", "Mail"], ["终端", "Terminal"], ["计算器", "Calculator"], ["系统设置", "System Settings"],
  ["qq 音乐", "QQMusic"], ["qq music", "QQMusic"],
] as const) applications.set(name, app);
for (const [app, { title }] of localizedApplications) applications.set(title.toLowerCase(), app);

export function canonicalApplicationName(name: string): string {
  return applications.get(name.toLowerCase()) ?? name;
}

export function isKnownApplication(name: string): boolean {
  return applications.has(name.toLowerCase());
}

export function isMissingApplication(error: unknown, appName: string): boolean {
  if (!(error instanceof Error) || !("stderr" in error) || typeof error.stderr !== "string") return false;
  const diagnostic = error.stderr.trim();
  return diagnostic === `Unable to find application named '${appName}'` ||
    diagnostic === `Unable to find application named “${appName}”` ||
    diagnostic === `找不到名为“${appName}”的应用程序`;
}

// Spotlight's display name can differ from the .app filename used by open -a.
export async function findSpotlightApplications(appName: string): Promise<string[]> {
  const name = validateMacAppName(appName);
  const names = new Set([name, name.replaceAll(" ", "")]);
  const matches = [...names].map(n => `kMDItemDisplayName == "${n}"c || kMDItemFSName == "${n}.app"c`);
  const query = `kMDItemContentType == "com.apple.application-bundle" && (${matches.join(" || ")})`;
  const { stdout } = await execFileAsync("/usr/bin/mdfind", [
    "-0", "-onlyin", "/Applications", "-onlyin", "/System/Applications", "-onlyin", `${homedir()}/Applications`, query,
  ], { timeout: 1_500 }).catch(() => ({ stdout: "" }));
  return stdout.split("\0").filter(path => path.endsWith(".app") && !path.includes(".app/"));
}

export async function launchSpotlightApplication(path: string): Promise<void> {
  await execFileAsync("/usr/bin/open", ["-a", path], { timeout: 5_000 });
}

// AXTreePruner can fold the application category into the row title. The local index
// retains the original title, so a file merely named "Maps Application" cannot qualify.
export function spotlightApplication(
  name: string, tree: string, controls: AXControl[],
): NormalizedPoint | "ambiguous" | undefined {
  const query = /^ *AX(?:Text|Search)Field (?:"[^"\n]*" )?value="([^"\n]*)"/m.exec(tree)?.[1];
  if (query !== undefined && canonicalApplicationName(query).toLowerCase() !== name.toLowerCase()) return;
  const rows = tree.matchAll(/^ *(AXRow|AXButton) "([^"\n]+)(?:" value="| )(?:Application|App|应用程序|应用)"(?: \[\w+\])* @\((\d+),(\d+)\)/gim);
  let point: NormalizedPoint | undefined;
  for (const [, role, title, rawX, rawY] of rows) {
    if (canonicalApplicationName(title!).toLowerCase() !== name.toLowerCase()) continue;
    const x = Number(rawX), y = Number(rawY);
    const matches = controls.filter(c => c.role === role && c.title === title &&
      c.bounds.x1 <= x && x <= c.bounds.x2 && c.bounds.y1 <= y && y <= c.bounds.y2);
    if (!matches.length) continue;
    if (point || matches.length > 1) return "ambiguous";
    if (!matches[0]?.enabled) return;
    point = { x, y };
  }
  return point;
}

const SAFE_APP_NAME_PATTERN = /^[\p{L}\p{N} ._-]{1,80}$/u;

export function validateMacAppName(rawAppName: unknown): string {
  if (typeof rawAppName !== "string") {
    throw new Error("appName must be a non-empty string.");
  }
  const trimmed = rawAppName.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    !SAFE_APP_NAME_PATTERN.test(trimmed)
  ) {
    throw new Error(`Invalid or unsafe application name: ${trimmed}`);
  }
  return trimmed;
}

export function validateHttpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("url must be a non-empty http(s) URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Only http:// and https:// URLs are allowed (got ${parsed.protocol}).`);
  }
  return parsed.toString();
}

// Clients predating authorize_open cannot decode the command.
export function supportsAuthorizeOpen(frame: RecordedFrame): boolean {
  return Boolean(frame.supportsApplicationOpened || frame.activeBrowser || frame.frontmostBundleId ||
    frame.sentAtNtpMs !== undefined);
}

export function resolveMacOpen(args: Record<string, unknown>, activeBrowser?: string) {
  const name = typeof args.appName === "string" ? args.appName.trim() : args.appName;
  const link = typeof args.url === "string" ? args.url.trim() : args.url;
  const url = link ? validateHttpUrl(link) : undefined;
  const appName = name ? canonicalApplicationName(validateMacAppName(name)) : url ? activeBrowser : undefined;
  if (!appName && !url) throw new Error("Provide appName and/or url.");
  return { appName, url };
}

export async function launchMacApplication(appName: string): Promise<void> {
  const safeApp = validateMacAppName(appName);
  await execFileAsync("/usr/bin/open", ["-a", safeApp], { timeout: 5_000 });
}

export async function launchMacUrl(
  url: string,
  appName?: string,
): Promise<void> {
  const safeUrl = validateHttpUrl(url);
  const args =
    appName && appName.trim().length > 0
      ? ["-a", validateMacAppName(appName), safeUrl]
      : [safeUrl];
  await execFileAsync("/usr/bin/open", args, { timeout: 5_000 });
}
