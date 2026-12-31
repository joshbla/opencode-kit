#!/usr/bin/env node
// The pinned Playwright CLI with per-agent sessions, Chrome for Testing default, 60 FPS video defaults, serialized per-session access, and output outside projects.
import { findChrome, readInstalledSystemChromeVersion, chromePlatform } from "./chrome.ts";
export { findChrome, readInstalledSystemChromeVersion };
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_VIDEO_FPS = 60;
export const DEFAULT_BROWSER = "chromium";
export const DEFAULT_CODEGEN = "none";
export const DEFAULT_LOCK_TIMEOUT_MS = 120_000;
export const DEFAULT_LOCK_POLL_MS = 50;

const STALE_LOCK_GRACE_MS = 5_000;
const EXTRA_BOOLEAN_OPTIONS = ["all", "g", "help", "json", "raw", "version"] as const;
const NON_LOCKED_COMMANDS = new Set(["list", "install", "install-browser", "close-all", "kill-all"]);

interface PlaywrightCliParserDeps {
  playwrightCoreDir: string;
  minimist: (argv: readonly string[], opts: { boolean: string[]; string: string[] }) => Record<string, unknown> & { _: string[] };
  booleanOptions: string[];
}

let cachedParserDeps: PlaywrightCliParserDeps | undefined;

function loadCliParserDeps(): PlaywrightCliParserDeps {
  if (cachedParserDeps !== undefined) return cachedParserDeps;
  const cliRequire = createRequire(createRequire(import.meta.url).resolve("@playwright/cli/package.json"));
  const playwrightCoreDir = dirname(cliRequire.resolve("playwright-core/package.json"));
  // Load only the leaf parser/help files, never playwright-core's top-level index,
  // so PLAYWRIGHT_BROWSERS_PATH can be sanitized before registryDirectory initializes.
  const help = cliRequire(join(playwrightCoreDir, "lib/tools/cli-client/help.json")) as {
    booleanOptions: string[];
  };
  const { minimist } = cliRequire(join(playwrightCoreDir, "lib/tools/cli-client/minimist.js")) as {
    minimist: PlaywrightCliParserDeps["minimist"];
  };
  cachedParserDeps = {
    playwrightCoreDir,
    minimist,
    booleanOptions: [...help.booleanOptions, ...EXTRA_BOOLEAN_OPTIONS],
  };
  return cachedParserDeps;
}

export interface ParsedCliArgs {
  command: string | undefined;
  isHelpOrVersion: boolean;
  explicitSession: string | undefined;
  explicitBrowser: string | undefined;
  hasExplicitConfig: boolean;
  hasExplicitFps: boolean;
  realUserAgent: boolean;
  deviceValue: string | undefined;
  strippedArgs: string[];
}

function lastNonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string") return value !== "" ? value : undefined;
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i -= 1) {
      if (typeof value[i] === "string" && value[i] !== "") return value[i] as string;
    }
  }
  return undefined;
}

function stripRealUaFlag(args: readonly string[]): { strippedArgs: string[]; realUserAgent: boolean } {
  const doubleDashIndex = args.indexOf("--");
  const optionEnd = doubleDashIndex === -1 ? args.length : doubleDashIndex;
  const strippedArgs: string[] = [];
  let realUserAgent = false;
  for (let i = 0; i < args.length; i += 1) {
    if (i < optionEnd && args[i] === "--real-ua") {
      realUserAgent = true;
      continue;
    }
    strippedArgs.push(args[i]);
  }
  return { strippedArgs, realUserAgent };
}

