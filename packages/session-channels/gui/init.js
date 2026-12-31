const plugin = require("@opencode/plugin")

const RPC = "session-channels"
const PEER_TIMEOUT = 30
const CONNECTED = "Connected (pick one to close its channel)"

module.exports = plugin.defineWindow(ctx => {
  const { Server, Servers, Sessions, Store, Dialog, Toast } = ctx.services

  // Channels between servers that were opened in this Desktop, by link. Each
  // endpoint is { serverId (Desktop's key), sessionID, directory, serverID (stable UUID) }.
  /** @type {Record<string, any>} */
  const noRoutes = {}
  const routes = Store.Value("routes", noRoutes)

  function routeFor(link) {
    const saved = routes.Get()
    return Object.keys(saved).includes(link) ? saved[link] : undefined
  }

  function forget(link) {
    routes.Set(Object.fromEntries(Object.entries(routes.Get()).filter(([key]) => key !== link)))
  }

  function isReady(key) {
    return Servers.List().some(server => server.key === key && server.state === "ready")
  }

  // Labels reach the other server's agent, and a server added by address may be named after it.
  function publicLabel(key) {
    const server = Servers.List().find(item => item.key === key)
    if (server === undefined) return "Another server"
    const { name } = server
    const address = name.includes("://") || /:\d+$/.test(name) || (key !== "local" && name === key) || (key.includes("://") && key.includes(name))
    return address ? "Another server" : name
  }

  function messageOf(error) {
    return error instanceof Error ? error.message : String(error)
  }

  // The same request Desktop's own goal plugin makes: POST /api/rpc/<id>/<method>
  // with the input wrapped in `input` and the chat's folder as its location.
  // A target without a folder uses the server's default location.
  async function call(target, method, input, timeout, retryUnavailable = true) {
    const location = target.directory === undefined ? "" : `?location%5Bdirectory%5D=${Server.EncodeUri(target.directory)}`
    const options = timeout === undefined ? { server: target.serverId } : { server: target.serverId, timeout }
    const request = () => Server.RequestAsync("POST", `/api/rpc/${RPC}/${method}${location}`, { input }, options)
    let response = await request()
    // On first access the server can still be loading this folder's plugins.
    // Only retry explicit dispatch failures, never an ambiguous delivery.
    for (let attempt = 0; retryUnavailable && attempt < 3 && response.status === 400 && response.json?.type === "rpc.unavailable"; attempt++) {
      await new Promise(resolve => setTimeout(() => resolve(true), 500))
      response = await request()
    }
    if (response.json?.type === "rpc.unavailable") {
      throw Object.assign(new Error("Check that Session channels is enabled and updated on both servers."), { rpcType: "rpc.unavailable" })
    }
    // Status 0 means nothing answered; the service's JSON errors, including
    // this plugin's `refused`, carry a `message`, but a proxy or crash may not.
    if (response.status === 0) throw new Error(response.error === undefined ? "No response from server" : response.error)
    if (!response.ok) {
      const detail = response.json && typeof response.json.message === "string"
        ? response.json.message
        : `HTTP ${response.status}`
      const rpcType = response.json && typeof response.json.type === "string" ? response.json.type : undefined
      throw Object.assign(new Error(detail), { status: response.status, rpcType })
    }
    return response.json.output
  }

  function isUnsupportedMethod(error) {
    if (!(error instanceof Error)) return false
    const rpcType = /** @type {{ rpcType?: unknown }} */ (error).rpcType
    if (rpcType === "rpc.method_not_found") return true
    const status = /** @type {{ status?: unknown }} */ (error).status
    return status === 404 && /unknown rpc method/i.test(error.message)
  }

  async function confirmEndpoint(endpoint, link) {
    try {
      await call(endpoint, "confirm", { link, sessionID: endpoint.sessionID }, PEER_TIMEOUT, false)
      return true
    } catch (error) {
      // Older remote servers predate `confirm`, and the channel is already open on both sides.
      return isUnsupportedMethod(error)
    }
  }

  async function detached(endpoint, link) {
    if (!isReady(endpoint.serverId)) return false
    try {
      await call(endpoint, "detach", { link, sessionID: endpoint.sessionID }, PEER_TIMEOUT)
      return true
    } catch {
      return false
    }
  }

  // Keep the route while either side may still hold the link so a later open can finish cleanup.
  async function detachBoth(link, route) {
    const [first, second] = await Promise.all(route.endpoints.map(endpoint => detached(endpoint, link)))
    if (first && second) forget(link)
    return first && second
  }

  const sameChat = (a, b) => a.serverID === b.serverID && a.sessionID === b.sessionID

  async function openRemote(source, target, self, peer) {
    for (const [link, route] of Object.entries(routes.Get())) {
      const [a, b] = route.endpoints
      const samePair = (sameChat(a, source) && sameChat(b, target)) || (sameChat(a, target) && sameChat(b, source))
      // Desktop keys can change with the server address. Use the endpoints just
      // resolved from the matching server UUIDs and session IDs.
      if (samePair && !(await detachBoth(link, { endpoints: [source, target] }))) {
        throw new Error("An earlier channel between these chats could not be cleaned up. Try again when both servers respond.")
      }
    }

    const { link } = await call(source, "attach", {
      sessionID: source.sessionID, serverID: target.serverID, peer, label: publicLabel(target.serverId),
    }, PEER_TIMEOUT)
    const route = { endpoints: [source, target] }
    // Saved before the other side attaches so an immediate message is answered.
    routes.Set({ ...routes.Get(), [link]: route })
    try {
      const attached = await call(target, "attach", {
        sessionID: target.sessionID, serverID: source.serverID, peer: self, label: publicLabel(source.serverId), link,
      }, PEER_TIMEOUT)
      if (attached.link !== link) throw new Error("The other server returned a different channel link.")
    } catch (error) {
      const clean = await detachBoth(link, route)
      throw new Error(clean
        ? messageOf(error)
        : `${messageOf(error)} One chat may still list the channel; close it there or try again.`)
    }
    const confirmed = await Promise.all([source, target].map(endpoint => confirmEndpoint(endpoint, link)))
    return confirmed.every(Boolean)
  }

  async function browse(session, found, key) {
    const server = Servers.List().find(item => item.key === key)
    if (server === undefined || server.state !== "ready") {
      Toast.Info("That server is offline", "Connect to it in Desktop, then try again.")
      return
    }
    const catalog = await call({ serverId: key }, "catalog", {}, PEER_TIMEOUT)
    if (catalog.serverID === found.serverID) {
      Toast.Info("That is the server this chat is on", "Use /channel here instead.")
      return
    }
    const connected = found.remote.filter(item => item.serverID === catalog.serverID).map(item => item.peer.id)
    const chats = catalog.chats.filter(chat => !connected.includes(chat.id))
    if (chats.length === 0) {
      Toast.Info(`There are no other chats to connect on ${server.name}`)
      return
    }
    const picked = await Dialog.SelectAsync({
      title: `Chats on ${server.name}`,
      placeholder: "Search chats by title or folder",
      options: chats.map(chat => ({ value: chat.id, label: chat.title, description: chat.directory, group: "Open a channel to" })),
    })
    const chat = chats.find(item => item.id === picked)
    if (chat === undefined) return
    const confirmed = await openRemote(
      { serverId: session.serverId, sessionID: session.id, directory: session.directory, serverID: found.serverID },
      { serverId: key, sessionID: chat.id, directory: chat.directory, serverID: catalog.serverID },
      found.self,
      chat,
    )
    if (confirmed) {
      Toast.Success("Channel open", `This chat and "${chat.title}" on ${server.name} can now message each other while this Desktop is connected to both servers.`)
    } else {
      Toast.Error("Channel open, confirmation failed", `This chat and "${chat.title}" on ${server.name} can now message each other, but one server did not confirm the connection. If an agent was waiting on a channel request, message it directly.`)
    }
  }

  // The other endpoint of a link this chat holds, if this Desktop opened it.
  function otherEnd(session, link) {
    const route = routeFor(link)
    if (route === undefined) return undefined
    const own = route.endpoints.findIndex(item => item.serverId === session.serverId && item.sessionID === session.id)
    return own === -1 ? undefined : route.endpoints[1 - own]
  }

  function remoteStatus(session, link) {
    const other = otherEnd(session, link)
    if (other === undefined) return " (not relayed by this Desktop)"
    return isReady(other.serverId) ? "" : " (offline)"
  }

  async function closeRemote(session, item) {
    const confirmed = await Dialog.ConfirmAsync({
      title: `Close the channel to "${item.peer.title}"?`,
      body: "Neither chat can message the other until you open it again. Messages already sent stay in both chats.",
      confirmLabel: "Close channel",
      destructive: true,
    })
    if (!confirmed) return
    await call(session, "detach", { link: item.link, sessionID: session.id })
    const other = otherEnd(session, item.link)
    if (other !== undefined && await detached(other, item.link)) {
      forget(item.link)
      Toast.Info("Channel closed", `Closed the channel to "${item.peer.title}".`)
      return
    }
    Toast.Info("Channel closed for this chat", `The other server could not be updated, so "${item.peer.title}" may still list the channel. Neither chat can message the other.`)
  }

  async function acknowledge(sender, link, messageID, status) {
    try {
      await call(sender, "ack", { link, sessionID: sender.sessionID, messageID, status }, PEER_TIMEOUT)
    } catch {
      // The sender's server owns unacknowledged messages; resending the text could deliver it twice.
    }
  }

  async function relay({ link, messageID, serverId }) {
    const route = routeFor(link)
    if (route === undefined) return
    const from = route.endpoints.findIndex(item => item.serverId === serverId)
    if (from === -1) return
    const sender = route.endpoints[from]
    const receiver = route.endpoints[1 - from]

    let checked
    try {
      if (!isReady(receiver.serverId)) throw new Error("The other server is offline.")
      checked = await call(receiver, "check", { link, sessionID: receiver.sessionID }, PEER_TIMEOUT)
      if (checked.serverID !== receiver.serverID) throw new Error("A different server answered.")
    } catch {
      // A second window may still reach the receiver. Only the window that
      // claims the message can acknowledge it; unclaimed sends expire.
      return
    }

    let claimed
    try {
      claimed = await call(sender, "claim", { link, messageID, sessionID: sender.sessionID, epoch: checked.epoch }, PEER_TIMEOUT)
    } catch {
      // Another window has the message, or the channel closed.
      return
    }

    let status = "delivered"
    try {
      await call(receiver, "receive", { link, sessionID: receiver.sessionID, messageID, text: claimed.text, epoch: claimed.epoch }, PEER_TIMEOUT)
    } catch (error) {
      status = messageOf(error).includes("agent messages since") ? "limit" : "unknown"
    }
    await acknowledge(sender, link, messageID, status)
  }

  // One message at a time per sender and link keeps a chat's messages in order.
  const waiting = new Map()

  async function enqueue(message) {
    const key = `${message.link} ${message.serverId}`
    const queue = waiting.get(key)
    if (queue !== undefined) {
      queue.push(message)
      return
    }
    const messages = [message]
    waiting.set(key, messages)
    try {
      while (messages.length > 0) await relay(messages.shift())
    } finally {
      waiting.delete(key)
    }
  }

  Server.OnEvent(`rpc.${RPC}.outbound`, { server: "*" }).Connect(event => {
    if (!event.data) return
    const { link, messageID } = event.data
    if (typeof link !== "string" || typeof messageID !== "string") return
    // Only the two servers the user connected may use a link.
    const route = routeFor(link)
    if (route === undefined || !route.endpoints.some(item => item.serverId === event.serverId)) return
    return enqueue({ link, messageID, serverId: event.serverId })
  })

  ctx.AddCommand({
    id: "open",
    title: "Cross-server channels",
    description: "Open or close a channel to a chat on another server",
    keywords: "channel connect chat session message agents",
    group: "Channels",
    section: "session",
    requiresSession: true,
    run: async () => {
      const session = Sessions.Routed()
      if (!session) return
      if (!session.directory) {
        Toast.Error("This chat is still loading", "Try again in a moment.")
        return
      }

      try {
        const found = await call(session, "candidates", { sessionID: session.id })
        // Servers update separately, so this chat's server may predate channels between servers.
        const supportsRemote = Array.isArray(found.remote)
        const remote = supportsRemote ? found.remote : []
        const servers = supportsRemote ? Servers.List().filter(server => server.key !== session.serverId) : []
        if (remote.length === 0 && servers.length === 0) {
          Toast.Info("There are no other servers to connect")
          return
        }

        const items = [
          ...remote.map(item => ({
            action: "close-remote",
            remote: item,
            option: {
              value: `close-remote:${item.link}`,
              label: item.peer.title,
              description: `${item.label}: ${item.peer.directory}${remoteStatus(session, item.link)}`,
              group: CONNECTED,
            },
          })),
          ...servers.map(server => ({
            action: "browse",
            server: server.key,
            option: {
              value: `browse:${server.key}`,
              label: server.name,
              description: server.state === "ready" ? "Browse its chats" : `Offline (${server.state})`,
              group: "Chats on another server",
            },
          })),
        ]

        const picked = await Dialog.SelectAsync({
          title: "Cross-server channels",
          placeholder: servers.length ? "Search by server, chat title or folder" : "Search chats by title or folder",
          options: items.map(item => item.option),
        })
        if (picked === null || picked === undefined) return
        const choice = items.find(item => item.option.value === picked)
        if (choice === undefined) return

        if (choice.action === "browse") return void await browse(session, found, choice.server)
        if (choice.action === "close-remote") return void await closeRemote(session, choice.remote)
      } catch (error) {
        Toast.Error("Channel command failed", messageOf(error))
      }
    },
  })
})
