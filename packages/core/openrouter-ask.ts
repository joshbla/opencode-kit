import { readFile } from "node:fs/promises"

export const endpoint = "https://openrouter.ai/api/v1/chat/completions"
export type Post = (url: string, init: RequestInit) => Promise<Response>

/** Sends one Chat Completions request with the key read from `apiKeyFile` and returns the answer text and reported cost. */
export async function askOpenRouter(post: Post, apiKeyFile: string, request: Record<string, unknown>, signal: AbortSignal) {
  const apiKey = (await readFile(apiKeyFile, "utf8")).trim()
  const response = await post(endpoint, {
    method: "POST",
    signal,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "HTTP-Referer": "", "X-Title": "" },
    body: JSON.stringify({ ...request, usage: { include: true } }),
  })
  const body = await response.json().catch(error => {
    if (error instanceof SyntaxError) throw new Error(`OpenRouter ${response.status}: invalid JSON response`)
    throw error
  }) as {
    error?: { message?: unknown }
    choices?: { finish_reason?: unknown; message?: { content?: unknown } }[]
    usage?: { cost?: unknown }
  } | null
  // Responses can contain large reasoning blocks even when the answer is empty.
  if (!response.ok || body?.error !== undefined) {
    const message = body?.error?.message
    if (typeof message !== "string" || !message.trim()) throw new Error(`OpenRouter ${response.status}: request failed`)
    throw new Error(`OpenRouter ${response.status}: ${message.length > 300 ? message.slice(0, 300) + "..." : message}`)
  }
  const choice = body?.choices?.[0]
  const answer = choice?.message?.content
  const cost = typeof body?.usage?.cost === "number" ? body.usage.cost : undefined
  if (typeof answer !== "string" || answer.trim() === "") {
    const reason = choice?.finish_reason === "length" ? ": output limit reached" : ""
    throw new Error(`OpenRouter returned no answer${reason}${cost === undefined ? "" : ` (cost $${cost.toFixed(4)})`}`)
  }
  return { answer: answer.trim(), cost }
}
