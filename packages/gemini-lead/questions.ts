// agy's questions to the user as OpenCode's question form. agy sends them as ACP elicitations
// (https://agentclientprotocol.com/protocol/v1/elicitation), whose schemas are flat objects of simple fields.
import type { Plugin } from "@opencode/plugin"
import type { Elicitation } from "./acp/client.ts"
import type { Json, Params } from "./acp/connection.ts"

type FormInput = Parameters<Plugin.Context["session"]["form"]["create"]>[0]
export type QuestionFields = FormInput["fields"]
type Field = QuestionFields[number]
type Option = { value: string; label: string; description?: string }

const FORMATS = ["email", "uri", "date", "date-time"] as const

const isObject = (value: unknown): value is Params => typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: Json | undefined) => typeof value === "string" && value.trim() !== "" ? value : undefined
const present = <T extends object>(values: T) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> }
const number = (value: Json | undefined) => typeof value === "number" ? value : undefined

/** The choices of a plain (`enum`) or titled (`oneOf`, `anyOf`) list. Undefined if it is not a list of distinct strings. */
function choices(plain: Json | undefined, titled: Json | undefined): Option[] | undefined {
  const list = titled === undefined ? plain : titled
  if (!Array.isArray(list) || list.length === 0) return undefined
  const options: Option[] = []
  for (const item of list) {
    const value = titled === undefined ? item : isObject(item) ? item.const : undefined
    if (typeof value !== "string" || options.some(option => option.value === value)) return undefined
    const title = isObject(item) ? text(item.title) : undefined
    const description = isObject(item) ? text(item.description) : undefined
    options.push({ value, label: title === undefined ? value : title, ...(description === undefined ? {} : { description }) })
  }
  return options
}

/** agy checks a `pattern` itself; running one it supplies here could hang the service. */
function toField(key: string, schema: Json | undefined, required: boolean): Field | undefined {
  if (!isObject(schema)) return undefined
  const base = { key, required, ...present({ title: text(schema.title), description: text(schema.description) }) }
  switch (schema.type) {
    case "string": {
      const initial = typeof schema.default === "string" ? schema.default : undefined
      if (schema.enum !== undefined || schema.oneOf !== undefined) {
        const options = choices(schema.enum, schema.oneOf)
        return options && { ...base, type: "string", options, custom: false, ...present({ default: options.some(option => option.value === initial) ? initial : undefined }) }
      }
      return { ...base, type: "string", ...present({ format: FORMATS.find(format => format === schema.format), minLength: number(schema.minLength), maxLength: number(schema.maxLength), default: initial }) }
    }
    case "array": {
      const items = isObject(schema.items) ? schema.items : {}
      if (items.type !== undefined && items.type !== "string") return undefined
      const options = choices(items.enum, items.anyOf)
      const initial = Array.isArray(schema.default) ? schema.default.filter(item => typeof item === "string" && options?.some(option => option.value === item)) as string[] : undefined
      return options && { ...base, type: "multiselect", options, custom: false, ...present({ minItems: number(schema.minItems), maxItems: number(schema.maxItems), default: initial }) }
    }
    case "number":
    case "integer":
      return { ...base, type: schema.type, ...present({ minimum: number(schema.minimum), maximum: number(schema.maximum), default: number(schema.default) }) }
    case "boolean":
      return { ...base, type: "boolean", ...present({ default: typeof schema.default === "boolean" ? schema.default : undefined }) }
    default:
      return undefined
  }
}

/** Undefined if any part cannot be shown faithfully, because a partial form would misrepresent the question. */
export function questionFields({ message, schema }: Elicitation): QuestionFields | undefined {
  if (!isObject(schema) || schema.type !== "object" || !isObject(schema.properties)) return undefined
  const required = Array.isArray(schema.required) ? schema.required : []
  const fields: Field[] = []
  for (const [key, property] of Object.entries(schema.properties)) {
    const field = toField(key, property, required.includes(key))
    if (field === undefined) return undefined
    fields.push(field)
  }
  const [first, ...rest] = fields
  if (first === undefined) return undefined
  // OpenCode shows the first field's description as the question.
  const detail = first.description === undefined || first.description === message ? [] : [first.description]
  const question = [...(message.trim() === "" ? [] : [message]), ...detail].join("\n\n")
  return [question === "" ? first : { ...first, description: question }, ...rest]
}