// Parse launcher-relevant flags using @playwright/cli's own minimist + help.json
// so precedence (-s vs --session, --help false, --) matches the CLI itself.
export function parseCliArgs(args: readonly string[]): ParsedCliArgs {
  const { strippedArgs, realUserAgent } = stripRealUaFlag(args);
  const { minimist, booleanOptions } = loadCliParserDeps();
  const parsed = minimist(strippedArgs, { boolean: booleanOptions, string: ["_"] });

  // Mirror program.js: `if (args.s) { args.session = args.s; delete args.s; }`
  const rawSession = parsed.s ? parsed.s : parsed.session;
  const command = parsed._[0];
  const isHelpOrVersion = Boolean(parsed.version || parsed.v || parsed.help || parsed.h || command === undefined);

  return {
    command,
    isHelpOrVersion,
    explicitSession: lastNonEmptyString(rawSession),
    explicitBrowser: lastNonEmptyString(parsed.browser),
    hasExplicitConfig: parsed.config !== undefined,
    hasExplicitFps: parsed.fps !== undefined,
    realUserAgent,
    deviceValue: lastNonEmptyString(parsed.device),
    strippedArgs,
  };
}

// Default `video-start` to 60 FPS so headless recordings match Chromium's 60 Hz
// virtual compositor instead of Playwright's 25 FPS default. Explicit `--fps`
// overrides and help/version invocations pass through unchanged.
export function applyDefaultVideoStartFps(args: readonly string[]): string[] {
  const parsed = parseCliArgs(args);
  if (parsed.isHelpOrVersion || parsed.command !== "video-start" || parsed.hasExplicitFps) {
    return [...args];
  }

  const doubleDashIndex = args.indexOf("--");
  const injected = ["--fps", String(DEFAULT_VIDEO_FPS)];
  if (doubleDashIndex === -1) return [...args, ...injected];
  return [...args.slice(0, doubleDashIndex), ...injected, "--", ...args.slice(doubleDashIndex + 1)];
}

export function needsSessionLock(parsed: ParsedCliArgs): boolean {
  return !parsed.isHelpOrVersion && parsed.command !== undefined && !NON_LOCKED_COMMANDS.has(parsed.command);
}

export function resolveLockTargetSession(parsed: ParsedCliArgs, opencodeSessionId: string): string {
  return parsed.explicitSession !== undefined ? parsed.explicitSession : opencodeSessionId;
}

function expandHome(filePath: string, homeDir: string): string {
  if (filePath === "~") return homeDir;
  if (filePath.startsWith("~/")) return join(homeDir, filePath.slice(2));
  return filePath;
}

// The OpenCode MCP Firefox installation keeps its own pinned Firefox directory
// at `~/.local/share/opencode/playwright-browsers`. If an agent shell inherited
// `PLAYWRIGHT_BROWSERS_PATH` pointing there, clear it so `@playwright/cli` uses
// Playwright's standard browser cache (which holds Chrome for Testing).
export function shouldClearInheritedBrowsersPath(browsersPath: string | undefined, homeDir: string): boolean {
  if (browsersPath === undefined) return false;
  const trimmed = browsersPath.trim();
  if (trimmed === "") return true;
  const mcpFirefoxCache = resolve(homeDir, ".local/share/opencode/playwright-browsers");
  return resolve(expandHome(trimmed, homeDir)) === mcpFirefoxCache;
}

export function isSystemChromeBrowser(browser: string): boolean {
  return (
    browser === "chrome" ||
    browser === "chrome-beta" ||
    browser === "chrome-canary" ||
    browser === "chrome-dev"
  );
}

export interface LaunchPlanInput {
  platform?: NodeJS.Platform;
  args: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  homeDir: string;
  readChromiumVersion: () => string;
  readSystemChromeVersion: () => string;
}

export interface LaunchPlan {
  parsed: ParsedCliArgs;
  finalArgs: string[];
  envUpdates: Record<string, string>;
  envDeletes: string[];
}

