# Mineflayer account manager

Run multiple Minecraft Java player accounts from one Node.js process, with a
token-protected web controller. Each account has its own connection, Microsoft
login cache, start/stop controls, optional reconnect, chat, and movement controls.
Bots remain idle unless you issue commands; the previous single-account
armor-stand/potion loop is not started.

## Requirements

- Node.js **22 or newer** and npm.
- A Minecraft Java server reachable from the container.
- One Microsoft account with Minecraft Java entitlement **per simultaneous
  online-mode bot**. Mineflayer does not bypass ownership, whitelists, bans, or
  server authentication. An account cannot play as both a bot and your normal
  client on the same server simultaneously.
- A Minecraft protocol version supported by the installed Mineflayer release.
  Vanilla servers need no plugins. Check your server's rules before using bots.

## Start locally

```sh
npm ci
cp .env.example .env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Put the generated secret into `MANAGER_TOKEN` in `.env`, set `MC_HOST` and
`MC_PORT`, then run:

```sh
npm start
```

Open `http://localhost:3000`, enter your manager token, and add accounts in the
dashboard. Use Microsoft authentication for real player accounts. Start an
account and follow its Microsoft device-login link/code, signing in to the
account you added. No Microsoft password is stored by this application.
Subsequent starts normally reuse that account's cached login.

Offline authentication is disabled by default. Set `ALLOW_OFFLINE=true` only
for your own offline-mode test server; it cannot log real accounts into an
online-mode vanilla server.

## Deploy in Pelican

1. Use a Node.js 22+ egg/image. Upload or pull this repository into the
   container's working directory (typically `/home/container`).
2. Run `npm ci` during installation or in the console after updates.
3. Set the startup command to **`npm start`** (or **`node bot.js`**).
4. Set the environment variables below in the egg/panel, or create `.env`.
   Set `PORT` to the dashboard port. The Minecraft destination port is a
   separate `MC_PORT`.
5. To use Cloudflare Tunnel without SSH, follow the next section. Otherwise,
   set `HOST=0.0.0.0` and connect using the allocated hostname/IP and HTTP port.
   Configure a **HTTPS reverse proxy** or a private VPN before remote use:
   plain HTTP exposes your manager token and Microsoft login codes in transit.

### Cloudflare Tunnel from the same container

This option works with a **separate, remotely managed** Cloudflare Tunnel. It
does not modify your existing locally managed tunnel for the Pelican panel.
No SSH, root access, inbound port forwarding, or host configuration is needed,
provided the container can reach Cloudflare and download the connector.

1. In Cloudflare Zero Trust, create a Cloudflare-managed tunnel. Keep its tunnel
   token private: anyone with it can run a connector for that tunnel.
2. Add a published application route for `botmanager.colorminding.de` to the
   new tunnel. Select **HTTP** and point the service to `127.0.0.1:3000` (replace
   `3000` if you choose a different `PORT`). This is the address inside the
   same container as cloudflared. Ensure the hostname is not already assigned
   to an incompatible DNS record or another tunnel.
3. In Pelican's startup/environment settings, or in a private `.env` file
   created through its file manager, set:
   - `HOST=127.0.0.1` and `PORT=3000` (or your chosen dashboard port).
   - `MANAGER_TOKEN` to a separate random secret of at least 32 characters.
   - `TUNNEL_TOKEN` to the new tunnel's token. Do not put either token in a
     startup command, Git, screenshots, or shared logs.
   - `MC_HOST` and `MC_PORT` to the Minecraft server's reachable address.
4. Install dependencies through your egg's installation/startup settings
   using `npm ci` (the game-server console is not necessarily a shell).
   Run `npm start` or `node bot.js`; a nodemon
   startup targeting `bot.js` also launches both processes. When the tunnel
   token is set, the manager downloads the pinned official Linux cloudflared
   binary for x64 or arm64, verifies its SHA-256, and starts it without root.
   The verified executable is cached in `.cloudflared-bin/` for later starts.
5. Check the tunnel's connection status in Cloudflare Zero Trust. Once it is
   connected, open `https://botmanager.colorminding.de`
   and enter the **manager** token in the dashboard. The tunnel token is not
   used to unlock the dashboard.

On the first start, the container needs outbound HTTPS access to GitHub's
release assets. Cloudflared also needs outbound access to Cloudflare. If the
download or connector fails, check the Pelican console and tunnel status;
the manager exits rather than silently running without its configured tunnel.
Cloudflared's own output is suppressed to avoid exposing sensitive details.
The pinned connector version must be updated in the repository to receive
cloudflared security updates.

