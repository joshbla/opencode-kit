import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export function chromePlatform(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin": return "Macintosh; Intel Mac OS X 10_15_7";
    case "win32": return "Windows NT 10.0; Win64; x64";
    case "linux": return "X11; Linux x86_64";
    default: throw new Error(`Unsupported Chrome platform: ${platform}`);
  }
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

export function findChrome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env,
  home = homedir(), exists = executable): string {
  let paths: string[];
  switch (platform) {
    case "darwin":
      paths = ["/Applications", posix.join(home, "Applications")].map(dir =>
        posix.join(dir, "Google Chrome.app/Contents/MacOS/Google Chrome"));
      break;
    case "win32":
      paths = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA, env.LocalAppData]
        .filter((dir): dir is string => dir !== undefined && win32.isAbsolute(dir))
        .map(dir => win32.join(dir, "Google", "Chrome", "Application", "chrome.exe"));
      break;
    case "linux": {
      const dirs = new Set([...(env.PATH ?? "").split(":").filter(posix.isAbsolute), "/usr/bin"]);
      paths = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]
        .flatMap(name => Array.from(dirs, dir => posix.join(dir, name)));
      break;
    }
    default: throw new Error(`Unsupported Chrome platform: ${platform}`);
  }
  const path = paths.find(exists);
  if (path === undefined) throw new Error(`No installed Chrome found on ${platform}`);
  return path;
}

export function readInstalledSystemChromeVersion(platform: NodeJS.Platform = process.platform, path = findChrome(platform),
  run = (file: string, args: string[], env?: NodeJS.ProcessEnv) =>
    execFileSync(file, args, { encoding: "utf8", timeout: 5000, windowsHide: true, env })): string {
  let output: string;
  switch (platform) {
    case "darwin":
      output = run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", posix.join(posix.dirname(path), "..", "Info.plist")]);
      break;
    case "win32":
      output = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "(Get-Item -LiteralPath $env:OPENCODE_CHROME_PATH).VersionInfo.ProductVersion"],
        { ...process.env, OPENCODE_CHROME_PATH: path });
      break;
    case "linux": output = run(path, ["--version"]); break;
    default: throw new Error(`Unsupported Chrome platform: ${platform}`);
  }
  const version = output.match(/\b\d+(?:\.\d+){3}\b/)?.[0];
  if (!version) throw new Error(`Cannot read Chrome version from ${path}`);
  return version;
}