export function buildLaunchPlan(input: LaunchPlanInput): LaunchPlan {
  const session = input.env.OPENCODE_SESSION_ID;
  if (session === undefined || session === "") {
    throw new Error("playwright-cli: OPENCODE_SESSION_ID is not set; run this from an OpenCode agent shell.");
  }

  const parsed = parseCliArgs(input.args);
  const envUpdates: Record<string, string> = {
    PLAYWRIGHT_CLI_SESSION: session,
    // Without this, snapshots and screenshots land in a .playwright-cli folder inside the project.
    PLAYWRIGHT_MCP_OUTPUT_DIR: join(input.homeDir, ".local/share/opencode/browser-output/playwright-cli", session),
  };
  const envDeletes: string[] = [];

  if (shouldClearInheritedBrowsersPath(input.env.PLAYWRIGHT_BROWSERS_PATH, input.homeDir)) {
    envDeletes.push("PLAYWRIGHT_BROWSERS_PATH");
  }

  // Suppress `### Ran Playwright code` echoing (notably `run-code` echoing the full
  // submitted script) while preserving `--raw`, `--json`, results, and errors.
  const existingCodegen = input.env.PLAYWRIGHT_MCP_CODEGEN;
  if (existingCodegen === undefined || existingCodegen.trim() === "") {
    envUpdates.PLAYWRIGHT_MCP_CODEGEN = DEFAULT_CODEGEN;
  }

  // Default `open` to Playwright's isolated Chrome for Testing (`chromium`) instead
  // of system Chrome. On macOS, loginwindow force-quits headless system Chrome at ~30s
  // when Google Chrome is disabled under Login Items -> Allow in the Background.
  const existingEnvBrowser = input.env.PLAYWRIGHT_MCP_BROWSER;
  const hasExistingEnvBrowser = existingEnvBrowser !== undefined && existingEnvBrowser.trim() !== "";
  if (
    !parsed.isHelpOrVersion &&
    parsed.command === "open" &&
    parsed.explicitBrowser === undefined &&
    !parsed.hasExplicitConfig &&
    !hasExistingEnvBrowser
  ) {
    envUpdates.PLAYWRIGHT_MCP_BROWSER = DEFAULT_BROWSER;
  }

  // Opt-in only: headless Chromium/Chrome announces itself as HeadlessChrome, which
  // some bot checks reject. Present an ordinary Chrome user agent matching the
  // browser binary actually being launched.
  if (parsed.realUserAgent) {
    const effectiveBrowser =
      parsed.explicitBrowser !== undefined
        ? parsed.explicitBrowser
        : hasExistingEnvBrowser
          ? existingEnvBrowser.trim()
          : DEFAULT_BROWSER;
    const version = isSystemChromeBrowser(effectiveBrowser)
      ? input.readSystemChromeVersion()
      : input.readChromiumVersion();
    const major = version.trim().split(".")[0];
    envUpdates.PLAYWRIGHT_MCP_USER_AGENT = `Mozilla/5.0 (${chromePlatform(input.platform)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }

  const finalArgs = applyDefaultVideoStartFps(parsed.strippedArgs);

  return { parsed, finalArgs, envUpdates, envDeletes };
}

export function readBundledChromiumVersion(): string {
  const { playwrightCoreDir } = loadCliParserDeps();
  const browsersJsonPath = join(playwrightCoreDir, "browsers.json");
  const manifest = JSON.parse(readFileSync(browsersJsonPath, "utf8")) as {
    browsers: Array<{ name: string; browserVersion?: string }>;
  };
  const chromiumEntry = manifest.browsers.find((entry) => entry.name === "chromium");
  if (chromiumEntry === undefined || chromiumEntry.browserVersion === undefined || chromiumEntry.browserVersion === "") {
    throw new Error(`playwright-cli: chromium browserVersion missing from ${browsersJsonPath}`);
  }
  return chromiumEntry.browserVersion;
}

function rewriteDeviceArg(args: string[], matchedDevice: string): void {
  const doubleDashIndex = args.indexOf("--");
  const optionEnd = doubleDashIndex === -1 ? args.length : doubleDashIndex;
  for (let i = optionEnd - 1; i >= 0; i -= 1) {
    if (args[i].startsWith("--device=")) {
      args[i] = `--device=${matchedDevice}`;
      return;
    }
    if (args[i] === "--device" && i + 1 < optionEnd) {
      args[i + 1] = matchedDevice;
      return;
    }
  }
}

export interface SessionLockMetadata {
  pid: number;
  token: string;
  session: string;
  command: string;
  acquiredAt: number;
}

export interface SessionLockHandle {
  lockPath: string;
  token: string;
  release: () => void;
}

export interface AcquireSessionLockOptions {
  lockDir: string;
  sessionName: string;
  command: string;
  timeoutMs?: number;
  pollMs?: number;
  staleGraceMs?: number;
  isPidAlive?: (pid: number) => boolean;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function sessionLockPath(lockDir: string, sessionName: string): string {
  const digest = createHash("sha256").update(sessionName).digest("hex").slice(0, 24);
  return join(lockDir, `${digest}.lock`);
}

function inspectRegularLockFile(filePath: string): { mtimeMs: number } | undefined {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile()) {
      throw new Error(`playwright-cli: refusing unexpected non-file at lock path ${filePath}`);
    }
    return { mtimeMs: st.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function readLockMetadata(lockPath: string): SessionLockMetadata | undefined {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SessionLockMetadata>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.token === "string" &&
      typeof parsed.session === "string" &&
      typeof parsed.command === "string" &&
      typeof parsed.acquiredAt === "number"
    ) {
      return parsed as SessionLockMetadata;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function readReclaimerPid(reclaimPath: string): number | undefined {
  try {
    const parsed = JSON.parse(readFileSync(reclaimPath, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : undefined;
  } catch {
    return undefined;
  }
}

function tryReclaimStaleLock(
  lockPath: string,
  expectedToken: string | undefined,
  staleGraceMs: number,
  isPidAlive: (pid: number) => boolean,
): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimPayload = `${JSON.stringify({ pid: process.pid, acquiredAt: Date.now() })}\n`;
  try {
    writeFileSync(reclaimPath, reclaimPayload, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const reclaimStat = inspectRegularLockFile(reclaimPath);
    if (reclaimStat === undefined) return false;
    const reclaimerPid = readReclaimerPid(reclaimPath);
    // Never preempt a live reclaimer by age alone; clear only dead PIDs or corrupt files past grace.
    const reclaimStale =
      reclaimerPid !== undefined
        ? !isPidAlive(reclaimerPid)
        : Date.now() - reclaimStat.mtimeMs >= staleGraceMs;
    if (reclaimStale) {
      try {
        unlinkSync(reclaimPath);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
      }
    }
    return false;
  }

  try {
    const lockStat = inspectRegularLockFile(lockPath);
    if (lockStat === undefined) return false;
    const current = readLockMetadata(lockPath);
    if (current !== undefined) {
      if (expectedToken !== undefined && current.token !== expectedToken) return false;
      if (isPidAlive(current.pid)) return false;
      unlinkSync(lockPath);
      return true;
    }
    if (Date.now() - lockStat.mtimeMs >= staleGraceMs) {
      unlinkSync(lockPath);
      return true;
    }
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  } finally {
    try {
      unlinkSync(reclaimPath);
    } catch {
      // Ignore if already removed.
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

// Serialize concurrent `playwright-cli` invocations targeting the same CLI session
// so parallel shell calls cannot race on the daemon socket or stomp on an active `open`.
export async function acquireSessionLock(options: AcquireSessionLockOptions): Promise<SessionLockHandle> {
  const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : DEFAULT_LOCK_TIMEOUT_MS;
  const pollMs = options.pollMs !== undefined ? options.pollMs : DEFAULT_LOCK_POLL_MS;
  const staleGraceMs = options.staleGraceMs !== undefined ? options.staleGraceMs : STALE_LOCK_GRACE_MS;
  const isPidAlive = options.isPidAlive !== undefined ? options.isPidAlive : defaultIsPidAlive;

  mkdirSync(options.lockDir, { recursive: true });
  const lockPath = sessionLockPath(options.lockDir, options.sessionName);
  const token = randomUUID();
  const metadata: SessionLockMetadata = {
    pid: process.pid,
    token,
    session: options.sessionName,
    command: options.command,
    acquiredAt: Date.now(),
  };
  const payload = `${JSON.stringify(metadata)}\n`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      writeFileSync(lockPath, payload, { flag: "wx", mode: 0o600 });
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        const st = inspectRegularLockFile(lockPath);
        if (st === undefined) return;
        const current = readLockMetadata(lockPath);
        if (current !== undefined && current.token === token) {
          try {
            unlinkSync(lockPath);
          } catch {
            // Ignore if already removed.
          }
        }
      };
      return { lockPath, token, release };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const lockStat = inspectRegularLockFile(lockPath);
    let holder: SessionLockMetadata | undefined;
    let reclaimed = false;
    if (lockStat !== undefined) {
      holder = readLockMetadata(lockPath);
      if (holder !== undefined && !isPidAlive(holder.pid)) {
        reclaimed = tryReclaimStaleLock(lockPath, holder.token, staleGraceMs, isPidAlive);
      } else if (holder === undefined && Date.now() - lockStat.mtimeMs >= staleGraceMs) {
        reclaimed = tryReclaimStaleLock(lockPath, undefined, staleGraceMs, isPidAlive);
      }
    }

    if (Date.now() >= deadline) {
      const holderDesc =
        holder !== undefined
          ? `held by pid ${holder.pid} running '${holder.command}'`
          : `lock file ${lockPath}`;
      throw new Error(
        `playwright-cli: timed out after ${timeoutMs}ms waiting for session lock '${options.sessionName}' (${holderDesc}).`,
      );
    }

    if (!reclaimed && lockStat !== undefined) {
      await sleep(pollMs);
    }
  }
}

export async function runPlaywrightCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  let plan: LaunchPlan;
  try {
    plan = buildLaunchPlan({
      args: argv,
      env: process.env,
      homeDir: homedir(),
      readChromiumVersion: readBundledChromiumVersion,
      readSystemChromeVersion: readInstalledSystemChromeVersion,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  // Apply env sanitization BEFORE loading playwright-core so registryDirectory
  // does not capture an inherited Firefox-only PLAYWRIGHT_BROWSERS_PATH.
  for (const key of plan.envDeletes) {
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(plan.envUpdates)) {
    process.env[key] = value;
  }

  // The CLI silently falls back to a desktop window for a device name with the wrong
  // case (its own help suggests "iphone 15"), so match names case-insensitively and
  // reject unknown ones.
  const finalArgs = [...plan.finalArgs];
  if (plan.parsed.deviceValue !== undefined) {
    const requested = plan.parsed.deviceValue;
    const playwright = createRequire(createRequire(import.meta.url).resolve("@playwright/cli/package.json"))("playwright-core");
    const names = Object.keys(playwright.devices as Record<string, unknown>);
    const match = names.find((name) => name.toLowerCase() === requested.trim().toLowerCase());
    if (match === undefined) {
      const hint = names.filter((name) => name.toLowerCase().includes(requested.trim().toLowerCase().split(" ")[0]));
      console.error(
        `playwright-cli: unknown device ${JSON.stringify(requested)}.${hint.length > 0 ? ` Similar: ${hint.slice(0, 12).join(", ")}.` : ""}`,
      );
      process.exit(1);
    }
    rewriteDeviceArg(finalArgs, match);
  }

  process.argv.splice(2, process.argv.length - 2, ...finalArgs);

  if (needsSessionLock(plan.parsed)) {
    const targetSession = resolveLockTargetSession(plan.parsed, plan.envUpdates.PLAYWRIGHT_CLI_SESSION);
    const lockDir = join(homedir(), ".local/share/opencode/playwright-cli-locks");
    try {
      const lock = await acquireSessionLock({
        lockDir,
        sessionName: targetSession,
        command: plan.parsed.command!,
      });
      // Release synchronously on exit because @playwright/cli invokes program()
      // fire-and-forget and calls process.exit() directly on several code paths.
      process.on("exit", () => {
        lock.release();
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  }

  // @ts-expect-error The CLI entry point ships no type declarations.
  await import("@playwright/cli/playwright-cli.js");
}

if (import.meta.main) await runPlaywrightCli();
