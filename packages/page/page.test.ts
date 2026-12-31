import test from "node:test"
import assert from "node:assert/strict"
import type { Plugin } from "@opencode/plugin"
import { sendPage } from "@opencode-kit/core/user-attention"
import { createPagePlugin } from "./page.ts"

test("desktop-only pages have no phone, repeats, cancellation hook or credentials", async () => {
  const directory = process.cwd()
  const sent: string[] = []
  const plugin = createPagePlugin(async () => assert.fail("unexpected phone request"), async (_, message) => {
    if (message.startsWith("fail")) throw new Error("unavailable")
    sent.push(message)
  })
  type Tool = { execute(input: { level: string; reason: string }, context: { sessionID: string }): Promise<{ content: string }> }
  let tool: Tool | undefined
  const context = (desktop: boolean) => ({
    options: { desktopOnly: true, desktop }, location: { directory },
    session: { get: async ({ sessionID }: { sessionID: string }) => ({ title: "Chat", parentID: sessionID === "child" ? "root" : undefined }) },
    tool: { transform: (fn: (editor: { add(t: Tool): void }) => void) => fn({ add(t) { tool = t } }) },
  }) as unknown as Plugin.Context
  await assert.rejects(async () => { await plugin.setup(context(false)) }, /desktop banners/)
  const dispose = await plugin.setup(context(true)) as () => void
  try {
    const page = (reason: string, sessionID = "root") => tool!.execute({ level: "blocker", reason }, { sessionID })
    assert.match((await page("Review")).content, /Phone delivery is off/)
    await assert.rejects(page("fail"), /Mac banner failed/)
    await assert.rejects(page("Review", "child"), /main chats/)
    await sendPage(directory)!({ sessionID: "root", level: "issue", text: "Check" })
    assert.deepEqual(sent, ["Review\nChat", "Check\nChat"])
  } finally { dispose() }
  assert.equal(sendPage(directory), undefined)
})