For additional protection, create a Cloudflare Access application for this
hostname with an allow policy limited to your identity. Access does not protect
the direct container port; keep the manager bound to loopback as above. Treat
both tokens as secrets and rotate them if exposed. If you remove `TUNNEL_TOKEN`,
the manager runs without cloudflared as before.

The Pelican panel login does **not** protect this application's allocated port.
The manager token grants full control of every bot. Keep it private and do not
include it in links. The dashboard holds it only in memory; reload to forget it.
Restrict the allocation by firewall or proxy access controls where possible.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MANAGER_TOKEN` | Required | Random manager secret, at least 32 characters |
| `TUNNEL_TOKEN` | Unset | Optional token for a remotely managed Cloudflare Tunnel |
| `HOST` | `0.0.0.0` without a tunnel | HTTP listener address; use `127.0.0.1` with a tunnel |
| `PORT` | `3000` | HTTP dashboard port / Pelican allocation |
| `MC_HOST` | `localhost` | Minecraft server destination |
| `MC_PORT` | `25565` | Minecraft server destination port |
| `MC_VERSION` | Auto-detect | Optional protocol version supported by Mineflayer |
| `ACCOUNTS_FILE` | `./accounts.json` | Persistent account configuration |
| `PROFILES_DIR` | `./profiles` | Isolated Microsoft token caches |
| `ALLOW_OFFLINE` | `false` | Allow offline-mode test accounts |

Inside a container, `localhost` means that container, not another Minecraft
container. Use your Minecraft server's reachable hostname/IP and allocation.
Use the actual destination hostname/IP and port, not a Minecraft SRV alias.
No extra game-server inbound allocation is required for bots: they connect out
to the server. Outbound Microsoft authentication endpoints must also be reachable.

## Persistence and operations

Keep `accounts.json` and `profiles/` on persistent storage across container
reinstalls. Account configuration includes identifiers and settings, not
passwords. **Profiles contain sensitive Microsoft session tokens**: never commit,
publish, or share them; secure backups and restrict filesystem access.
These runtime files and `.env` are ignored by Git.

Enable autostart for accounts you want connected when the manager starts.
Enable reconnect to retry a disconnected account with exponential backoff.
Stopping one bot does not stop the manager or other bots. Pelican stop sends
SIGTERM; the manager closes connections and clears pending actions/reconnects.
Movement commands are time-limited so a lost dashboard does not hold a key forever.
If you stop during Microsoft device login, finish that login or wait for it to
expire before restarting the same account. A stopped login cannot join the
Minecraft server later. Removing an account does not erase its cached tokens;
to revoke local access, stop it and remove its profile directory from disk.

This is a controller, not autonomous survival AI: it does not include pathfinding,
resource collection, inventory automation, or arbitrary code execution.

## HTTP controller API

Every `/api/` request requires an `Authorization` header using the `Bearer`
scheme, followed by a space and your `MANAGER_TOKEN`.
POST requests require `Content-Type: application/json`; do not send the token
as a query parameter. The dashboard uses the same API.

| Method and path | JSON body / result |
| --- | --- |
| `GET /api/status` | Server destination and account states, including pending device login |
| `POST /api/accounts` | `username`, optional `id`, `auth`, `autostart`, `reconnect` |
| `DELETE /api/accounts/:id` | Stop and remove configuration; login cache stays on disk |
| `POST /api/accounts/:id/start` | Empty object |
| `POST /api/accounts/:id/stop` | Empty object |
| `POST /api/accounts/:id/chat` | `message` (1–256 characters; `/commands` allowed) |
| `POST /api/accounts/:id/move` | `control`, `durationMs` (50–5000) |
| `POST /api/accounts/:id/look` | `yaw` (−π to π), `pitch` (−π/2 to π/2), in radians |

Movement controls: `forward`, `back`, `left`, `right`, `jump`, `sprint`, `sneak`.
Account settings are chosen when adding the account. The account file is a JSON
array maintained by the manager; stop the manager before editing it manually.
If automatic version probing fails during login, an old Microsoft device flow
may continue polling briefly, but its connection is blocked permanently.
Complete login with the intended account and avoid approving old prompts after
retrying.

## Development

```sh
npm test
npm audit
```

Tests use Node's built-in test runner, fake clients, and a local offline-mode
protocol server. They cover startup, a real Mineflayer loopback connection, and
SIGTERM without contacting Microsoft or requiring an external Minecraft server.
Real Microsoft sign-in must be verified with your licensed accounts.
The lockfile pins the dependency tree. A `uuid` override keeps transitive
authentication dependencies on a patched CommonJS-compatible release.