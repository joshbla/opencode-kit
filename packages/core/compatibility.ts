// Supported V2 hooks perform their own runtime validation; the routing reader
// prepares its required projections before providers become available. Patch
// releases are not frozen by a version string. Actual compatibility still needs
// behavioral verification: neither this range nor a schema check proves it.
export function requireV2(version: string) {
  const match = /^2\.(\d+)\.(\d+)$/.exec(version)
  if (match === null || (Number(match[1]) === 0 && Number(match[2]) < 24)) {
    throw new Error("Account plugins require stable OpenCode V2 >= 2.0.24 and < 3.0.0.")
  }
}
