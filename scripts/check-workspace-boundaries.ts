// Check package boundaries directly from source, independent of npm's installed links.
import { existsSync, globSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const slash = (s: string) => s.replaceAll("\\", "/")
const source = /\.[cm]?[jt]sx?$/i
const scope = "@opencode-kit/"
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)

function contains(dir: string, path: string): boolean {
  const rel = relative(dir, path)
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)
}

type Workspace = { dir: string; name: string; isPrivate: boolean; exports: Set<string>; dependencies: Set<string> }

function discover(root: string, errors: string[]): Map<string, Workspace> {
  const manifest = (dir: string): Record<string, unknown> => {
    const file = join(dir, "package.json")
    try {
      const data: unknown = JSON.parse(readFileSync(file, "utf8"))
      if (object(data)) return data
    } catch { /* report missing and invalid manifests together */ }
    errors.push(`${slash(relative(root, file))}: missing or invalid manifest`)
    return {}
  }
  const packages = new Map<string, Workspace>()
  const workspaces = manifest(root).workspaces
  const patterns = object(workspaces) ? workspaces.packages : workspaces
  if (!Array.isArray(patterns) || !patterns.length) {
    errors.push("package.json: expected workspace patterns")
    return packages
  }
  const dirs = new Set<string>()
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || win32.isAbsolute(pattern) || slash(pattern).split("/").includes("..")) {
      errors.push(`Invalid workspace pattern: ${pattern}`)
      continue
    }
    const matches = globSync(slash(pattern), { cwd: root }).filter(p => statSync(join(root, p)).isDirectory())
    if (!matches.length) errors.push(`No workspaces match ${pattern}`)
    for (const path of matches) dirs.add(resolve(root, path))
  }
  for (const dir of dirs) {
    const label = slash(relative(root, join(dir, "package.json")))
    if (realpathSync(dir) !== dir || dir === root) {
      errors.push(`${label}: expected a real workspace directory`)
      continue
    }
    const pkg = manifest(dir)
    if (typeof pkg.name !== "string" || !pkg.name.trim() || packages.has(pkg.name)) {
      errors.push(`${label}: missing or duplicate workspace name ${pkg.name}`)
      continue
    }
    if (pkg.type !== "module") errors.push(`${label}: expected type module`)
    const dependencies = new Set<string>()
    for (const group of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies]) {
      if (object(group)) for (const [name, version] of Object.entries(group)) {
        if (typeof version === "string" && version.trim()) dependencies.add(name)
      }
    }
    const exports = new Set<string>()
    packages.set(pkg.name, { dir, name: pkg.name, isPrivate: pkg.private === true, exports, dependencies })
    if (!object(pkg.exports) || !Object.keys(pkg.exports).length) {
      errors.push(`${label}: explicit exports object required`)
      continue
    }
    for (const [key, target] of Object.entries(pkg.exports)) {
      const valid = (s: string) => s.startsWith("./") && !/[\\*%?#]/.test(s) &&
        s.slice(2).split("/").every(part => !["", ".", "..", "node_modules"].includes(part))
      if ((key !== "." && !valid(key)) || typeof target !== "string" || !valid(target)) {
        errors.push(`${label}: invalid export ${key} → ${target}; use exact relative targets without wildcards`)
        continue
      }
      const file = resolve(dir, target)
      if (!existsSync(file) || !statSync(file).isFile() || !contains(dir, realpathSync(file))) {
        errors.push(`${label}: missing or escaping export ${key} → ${target}`)
      } else exports.add(key)
    }
  }
  return packages
}

type Reference = { line: number; specifier?: string; reviewed: boolean }

