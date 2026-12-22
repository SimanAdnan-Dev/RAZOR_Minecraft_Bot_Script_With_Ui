# RAZOR Minecraft Bot Hosting — v1.7

**Developed By Siman Adnan**

## What this project does

RAZOR keeps one Mineflayer bot connected from Railway and provides:

- The existing **PC mcraft.fun viewer**, using the existing connector and ports.
- A separate **Mobile Lite** page at `/mobile`, built around Prismarine Viewer in first-person mode with a 3-chunk view radius.
- A dashboard with server connection details, manual Java version selection, manual chat/login, activity logs and beginner instructions.

Mobile Lite renders the 3D scene in the phone's browser using its own GPU/WebGL. Railway does not render a video stream; Railway runs the Mineflayer bot, maintains the world state and streams nearby world updates to the browser. Mobile Lite controls operate the same Mineflayer bot; they do not create a second Minecraft account or Minecraft connection.

## Important deployment dependency fix

`prismarine-viewer@1.33.0` uses the `canvas` module in its runtime viewer code, although its published package metadata lists `canvas` as a development dependency. The previous deployment failed with `Cannot find module 'canvas'` because production installs omit the viewer's dev dependencies. RAZOR v1.7 declares `canvas@3.2.5` as a direct production dependency so Railway installs it with the application.

The project uses Railway Nixpacks and declares `canvas` in `dependencies`. Nixpacks' Node provider detects this package and adds the documented `libuuid` and `libGL` runtime libraries. `canvas@3.2.5` provides prebuilt binaries for supported Linux x64 glibc environments. If your Railway build environment changes architecture or the binary download is blocked, the canvas install may still require platform-specific build libraries; this ZIP cannot prove the remote Railway image until it is deployed.

## Railway variables

Set only this required variable:

| Variable | Value |
|---|---|
| `DASHBOARD_PASSWORD` | Any non-empty password up to 256 characters |

No separate `SESSION_SECRET` or `VIEWER_PASSWORD` variable is required. The session signing secret is generated at startup. Dashboard sessions are invalidated when the Railway process restarts or redeploys.

Do not put the dashboard password in GitHub. Set it under Railway → service → Variables.

## Deployment

- Node.js 22.x (`package.json` engine).
- Railway builder: Nixpacks (`railway.json`).
- Start command: `npm start`.
- Railway supplies `PORT`; the server listens on `0.0.0.0:$PORT`.
- Keep one replica because bot and session state are held in memory.
- The public Railway HTTP domain serves the dashboard and both viewer gateways.

Upload the contents of this folder to the root of the GitHub repository, keeping `public/` and `src/` folders. Commit the changes and redeploy the latest commit.

## Connect to a Minecraft server

1. Open your Railway public domain and enter `DASHBOARD_PASSWORD`.
2. Enter the server hostname or IP only. Put a custom port in the separate Port field. A blank port checks `_minecraft._tcp` SRV records, then falls back to 25565.
3. Enter the offline-mode bot username.
4. Select the server's exact Java version manually. If a newer version fails or shows a protocol error, try 1.19.4 or an older version supported by your server.
5. Press Connect / Switch once. The dashboard stays on the same page.
6. When the server asks for `/login` or `/register`, send the permitted command yourself through dashboard Manual Chat, mcraft.fun chat or Mobile Lite chat. Server-side login deadlines still apply.

## PC viewer: mcraft.fun

The existing `mcraft-fun-mineflayer@0.1.23` connector settings are retained:

- WebSocket port `25588`.
- Companion TCP port `25587` (internal service port; do not expose a new Railway public TCP domain for it).
- `forwardChat: true`.

Open mcraft.fun in a separate tab and paste the dashboard's `wss://YOUR-RAILWAY-DOMAIN/` address into its connection field. The PC integration remains separate from Mobile Lite.

## Mobile Lite

1. Connect the bot from the main dashboard.
2. Wait for the bot to spawn and for **Mobile Lite: Ready** to appear.
3. Press **Open RAZOR Mobile Lite** or visit `/mobile` while logged into the dashboard.
4. Rotate the phone to landscape.
5. Use the left joystick to move, swipe the right side to look, and use Jump, Sneak, Sprint, Hit/Mine, Use, Hotbar and Chat controls.
6. Use Exit to return to the dashboard. Closing the mobile page does not disconnect the Minecraft bot.

### Mobile rendering and limits

`prismarine-viewer` runs as an internal HTTP/Socket.IO viewer server, and its browser client draws the 3D scene on the phone. RAZOR proxies the viewer assets and WebSocket updates through `/mobile-render`. The mobile view distance is set to three chunks to reduce data and rendering load on 2–4 GB phones. Actual FPS depends on phone GPU, browser, server world and network quality; 30 FPS is a target, not a guarantee.

Mobile Lite is a lightweight first-person view/control surface for the existing Mineflayer bot, not a complete vanilla Minecraft client. It includes basic movement/look, jump, sneak, sprint, attack/mine, use, hotbar selection and chat. Advanced inventory screens, server GUIs, all block interactions and all client-side mechanics may not match mcraft.fun. Keep using the PC viewer for tasks Mobile Lite does not support.

`prismarine-viewer@1.33.0` lists built-in rendering models through Minecraft 1.21.4. Mineflayer may support a newer protocol than the viewer can render accurately. See the upstream project documentation: https://github.com/PrismarineJS/prismarine-viewer.

## Live activity log

- Incoming Mineflayer `messagestr` events are logged, including player chat, system messages and game-info messages.
- Titles, action bars, joins/leaves, kicks, bot lifecycle events and viewer proxy events are logged.
- Every outgoing `bot.chat()` message is logged exactly as requested.
- Node application console output (`log`, `info`, `warn`, `error`, `debug`) is mirrored into the dashboard's in-memory activity feed.
- The dashboard retains the latest 1,500 entries for the lifetime of the current process. Refreshing the page replays in-memory logs; a Railway restart clears them.
- The dashboard shows application runtime output, not Railway's separate platform build/deploy/infrastructure logs.

**Password exposure warning:** Exact outgoing messages are displayed and printed to Railway runtime logs. If you send `/login mypassword` or `/register mypassword mypassword`, those password strings can be visible to dashboard users and anyone with Railway log access. Use this full-visibility mode only if you accept that exposure, and change credentials that are accidentally exposed.

## Safety and limitations

- Mineflayer is configured with `auth: 'offline'`. Use this only on servers that allow offline-mode bot clients and permit automation.
- RAZOR does not bypass CAPTCHA, anti-bot checks, whitelists, official-account requirements or server-enforced login deadlines.
- A server may kick the bot while waiting for manual login. Railway restarts also disconnect it.
- Mobile control routes require the dashboard session. The mobile viewer WebSocket upgrade checks the same signed session cookie.
- Mobile movement inputs include a server-side watchdog that releases keys if the phone stops sending control updates.

## Key files

- `server.js` — dashboard API/session, DNS SRV resolution, HTTP/WebSocket proxies and mobile controls.
- `src/bot.js` — Mineflayer connection, existing mcraft.fun connector, Mobile Lite viewer, controls and Minecraft message logging.
- `public/index.html` — main RAZOR dashboard and instructions.
- `public/mobile.html` — landscape Mobile Lite interface and touch controls.
- `package.json` — production dependencies including `canvas` and `prismarine-viewer`.
- `railway.json` — Railway Nixpacks deployment settings.

**Developed By Siman Adnan**
