'use strict'

require('dotenv').config()
const { loadConfig } = require('./lib/config')
const { AccountManager } = require('./lib/manager')
const { createDashboard } = require('./lib/http')
const { startTunnel } = require('./lib/tunnel')

function main () {
  const config = loadConfig(process.env)
  const manager = new AccountManager(config, require('mineflayer').createBot)
  const server = createDashboard(manager, config.token)
  let shuttingDown = false
  let tunnel
  function shutdown () {
    if (shuttingDown) return
    shuttingDown = true
    if (tunnel) tunnel.stop()
    manager.shutdown()
    server.close()
    server.closeAllConnections()
    // Microsoft device authentication can outlive a stopped bot.
    setTimeout(() => process.exit(process.exitCode || 0), 2000).unref()
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  if (process.env.TUNNEL_TOKEN) process.once('SIGUSR2', shutdown)
  server.on('error', () => {
    console.error('Dashboard could not listen; check HOST and PORT.')
    shutdown()
    process.exitCode = 1
  })
  server.listen(config.port, config.host, () => {
    console.log(`Minecraft account dashboard listening on ${config.host}:${config.port}`)
    manager.autostart()
    if (process.env.TUNNEL_TOKEN && !shuttingDown) {
      tunnel = startTunnel({
        token: process.env.TUNNEL_TOKEN,
        onFailure: message => {
          console.error(`Cloudflare Tunnel: ${message}`)
          process.exitCode = 1
          shutdown()
        }
      })
    }
  })
  return { manager, server }
}

if (require.main === module) {
  try { main() } catch (error) {
    console.error(`Startup failed: ${error.message}`)
    process.exitCode = 1
  }
}

module.exports = { main }
