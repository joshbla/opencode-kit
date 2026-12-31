import test from "node:test"
import assert from "node:assert/strict"
import { reportHeading, withLogged } from "./efficiency.ts"

test("withLogged preserves CRLF boundaries in background reports", () => {
  const report = '<background-result kind="subagent" title="worker">\r\nReport body\r\n</background-result>'
  const line = "[item-1] (project, low) avoid an unnecessary wait"
  assert.equal(
    withLogged(report, [line]),
    `<background-result kind="subagent" title="worker">\r\nReport body\r\n\r\n${reportHeading}\r\n  ${line}\r\n</background-result>`,
  )
})
