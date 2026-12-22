import express from 'express'
import session from 'express-session'
import http from 'node:http'
import dns from 'node:dns/promises'
import net from 'node:net'
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto'
import { format as formatConsoleArgs } from 'node:util'
import httpProxy from 'http-proxy'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBotController } from './src/bot.js'

// http-proxy is CommonJS. Default import is required for reliable Node.js 22 ESM interop.
const { createProxyServer } = httpProxy

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app = express()
const PORT = Number(process.env.PORT || 8080)
const PC_VIEWER_PORT = 25588
const MOBILE_VIEWER_PORT = 25589
const MOBILE_VIEWER_PREFIX = '/mobile-render'
const dashboardPassword = String(process.env.DASHBOARD_PASSWORD ?? '')
// Single-password setup: generate the session-signing key internally.
// Sessions are invalidated when Railway restarts/redeploys this single replica.
const sessionSecret = randomBytes(48).toString('hex')

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`[RAZOR:FATAL] Invalid PORT value: ${process.env.PORT}`)
  process.exit(1)
}
if (!dashboardPassword || dashboardPassword.length > 256) {
  console.error('[RAZOR:FATAL] Set DASHBOARD_PASSWORD to a non-empty password of 256 characters or fewer.')
  process.exit(1)
}

app.disable('x-powered-by')
app.set('trust proxy', 1)
app.use(express.json({ limit: '24kb' }))

const sessionStore = new session.MemoryStore()
const sessionMiddleware = session({
  store: sessionStore,
  name: 'razor.sid',
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  rolling: false,
  cookie: {
    httpOnly: true,
    secure: 'auto',
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
})
app.use(sessionMiddleware)

const controller = createBotController({
  viewerPort: PC_VIEWER_PORT,
  mobileViewerPort: MOBILE_VIEWER_PORT,
  mobileViewDistance: 3
})
const requireAuth = (req, res, next) => req.session?.authenticated
  ? next()
  : res.status(401).json({ error: 'Please unlock the dashboard.' })

function getViewerAddress (req) {
  const forwardedHost = String(req.get('x-forwarded-host') || '').split(',')[0].trim()
  const requestHost = String(req.get('host') || '').trim()
  const railwayHost = String(process.env.RAILWAY_PUBLIC_DOMAIN || '').trim()
  const host = forwardedHost || railwayHost || requestHost
  if (!host || /[\s\\]/.test(host)) return { viewerUrl: null, viewerHost: null }
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim()
  const viewerUrl = `${proto === 'https' ? 'wss' : 'ws'}://${host}/`
  return { viewerUrl, viewerHost: host, mobileUrl: '/mobile' }
}

// Validate the signed express-session cookie for WebSocket upgrades, which do not
// pass through Express route middleware in the usual way.
function getSignedSessionId (req) {
  const cookieHeader = String(req.headers.cookie || '')
  const pair = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('razor.sid='))
  if (!pair) return null
  let value
  try { value = decodeURIComponent(pair.slice('razor.sid='.length)) } catch { return null }
  if (!value.startsWith('s:')) return null
  const signed = value.slice(2)
  const separator = signed.lastIndexOf('.')
  if (separator <= 0) return null
  const sid = signed.slice(0, separator)
  const signature = signed.slice(separator + 1)
  const expected = createHmac('sha256', sessionSecret).update(sid).digest('base64').replace(/=+$/, '')
  const actualBuffer = Buffer.from(signature)
  const expectedBuffer = Buffer.from(expected)
  if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) return null
  return sid
}

function isAuthenticatedUpgrade (req) {
  const sid = getSignedSessionId(req)
  if (!sid) return Promise.resolve(false)
  return new Promise(resolve => {
    sessionStore.get(sid, (err, savedSession) => resolve(!err && Boolean(savedSession?.authenticated)))
  })
}

