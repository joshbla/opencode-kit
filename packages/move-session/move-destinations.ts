import { homedir } from "node:os"
import { stat } from "node:fs/promises"
import { posix } from "node:path"

export type Destination = { id: string; name: string | null; directory: string; worktree: string }
export const destinationsQuery = `
  SELECT id, name, worktree AS directory, worktree FROM project WHERE id <> 'global'
  UNION
  SELECT p.id, p.name, s.directory, p.worktree FROM session s JOIN project p ON p.id = s.project_id
  UNION
  SELECT p.id, p.name, d.directory, p.worktree FROM project_directory d JOIN project p ON p.id = d.project_id
`

function key(value: string) {
  const normalized = value.replaceAll("\\", "/").replace(/\/$/, "")
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized
}

export function destinationMatches(argument: string, destinations: Destination[]): Destination[] {
  let target = argument.trim()
  if (/^(["']).*\1$/.test(target)) target = target.slice(1, -1)
  if (target.startsWith("~/")) target = `${homedir()}/${target.slice(2)}`
  const exact = destinations.filter((item) => key(item.directory) === key(target))
  return exact.length > 0 ? exact : destinations.filter((item) =>
    posix.basename(item.directory.replaceAll("\\", "/")).toLowerCase() === target.toLowerCase() ||
    (item.directory === item.worktree && item.name !== null && item.name.toLowerCase() === target.toLowerCase()),
  )
}

export function destinationFor(argument: string, destinations: Destination[]): Destination {
  const matches = destinationMatches(argument, destinations)
  if (argument.trim() !== "" && matches.length === 1) return matches[0]
  const choices = (matches.length > 0 ? matches : destinations).map((item) => item.directory).join("\n")
  throw new Error(matches.length > 1
    ? `More than one project matches. Use /move with an exact path:\n${choices}`
    : `Use /move <existing project name or path>. Known folders:\n${choices}`)
}

export async function existingDestinations(destinations: Destination[]) {
  const existing = await Promise.all(destinations.map(async (destination) => {
    try { return (await stat(destination.directory)).isDirectory() ? destination : undefined }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined
      throw error
    }
  }))
  return existing.filter((item): item is Destination => item !== undefined)
}

export function projectChoices(destinations: Destination[]) {
  return destinations.map((destination) => {
    const folder = posix.basename(destination.directory.replaceAll("\\", "/"))
    const name = destination.name !== null && destination.directory === destination.worktree
      ? destination.name : folder === "" ? destination.directory : folder
    return { destination, name }
  }).sort((a, b) => {
    const order = a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    return order === 0 ? a.destination.directory.localeCompare(b.destination.directory) : order
  })
    .map((item, index) => ({ destination: item.destination, label: `${index + 1}. ${item.name}`, description: item.destination.directory }))
}

export function literal(value: string) {
  if (value.includes("\0")) throw new Error("Invalid project path or session ID")
  return `'${value.replaceAll("'", "''")}'`
}
