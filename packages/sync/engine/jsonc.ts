/** Turns JSON with `//` and block comments and trailing commas into plain JSON, keeping every line where it was. */
export function stripJsonc(source: string): string {
  let output = ""
  let index = source.charCodeAt(0) === 0xfeff ? 1 : 0
  /** Where the last value or punctuation character landed in `output`. */
  let last = -1
  let comma = -1
  while (index < source.length) {
    const char = source[index]
    if (char === "\"") {
      const start = index++
      while (index < source.length && source[index] !== "\"") index += source[index] === "\\" ? 2 : 1
      if (index >= source.length) throw new Error("JSONC has an unterminated string")
      index++
      output += source.slice(start, index)
      last = output.length - 1
      comma = -1
    } else if (char === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index++
    } else if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2)
      if (end === -1) throw new Error("JSONC has an unterminated comment")
      // A comment separates tokens, as a space does.
      output += ` ${source.slice(index, end).replace(/[^\r\n]/g, "")}`
      index = end + 2
    } else {
      // Only a comma that follows a value is a trailing comma; `[,]` and `[1,,]` stay invalid.
      if ((char === "]" || char === "}") && comma !== -1) output = `${output.slice(0, comma)} ${output.slice(comma + 1)}`
      const afterValue = last !== -1 && !"[{,:".includes(output[last])
      output += char
      if (!/\s/.test(char)) {
        last = output.length - 1
        comma = char === "," && afterValue ? last : -1
      }
      index++
    }
  }
  return output
}

export function parseJsonc(source: string): unknown {
  return JSON.parse(stripJsonc(source))
}
