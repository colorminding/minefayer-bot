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

Offline authentication is only for your own offline-mode test server; it cannot
log real accounts into an online-mode vanilla server.

## Deploy in Pelican

1. Use a Node.js 22+ egg/image. Upload or pull this repository into the
   container's working directory (typically `/home/container`).
2. Run `npm ci` during installation or in the console after updates.
3. Set the startup command to **`npm start`** (or **`node bot.js`**).
4. Set the environment variables below in the egg/panel, or create `.env`.
   Set `PORT` to an HTTP allocation assigned to the container, and keep
   `HOST=0.0.0.0`. The Minecraft destination port is a separate `MC_PORT`.
5. Connect to the dashboard using the allocated hostname/IP and HTTP port.
   Configure a **HTTPS reverse proxy** or a private VPN before remote use:
   plain HTTP exposes your manager token and Microsoft login codes in transit.

The Pelican panel login does **not** protect this application's allocated port.
The manager token grants full control of every bot. Keep it private and do not
include it in links. The dashboard holds it only in memory; reload to forget it.
Restrict the allocation by firewall or proxy access controls where possible.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MANAGER_TOKEN` | Required | Random manager secret, at least 32 characters |
| `HOST` | `0.0.0.0` | HTTP listener address |
| `PORT` | `3000` | HTTP dashboard port / Pelican allocation |
| `MC_HOST` | `localhost` | Minecraft server destination |
| `MC_PORT` | `25565` | Minecraft server destination port |
| `MC_VERSION` | Auto-detect | Optional protocol version supported by Mineflayer |
| `ACCOUNTS_FILE` | `./accounts.json` | Persistent account configuration |
| `PROFILES_DIR` | `./profiles` | Isolated Microsoft token caches |

Inside a container, `localhost` means that container, not another Minecraft
container. Use your Minecraft server's reachable hostname/IP and allocation.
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

This is a controller, not autonomous survival AI: it does not include pathfinding,
resource collection, inventory automation, or arbitrary code execution.

## Development

```sh
npm test
npm audit
```

Tests use Node's built-in test runner and fake Minecraft clients; they do not
contact Microsoft or require a live Minecraft server. The lockfile pins the
dependency tree. A `uuid` override keeps transitive authentication dependencies
on a patched CommonJS-compatible release.