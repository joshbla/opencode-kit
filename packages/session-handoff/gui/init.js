const plugin = require("@opencode/plugin")

const RPC = "session-handoff"

module.exports = plugin.defineWindow(ctx => {
  const { Server, Tabs } = ctx.services

  // The host owns this event subscription for every connected server and is
  // expected to keep it across reconnects and service restarts (not yet
  // confirmed in Desktop; the contract documents no explicit guarantee).
  Server.OnEvent(`rpc.${RPC}.opened`, { server: "*" }).Connect(event => {
    // Every window receives the event. Check this window's tabs at delivery
    // time so moving a tab also moves the destination for its next handoff.
    const { previousSessionID, sessionID } = event.data
    if (!previousSessionID || !sessionID) return
    const tabs = Tabs.List().filter(tab => tab.server === event.serverId)
    if (!tabs.some(tab => tab.sessionId === previousSessionID)) return
    if (tabs.some(tab => tab.sessionId === sessionID)) return
    Tabs.Open({ server: event.serverId, sessionId: sessionID, focus: false })
  })
})
