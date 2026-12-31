import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveHelperCacheDir } from "@opencode-kit/core/runtime"
import type { ProcessRow } from "./process.ts"

function systemRoot() {
  const root = process.env.SystemRoot
  if (!root || !isAbsolute(root)) throw new Error("Windows ACP requires an absolute SystemRoot")
  return root
}

/** Build once per source revision with Windows' inbox .NET Framework compiler, outside the watched plugin tree. */
export function supervisor() {
  const source = fileURLToPath(new URL("./windows-job.cs", import.meta.url))
  const directory = resolveHelperCacheDir(
    "agy-acp",
    fileURLToPath(new URL("../../../.local/agy-acp", import.meta.url)),
  )
  const flags = ["/nologo", "/noconfig", "/platform:x64", "/target:winexe", "/r:System.dll"]
  const digest = createHash("sha256").update(flags.join(" ")).update(readFileSync(source)).digest("hex")
  const target = join(directory, `${digest}.exe`)
  if (existsSync(target)) return target
  const compiler = join(systemRoot(), "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  mkdirSync(directory, { recursive: true })
  const temp = join(directory, `${randomUUID()}.exe`)
  try {
    const built = spawnSync(compiler, [...flags, `/out:${temp}`, source],
      { cwd: directory, windowsHide: true, encoding: "utf8", timeout: 30_000 })
    if (built.status !== 0) throw new Error(`Cannot build Windows ACP supervisor with ${compiler}: ${built.error ?? built.stdout + built.stderr}`)
    try { renameSync(temp, target) } catch (error) {
      if (!existsSync(target)) throw error // Another service may have finished the same build first.
    }
    return target
  } finally { rmSync(temp, { force: true }) }
}

/** Only explicit diagnostics use this snapshot. Shutdown relies exclusively on the kernel job. */
export function windowsProcesses(): ProcessRow[] {
  const shell = join(systemRoot(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8
    Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name -ErrorAction Stop |
    Where-Object CreationDate | ForEach-Object {
      [pscustomobject]@{pid=$_.ProcessId; parent=$_.ParentProcessId; start=$_.CreationDate.ToFileTimeUtc().ToString(); command=$_.Name}
    } | ConvertTo-Json -Compress`
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 ** 2 })
  if (result.status !== 0) throw new Error(`Cannot list Windows processes: ${result.error ?? result.stderr}`)
  return JSON.parse(result.stdout)
}
