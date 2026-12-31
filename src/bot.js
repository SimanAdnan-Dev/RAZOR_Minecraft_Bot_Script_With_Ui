import mineflayer from 'mineflayer'
import prismarineViewer from 'prismarine-viewer'
import net from 'node:net'
import { viewerConnector, onReady } from 'mcraft-fun-mineflayer'

// prismarine-viewer is CommonJS. Its default export is the API object in Node.js ESM.
const startMobileViewer = prismarineViewer.mineflayer || prismarineViewer.default?.mineflayer

function waitForTcpListener (port, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const attempt = () => {
      const socket = net.createConnection({ host: '127.0.0.1', port })
      socket.once('connect', () => { socket.destroy(); resolve() })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() >= deadline) reject(new Error(`Mobile viewer did not open port ${port} within ${timeoutMs} ms.`))
        else setTimeout(attempt, 150)
      })
    }
    attempt()
  })
}

export function createBotController ({ viewerPort = 25588, mobileViewerPort = 25589, mobileViewDistance = 3 } = {}) {
  let bot = null
  let nextId = 1
  let connectedAt = null
  let connectionTimer = null
  let viewerReady = false
  let mobileViewerReady = false
  let lastMobileInputAt = 0
  const logs = []
  const movementKeys = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']
  let state = makeInitialState()

  function makeInitialState () {
    return {
      state: 'disconnected', connected: false, protocolLoggedIn: false, spawned: false,
      authState: 'not-detected', host: null, requestedHost: null, port: null,
      username: null, version: null, selectedVersion: null, health: null, food: null,
      ping: null, dimension: null, players: 0, lastError: null
    }
  }

  function log (level, message, source = 'app') {
    const allowed = ['info', 'success', 'warning', 'error', 'player', 'chat', 'minecraft', 'runtime', 'mobile']
    const safeLevel = allowed.includes(level) ? level : 'info'
    const entry = {
      id: nextId++, time: new Date().toISOString(), level: safeLevel,
      source, message: String(message).slice(0, 4000)
    }
    logs.push(entry)
    if (logs.length > 1500) logs.shift()
    const line = `[RAZOR:${safeLevel.toUpperCase()}][${String(source).toUpperCase()}] ${entry.message}`
    if (safeLevel === 'error') console.error(line)
    else if (safeLevel === 'warning') console.warn(line)
    else console.log(line)
    return entry
  }

  function getStatus () {
    return {
      ...state,
      uptime: connectedAt && state.connected ? Math.floor((Date.now() - connectedAt) / 1000) : 0,
      viewerPort, viewerReady, mobileViewerPort, mobileViewerReady, mobileViewDistance
    }
  }

  function stopMobileControls () {
    lastMobileInputAt = 0
    if (!bot) return
    for (const key of movementKeys) {
      try { bot.setControlState(key, false) } catch {}
    }
  }

  // Stop movement if a phone tab freezes, loses signal, or disappears without releasing touch.
  const movementWatchdog = setInterval(() => {
    if (lastMobileInputAt && Date.now() - lastMobileInputAt > 1200) {
      stopMobileControls()
      log('warning', 'Mobile input timed out; all movement controls were released.', 'mobile')
    }
  }, 400)
  movementWatchdog.unref?.()

  async function closeMobileViewer (oldBot) {
    const close = oldBot?.viewer?.close
    if (typeof close === 'function') {
      try { await close() } catch (err) { log('warning', `Mobile viewer close warning: ${err.message}`, 'mobile') }
    }
    mobileViewerReady = false
  }

  async function disconnect (reason = 'Disconnected') {
    const oldBot = bot
    bot = null
    connectedAt = null
    viewerReady = false
    if (connectionTimer) clearTimeout(connectionTimer)
    connectionTimer = null
    stopMobileControls()
    await closeMobileViewer(oldBot)
    state = { ...makeInitialState(), state: 'disconnected' }
    if (oldBot) {
      try { oldBot.quit(reason) } catch {}
      const timer = setTimeout(() => { try { oldBot.end() } catch {} }, 1200)
      timer.unref?.()
    }
    log('info', reason, 'bot')
  }

  function startMobileViewerFor (current) {
    if (current.mobileViewerStarted || bot !== current) return
    current.mobileViewerStarted = true
    try {
      if (typeof startMobileViewer !== 'function') throw new Error('prismarine-viewer did not export the Mineflayer viewer function')
      startMobileViewer(current, {
        port: mobileViewerPort,
        prefix: '/mobile-render',
        firstPerson: true,
        viewDistance: mobileViewDistance
      })
      mobileViewerReady = false
      waitForTcpListener(mobileViewerPort).then(() => {
        if (bot !== current) return
        mobileViewerReady = true
        log('success', `Mobile Lite viewer listening on port ${mobileViewerPort}; first-person view, ${mobileViewDistance}-chunk radius. Browser handles 3D rendering.`, 'mobile')
      }).catch(err => {
        if (bot !== current) return
        mobileViewerReady = false
        log('error', `Mobile Lite viewer failed to start: ${err.message}`, 'mobile')
      })
    } catch (err) {
      mobileViewerReady = false
      current.mobileViewerStarted = false
      log('error', `Mobile Lite viewer startup failed: ${err.stack || err.message}`, 'mobile')
    }
  }

  async function connect ({ host, port, username, version, requestedHost = host }) {
    await disconnect('Preparing a new connection')
    state = { ...makeInitialState(), state: 'connecting', host, requestedHost, port, username, selectedVersion: version }
    log('info', `Starting Mineflayer: ${username} -> ${host}:${port}; selected Java version ${version}.`, 'bot')

    let current
    try {
      current = mineflayer.createBot({
        host, port, username, auth: 'offline', version,
        hideErrors: false,
        checkTimeoutInterval: 60000
      })
      bot = current
      // The mcraft.fun plugin registers several protocol listeners by design.
      // Disable the advisory threshold on this bot/client only; do not change the process-wide default.
      current.setMaxListeners?.(0)
      current._client?.setMaxListeners?.(0)

      // Do not wrap current.chat here: Mineflayer may finish installing its
      // chat plugin after createBot() returns. Wrapping at this point can crash
      // startup when current.chat is not available yet. Outgoing messages are
      // logged in controller.chat(), immediately before sending.
    } catch (err) {
      state = { ...state, state: 'error', lastError: err.message }
      log('error', `Mineflayer could not create bot: ${err.stack || err.message}`, 'bot')
      throw err
    }

    current.on('connect', () => {
      if (bot !== current) return
      if (connectionTimer) clearTimeout(connectionTimer)
      connectionTimer = null
      connectedAt = Date.now()
      state = { ...state, connected: true, state: 'tcp-connected' }
      log('success', `TCP connection established to ${host}:${port}. Waiting for Minecraft login.`, 'bot')
    })
    current.on('login', () => {
      if (bot !== current) return
      if (connectionTimer) clearTimeout(connectionTimer)
      connectionTimer = null
      state = { ...state, connected: true, protocolLoggedIn: true, state: state.authState === 'required' ? 'waiting-for-manual-login' : 'protocol-logged-in', version: current.version || version }
      log('success', `Minecraft protocol login accepted. Selected ${version}; negotiated ${current.version || 'unknown'}.`, 'bot')
    })
    current.on('spawn', () => {
      if (bot !== current) return
      state = {
        ...state, connected: true, spawned: true,
        state: state.authState === 'required' ? 'waiting-for-manual-login' : state.authState === 'verification-required' ? 'waiting-for-manual-verification' : 'spawned'
      }
      log('success', state.authState === 'required' ? 'Bot spawned but server login is pending; send /login manually.' : 'Bot spawned in the Minecraft world.', 'bot')
      updateStats(current)
      startMobileViewerFor(current)
    })
    current.on('health', () => updateStats(current))
    current.on('playerJoined', player => log('player', `${player.username} joined.`, 'minecraft'))
    current.on('playerLeft', player => log('player', `${player.username} left.`, 'minecraft'))

    // messagestr is Mineflayer's formatted string message event. It includes
    // server/system messages and normal chat, so no routine messages are discarded.
    current.on('messagestr', (message, position = 'chat', _jsonMsg, sender, verified) => {
      if (bot !== current) return
      const detail = [
        `[${position || 'message'}]`,
        sender ? `[sender ${sender}]` : '',
        verified === true ? '[verified]' : verified === false ? '[unverified]' : '',
        String(message ?? '')
      ].filter(Boolean).join(' ')
      log('minecraft', detail, 'minecraft')
      handleServerText(String(message ?? ''))
    })
    current.on('actionBar', (jsonMsg, verified) => {
      if (bot !== current) return
      const text = String(jsonMsg?.toString?.() || jsonMsg || '')
      if (text) log('minecraft', `[ACTION BAR] ${text}${verified === false ? ' [unverified]' : ''}`, 'minecraft')
    })
    current.on('title', (title, type) => {
      if (bot !== current) return
      const text = typeof title === 'string' ? title : String(title?.toString?.() || '')
      if (text && text !== '[object Object]') {
        log('minecraft', `[TITLE ${type || 'title'}] ${text}`, 'minecraft')
        handleServerText(text)
      }
    })

    current.on('kicked', (reason, loggedIn) => {
      if (bot !== current) return
      const message = typeof reason === 'string' ? reason : safeJson(reason)
      if (connectionTimer) clearTimeout(connectionTimer)
      connectionTimer = null
      state = { ...state, connected: false, state: 'kicked', lastError: message }
      log('error', `Server kicked bot (protocolLoggedIn=${Boolean(loggedIn)}): ${message}`, 'bot')
    })
    current.on('error', err => {
      if (bot !== current) return
      if (connectionTimer) clearTimeout(connectionTimer)
      connectionTimer = null
      state = { ...state, state: 'error', connected: false, lastError: err.message }
      log('error', `Mineflayer error: ${err.stack || err.message}`, 'bot')
    })
    current.on('end', reason => {
      if (bot !== current) return
      bot = null
      connectedAt = null
      if (connectionTimer) clearTimeout(connectionTimer)
      connectionTimer = null
      stopMobileControls()
      const terminal = ['kicked', 'error', 'connection-timeout'].includes(state.state)
      state = { ...state, connected: false, protocolLoggedIn: false, state: terminal ? state.state : 'disconnected', health: null, food: null, ping: null, dimension: null, players: 0 }
      log('warning', `Minecraft connection ended: ${reason || 'socket closed'}. Review earlier messages for the reason.`, 'bot')
      closeMobileViewer(current).catch(() => {})
    })
    current.on('forcedMove', (position) => {
      if (bot !== current) return
      const p = position || current.entity?.position
      const coords = p && [p.x, p.y, p.z].every(Number.isFinite) ? `${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}` : 'unknown coordinates'
      log('warning', `Server forced a position correction to ${coords}; this can explain movement snapping back.`, 'movement')
    })
    current.on('physicsTick', () => {
      if (bot === current && Number.isFinite(current.player?.ping)) state.ping = current.player.ping
    })

    // Keep the existing desktop mcraft.fun integration and its two local ports.
    try {
      current.loadPlugin(viewerConnector({
        websocketPort: 25588,
        tcpPort: 25587,
        sendConsole: false,
        forwardChat: true,
        showConnectionInstructions: true
      }))
      log('success', 'Existing PC mcraft.fun connector loaded; WebSocket port 25588; chat forwarding enabled.', 'desktop-viewer')
      onReady(current).then(() => {
        if (bot !== current) return
        viewerReady = true
        log('success', 'PC mcraft.fun viewer connector reports ready.', 'desktop-viewer')
      }).catch(err => log('error', `PC mcraft.fun connector initialization failed: ${err.stack || err.message}`, 'desktop-viewer'))
    } catch (err) {
      log('error', `PC mcraft.fun plugin failed to load: ${err.stack || err.message}`, 'desktop-viewer')
    }

    connectionTimer = setTimeout(() => {
      if (bot !== current || state.connected) return
      state = { ...state, state: 'connection-timeout', lastError: 'No TCP connection was established within 30 seconds.' }
      log('error', `No TCP connection to ${host}:${port} within 30 seconds. Verify hostname, port and selected version.`, 'bot')
      try { current.end('Connection attempt timed out') } catch {}
    }, 30000)
    connectionTimer.unref?.()
    return true
  }

  function handleServerText (message) {
    const msg = String(message).slice(0, 1500)
    if (/captcha|verification|verify that you are human|complete the verification/i.test(msg)) {
      state = { ...state, authState: 'verification-required', state: 'waiting-for-manual-verification' }
      log('warning', `Server requests manual verification: ${msg}`, 'minecraft')
    } else if (/\/(?:login|l|register|reg)\b|please\s+(?:use\s+)?log\s*in|please\s+login|log\s*in\s+to\s+(?:continue|play)|not\s+authenticated|authenticate\s+to/i.test(msg)) {
      state = { ...state, authState: 'required', state: 'waiting-for-manual-login' }
      log('warning', `Server login required. Send the requested command manually. Prompt: ${msg}`, 'minecraft')
    } else if (/successfully\s+logged\s+in|logged\s+in\s+successfully|login\s+successful|authentication\s+successful|you\s+are\s+now\s+logged\s+in|welcome\s+back/i.test(msg)) {
      state = { ...state, authState: 'complete', state: state.spawned ? 'spawned' : 'protocol-logged-in' }
      log('success', `Server login appears complete: ${msg}`, 'minecraft')
    }
  }

  function updateStats (current) {
    if (!current || bot !== current) return
    state = {
      ...state,
      health: Number.isFinite(current.health) ? current.health : null,
      food: Number.isFinite(current.food) ? current.food : null,
      ping: Number.isFinite(current.player?.ping) ? current.player.ping : state.ping,
      dimension: current.game?.dimension || null,
      players: Object.keys(current.players || {}).length
    }
  }

  function ensureControllable () {
    if (!bot || !state.connected || !state.protocolLoggedIn || !state.spawned) {
      throw new Error('The bot must be connected and spawned before gameplay controls are available.')
    }
  }

  function setControls (controls = {}) {
    ensureControllable()
    for (const key of movementKeys) {
      if (Object.prototype.hasOwnProperty.call(controls, key)) bot.setControlState(key, Boolean(controls[key]))
    }
    lastMobileInputAt = Date.now()
  }

  function look (dx, dy) {
    ensureControllable()
    const deltaX = Math.max(-250, Math.min(250, Number(dx) || 0))
    const deltaY = Math.max(-250, Math.min(250, Number(dy) || 0))
    const yaw = bot.entity.yaw - deltaX * 0.004
    const pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, bot.entity.pitch - deltaY * 0.004))
    lastMobileInputAt = Date.now()
    return bot.look(yaw, pitch, true)
  }

  async function action (name) {
    ensureControllable()
    if (name === 'jump') {
      bot.setControlState('jump', true)
      const current = bot
      const timer = setTimeout(() => { if (bot === current) current.setControlState('jump', false) }, 150)
      timer.unref?.()
      return
    }
    if (name === 'attack') {
      const target = typeof bot.entityAtCursor === 'function' ? bot.entityAtCursor(4.5) : null
      if (target) { bot.attack(target); return }
      const block = typeof bot.blockAtCursor === 'function' ? bot.blockAtCursor(5) : null
      if (block && block.name !== 'air') { await bot.dig(block); return }
      bot.swingArm()
      return
    }
    if (name === 'use') {
      const block = typeof bot.blockAtCursor === 'function' ? bot.blockAtCursor(5) : null
      if (block && block.name !== 'air') await bot.activateBlock(block)
      else bot.activateItem()
      return
    }
    if (name === 'release-use') { bot.deactivateItem(); return }
    if (/^slot:[0-8]$/.test(name)) { bot.setQuickBarSlot(Number(name.slice(5))); return }
    throw new Error('Unknown mobile action.')
  }

  function stopControls () {
    stopMobileControls()
  }

  function logPosition () {
    const position = state.spawned ? bot?.entity?.position : null
    if (!position) {
      log('warning', '[BOT LOCATION] Bot is offline or not spawned yet.', 'bot')
      return
    }
    log('info', `[BOT LOCATION] X: ${position.x}, Y: ${position.y}, Z: ${position.z}`, 'bot')
  }

  function chat (message) {
    // Local dashboard command: answered here and never sent to the server.
    if (String(message).trim().toLowerCase() === '!pos') return logPosition()
    if (!bot || !state.connected || !state.protocolLoggedIn) {
      throw new Error('Chat is not ready until Minecraft protocol login is complete.')
    }
    if (typeof bot.chat !== 'function') {
      throw new Error('Mineflayer chat is not initialized yet. Wait for the bot login event, then try again.')
    }
    bot.chat(message)
    // User explicitly requested complete outgoing message visibility. This
    // includes authentication commands and any passwords typed into chat.
    log('chat', `[OUTGOING] ${String(message)}`, 'minecraft')
  }

  function safeJson (value) { try { return JSON.stringify(value) } catch { return String(value) } }

  return {
    connect, disconnect, chat, getStatus, getLogs: () => logs.slice(), log,
    setControls, look, action, stopControls
  }
}