async function resolveMinecraftEndpoint (host, explicitPort) {
  if (explicitPort) return { host, port: Number(explicitPort), viaSrv: false }
  if (net.isIP(host) || !host.includes('.')) return { host, port: 25565, viaSrv: false }
  try {
    const records = await Promise.race([
      dns.resolveSrv(`_minecraft._tcp.${host}`),
      new Promise((_, reject) => setTimeout(() => reject(new Error('SRV lookup timed out')), 2500))
    ])
    const chosen = records
      .filter(record => record.target && record.target !== '.')
      .sort((a, b) => a.priority - b.priority || b.weight - a.weight)[0]
    if (chosen && Number.isInteger(chosen.port) && chosen.port > 0) {
      return { host: chosen.name || chosen.target.replace(/\.$/, ''), port: chosen.port, viaSrv: true }
    }
  } catch (error) {
    controller.log('warning', `Minecraft SRV lookup unavailable for ${host}; using port 25565 (${error.message}).`)
  }
  return { host, port: 25565, viaSrv: false }
}

const MANUAL_VERSIONS = new Set([
  '1.8', '1.8.8', '1.8.9', '1.9', '1.9.2', '1.9.4', '1.10', '1.10.2',
  '1.11', '1.11.2', '1.12', '1.12.1', '1.12.2', '1.13', '1.13.1', '1.13.2',
  '1.14', '1.14.1', '1.14.2', '1.14.3', '1.14.4', '1.15', '1.15.1', '1.15.2',
  '1.16', '1.16.1', '1.16.2', '1.16.3', '1.16.4', '1.16.5', '1.17', '1.17.1',
  '1.18', '1.18.1', '1.18.2', '1.19', '1.19.2', '1.19.3', '1.19.4',
  '1.20', '1.20.1', '1.20.2', '1.20.3', '1.20.4', '1.20.5', '1.20.6',
  '1.21', '1.21.1', '1.21.2', '1.21.3', '1.21.4', '1.21.5', '1.21.6',
  '1.21.7', '1.21.8', '1.21.9', '1.21.10', '1.21.11', '26.1'
])

