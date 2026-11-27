'use strict'

const path = require('node:path')

function port (value, fallback, name) {
  const input = value === undefined || value === '' ? String(fallback) : value
  if (!/^\d+$/.test(input) || Number(input) < 1 || Number(input) > 65535) {
    throw new Error(`${name} must be an integer from 1 to 65535`)
  }
  return Number(input)
}

function loadConfig (env) {
  if (typeof env.MANAGER_TOKEN !== 'string' || env.MANAGER_TOKEN.length < 32 ||
      env.MANAGER_TOKEN.length > 512 || /\s/.test(env.MANAGER_TOKEN)) {
    throw new Error('MANAGER_TOKEN is required: use a random token of 32–512 characters without whitespace')
  }
  if (env.ALLOW_OFFLINE !== undefined && !['true', 'false'].includes(env.ALLOW_OFFLINE)) {
    throw new Error('ALLOW_OFFLINE must be true or false')
  }
  return {
    token: env.MANAGER_TOKEN,
    host: env.HOST || (env.TUNNEL_TOKEN ? '127.0.0.1' : '0.0.0.0'),
    port: port(env.PORT, 3000, 'PORT'),
    mcHost: env.MC_HOST || 'localhost',
    mcPort: port(env.MC_PORT, 25565, 'MC_PORT'),
    mcVersion: env.MC_VERSION || undefined,
    accountsFile: path.resolve(env.ACCOUNTS_FILE || './accounts.json'),
    profilesDir: path.resolve(env.PROFILES_DIR || './profiles'),
    allowOffline: env.ALLOW_OFFLINE === 'true'
  }
}

module.exports = { loadConfig }