/** Inspect syntax, excluding lookalike text inside comments, strings and generated fixture programs. */
export function moduleReferences(file: string, text: string): Reference[] {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const refs: Reference[] = []
  const urlPath = (node: ts.Node) => ts.isNewExpression(node) && node.expression.getText(tree) === "URL" &&
    node.arguments?.[1]?.getText(tree) === "import.meta.url" ? node.arguments[0] : undefined
  function record(arg: ts.Node) {
    const base = ts.isPropertyAccessExpression(arg) && arg.name.text === "href" ? arg.expression : arg
    const url = urlPath(base)
    if (url && ts.isStringLiteralLike(url) && source.test(url.text.split(/[?#]/)[0])) return // visited separately
    if (url) arg = url
    const line = tree.getLineAndCharacterOfPosition(arg.getStart(tree)).line + 1
    const reviewed = /\/\*\s*workspace-dynamic:\s*[^\s*][^*]*\*\/\s*$/.test(text.slice(arg.pos, arg.getStart(tree)))
    refs.push({ line, specifier: ts.isStringLiteralLike(arg) ? arg.text : undefined, reviewed })
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) record(node.moduleSpecifier)
    } else if (ts.isExternalModuleReference(node)) record(node.expression)
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) record(node.argument.literal)
    else if (ts.isCallExpression(node) && node.arguments.length) {
      const callee = node.expression.getText(tree).replaceAll(/\s/g, "")
      if (["import", "require", "require.resolve", "import.meta.resolve"].includes(callee)) record(node.arguments[0])
    } else if (ts.isNewExpression(node)) {
      const path = urlPath(node)
      if (path && ts.isStringLiteralLike(path) && source.test(path.text.split(/[?#]/)[0])) record(path)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return refs
}

export function checkWorkspaceBoundaries(directory: string): string[] {
  const root = realpathSync(directory)
  const errors: string[] = []
  const packages = discover(root, errors)

  function check(file: string, owner: Workspace | undefined, ref: Reference) {
    const fail = (reason: string) => errors.push(`${slash(relative(root, file))}:${ref.line}: ${reason}`)
    const raw = ref.specifier
    if (raw === undefined) {
      if (!ref.reviewed) fail("computed import requires a literal or /* workspace-dynamic: reason */ before the argument")
      return
    }
    let spec: string
    try { spec = slash(decodeURIComponent(raw.split(/[?#]/)[0])) }
    catch { return fail(`invalid module path ${raw}`) }
    if (win32.isAbsolute(spec) || /^file:/i.test(spec)) return fail(`absolute module path ${raw}`)
    if (/^\.{1,2}(?:\/|$)/.test(spec)) {
      const target = resolve(dirname(file), spec)
      const paths = existsSync(target) ? [target, realpathSync(target)] : [target]
      if (owner && paths.some(p => !contains(owner.dir, p))) return fail(`relative import leaves ${owner.name}: ${raw}`)
      if (!owner && paths.some(p => contains(join(root, "packages"), p) || [...packages.values()].some(pkg => contains(pkg.dir, p)))) {
        fail(`root tooling must use workspace exports: ${raw}`)
      }
      return
    }
    const parts = spec.split("/")
    const name = parts.splice(0, spec.startsWith("@") ? 2 : 1).join("/")
    const pkg = packages.get(name)
    if (!pkg && !spec.startsWith(scope)) return
    if (!pkg) return fail(`unknown workspace ${name}`)
    if (owner && !owner.isPrivate && pkg.isPrivate) return fail(`public workspace ${owner.name} cannot import private workspace ${name}`)
    if (!pkg.exports.has(parts.length ? `./${parts.join("/")}` : ".")) fail(`unexported workspace import ${raw}`)
    if (owner && owner !== pkg && !owner.dependencies.has(name)) fail(`undeclared dependency ${name} in ${owner.name}`)
  }

  function scan(dir: string, owner?: Workspace) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", ".tsbuild"].includes(entry.name)) continue
      const file = join(dir, entry.name)
      if (entry.isDirectory()) scan(file, owner)
      else if (entry.isSymbolicLink()) errors.push(`${slash(relative(root, file))}: unexpected source tree symlink`)
      else if (source.test(entry.name)) {
        for (const ref of moduleReferences(file, readFileSync(file, "utf8"))) check(file, owner, ref)
      }
    }
  }
  for (const pkg of packages.values()) {
    for (const name of pkg.isPrivate ? [] : pkg.dependencies) {
      if (packages.get(name)?.isPrivate) {
        errors.push(`${slash(relative(root, join(pkg.dir, "package.json")))}: public workspace ${pkg.name} cannot depend on private workspace ${name}`)
      }
    }
    scan(pkg.dir, pkg)
  }
  scan(join(root, "scripts"))
  return errors.sort()
}

export function runBoundaryCheck(root = fileURLToPath(new URL("../", import.meta.url))): number {
  const errors = checkWorkspaceBoundaries(root)
  for (const message of errors) console.error(message)
  if (!errors.length) console.log("Workspace boundaries passed.")
  return errors.length ? 1 : 0
}

if (import.meta.main) process.exitCode = runBoundaryCheck()