app.get('/health', (_req, res) => res.status(200).send('RAZOR OK'))
app.get('/api/session', (req, res) => res.json({ authenticated: Boolean(req.session?.authenticated) }))
app.post('/api/login', (req, res) => {
  const password = String(req.body?.password ?? '')
  if (!password || password !== dashboardPassword) {
    return res.status(401).json({ error: 'Incorrect dashboard password.' })
  }
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: 'Could not create login session.' })
    req.session.authenticated = true
    req.session.save(saveErr => {
      if (saveErr) return res.status(500).json({ error: 'Could not save login session.' })
      res.json({ ok: true })
    })
  })
})
app.post('/api/logout', requireAuth, (req, res) => req.session.destroy(() => res.json({ ok: true })))
app.get('/api/status', requireAuth, (req, res) => res.json({ ...controller.getStatus(), ...getViewerAddress(req) }))
app.get('/api/logs', requireAuth, (req, res) => {
  const after = Math.max(0, Number(req.query.after) || 0)
  const all = controller.getLogs()
  const newestId = all.length ? all[all.length - 1].id : 0
  // A browser may keep an old log cursor after Railway restarts and resets memory.
  const cursor = after > newestId ? 0 : after
  res.json({ logs: all.filter(row => row.id > cursor), newestId })
})
app.post('/api/connect', requireAuth, async (req, res) => {
  const rawHost = String(req.body?.host ?? '')
  const host = rawHost.replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toLowerCase().replace(/\.$/, '')
  const portText = String(req.body?.port ?? '').trim()
  const username = String(req.body?.username || '').trim()
  const version = String(req.body?.version || '').trim()
  const validIp = net.isIP(host) !== 0
  const validHostname = host.length <= 253 && host.split('.').every(label =>
    label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
  )
  if (!host || (!validIp && !validHostname)) {
    return res.status(400).json({ error: 'Enter a valid hostname or IP address only. Put any custom port in the separate Port field.' })
  }
  if (portText && (!Number.isInteger(Number(portText)) || Number(portText) < 1 || Number(portText) > 65535)) {
    return res.status(400).json({ error: 'Port must be a whole number from 1 to 65535.' })
  }
  if (!/^[A-Za-z0-9_]{1,16}$/.test(username)) {
    return res.status(400).json({ error: 'Minecraft username must be 1–16 letters, numbers or underscores.' })
  }
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(version) || (!MANUAL_VERSIONS.has(version) && version.length > 12)) {
    return res.status(400).json({ error: 'Choose a valid Minecraft Java version from the list or enter a custom version.' })
  }
  try {
    controller.log('info', `Connection requested for ${username} at ${host}; selected Minecraft version ${version}.`, 'bot')
    const endpoint = await resolveMinecraftEndpoint(host, portText)
    controller.log('info', endpoint.viaSrv
      ? `Minecraft SRV resolved ${host} to ${endpoint.host}:${endpoint.port}.`
      : `Using Minecraft endpoint ${endpoint.host}:${endpoint.port}.`)
    await controller.connect({ host: endpoint.host, port: endpoint.port, username, version, requestedHost: host })
    res.json({ ok: true, host: endpoint.host, port: endpoint.port, version, viaSrv: endpoint.viaSrv })
  } catch (err) {
    controller.log('error', `Connection request failed: ${err.stack || err.message}`)
    res.status(500).json({ error: err.message || 'Could not start bot.' })
  }
})
app.post('/api/disconnect', requireAuth, async (_req, res) => {
  await controller.disconnect('Disconnected from dashboard')
  res.json({ ok: true })
})
app.post('/api/chat', requireAuth, (req, res) => {
  const message = String(req.body?.message || '').trim()
  if (!message || message.length > 256) return res.status(400).json({ error: 'Message must be 1–256 characters.' })
  try {
    controller.chat(message)
    res.json({ ok: true })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// Mobile Lite controls act on the SAME Mineflayer bot already connected by /api/connect.
app.post('/api/mobile/controls', requireAuth, (req, res) => {
  try { controller.setControls(req.body?.controls || {}); res.json({ ok: true }) }
  catch (err) { res.status(409).json({ error: err.message }) }
})
app.post('/api/mobile/look', requireAuth, async (req, res) => {
  try { await controller.look(req.body?.dx, req.body?.dy); res.json({ ok: true }) }
  catch (err) { res.status(409).json({ error: err.message }) }
})
app.post('/api/mobile/action', requireAuth, async (req, res) => {
  try { await controller.action(String(req.body?.action || '')); res.json({ ok: true }) }
  catch (err) { res.status(409).json({ error: err.message }) }
})
app.post('/api/mobile/stop', requireAuth, (_req, res) => {
  controller.stopControls()
  res.json({ ok: true })
})
app.get('/mobile', requireAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0')
  res.sendFile(path.join(__dirname, 'public', 'mobile.html'))
})

const mobileViewerProxy = createProxyServer({ ws: true, changeOrigin: true, xfwd: true })
mobileViewerProxy.on('error', (err, _req, target) => {
  controller.log('error', `[MOBILE VIEWER PROXY] ${err.message}`)
  if (target && typeof target.writeHead === 'function' && !target.headersSent) {
    target.writeHead(502, { 'Content-Type': 'text/plain' })
    target.end('Mobile viewer is not ready. Connect and spawn the bot first.')
  } else if (target && !target.destroyed) target.destroy()
})
// Keep the prefix in the forwarded URL because prismarine-viewer is configured with it.
app.use(MOBILE_VIEWER_PREFIX, requireAuth, (req, res) => {
  req.url = req.originalUrl
  mobileViewerProxy.web(req, res, { target: `http://127.0.0.1:${MOBILE_VIEWER_PORT}` })
})

app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  maxAge: '1h',
  setHeaders (res, filePath) {
    if (path.basename(filePath) === 'index.html' || path.basename(filePath) === 'mobile.html') {
      res.setHeader('Cache-Control', 'no-store, max-age=0')
      res.setHeader('Pragma', 'no-cache')
    }
  }
}))
app.use((_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0')
  res.sendFile(path.join(__dirname, 'public', 'index.html'))
})

