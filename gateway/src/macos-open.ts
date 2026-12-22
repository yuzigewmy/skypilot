import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RecordedFrame } from "./frame-fence.js";

const execFileAsync = promisify(execFile);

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
  const appName = name ? validateMacAppName(name) : url ? activeBrowser : undefined;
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