const server = http.createServer(app)
const pcViewerProxy = createProxyServer({ ws: true, changeOrigin: true, xfwd: true })
pcViewerProxy.on('proxyReqWs', (_proxyReq, req) => controller.log('runtime', `[PC VIEWER] WebSocket request: ${(req.url || '/').split('?')[0]}`))
pcViewerProxy.on('open', () => controller.log('runtime', '[PC VIEWER] Browser connected to existing mcraft.fun viewer gateway.'))
pcViewerProxy.on('close', () => controller.log('runtime', '[PC VIEWER] Browser viewer connection closed.'))
pcViewerProxy.on('error', (err, _req, socket) => {
  controller.log('error', `[PC VIEWER] WebSocket proxy error: ${err.message}`)
  if (socket && !socket.destroyed) socket.destroy()
})
mobileViewerProxy.on('proxyReqWs', (_proxyReq, req) => controller.log('runtime', `[MOBILE VIEWER] WebSocket request: ${(req.url || '/').split('?')[0]}`))
mobileViewerProxy.on('open', () => controller.log('runtime', '[MOBILE VIEWER] Phone browser connected to local-rendered viewer.'))
mobileViewerProxy.on('close', () => controller.log('runtime', '[MOBILE VIEWER] Phone viewer connection closed.'))

server.on('upgrade', async (req, socket, head) => {
  const pathname = String(req.url || '/').split('?')[0]
  if (pathname.startsWith(MOBILE_VIEWER_PREFIX)) {
    const authorized = await isAuthenticatedUpgrade(req)
    if (!authorized) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    mobileViewerProxy.ws(req, socket, head, { target: `ws://127.0.0.1:${MOBILE_VIEWER_PORT}` })
    return
  }
  // Existing mcraft.fun PC WebSocket gateway remains on the root path and port.
  pcViewerProxy.ws(req, socket, head, { target: `ws://127.0.0.1:${PC_VIEWER_PORT}` })
})

// Mirror application console output into the in-memory dashboard log buffer. Internal
// [RAZOR:*] entries have already been stored by controller.log and are not duplicated.
const originalConsole = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(name => [name, console[name].bind(console)]))
for (const method of Object.keys(originalConsole)) {
  console[method] = (...args) => {
    const formatted = formatConsoleArgs(...args)
    if (formatted.startsWith('[RAZOR:')) return originalConsole[method](...args)
    const level = method === 'error' ? 'error' : method === 'warn' ? 'warning' : 'runtime'
    controller.log(level, `[NODE ${method.toUpperCase()}] ${formatted}`)
  }
}
process.on('warning', warning => controller.log('warning', `[NODE WARNING] ${warning.stack || warning.message}`))
process.on('unhandledRejection', reason => controller.log('error', `[UNHANDLED REJECTION] ${reason?.stack || reason}`))
process.on('uncaughtException', err => {
  controller.log('error', `[UNCAUGHT EXCEPTION] ${err?.stack || err}`)
  process.exit(1)
})
server.on('error', err => {
  controller.log('error', `[HTTP SERVER] ${err.stack || err.message}`)
  process.exit(1)
})
server.listen(PORT, '0.0.0.0', () => {
  controller.log('success', `HTTP dashboard and gateway listening on 0.0.0.0:${PORT}.`)
  controller.log('info', `PC mcraft.fun local target: ${PC_VIEWER_PORT}; Mobile Lite local target: ${MOBILE_VIEWER_PORT}.`)
})

let shuttingDown = false
async function shutdown (signal) {
  if (shuttingDown) return
  shuttingDown = true
  controller.log('runtime', `${signal} received; shutting down the bot and HTTP server.`)
  await controller.disconnect(`Railway service is stopping (${signal})`)
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 8000).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
