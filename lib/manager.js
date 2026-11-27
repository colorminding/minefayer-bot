'use strict'

const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const { randomUUID } = require('node:crypto')

const CONTROLS = new Set(['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'])
const MAX_ACCOUNTS = 100

function fail (message, status = 400) {
  const error = new Error(message)
  error.status = status
  throw error
}

function object (value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Expected a JSON object')
  if (Object.keys(value).some(key => !allowed.includes(key))) fail('Unknown field')
}

function accountConfig (input, allowOffline, generateId = true) {
  object(input, ['id', 'username', 'auth', 'autostart', 'reconnect'])
  const id = input.id === undefined && generateId ? randomUUID() : input.id
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) fail('Invalid account id')
  if (typeof input.username !== 'string' || input.username.length < 1 ||
      input.username.length > 254 || /[\s\x00-\x1f\x7f]/.test(input.username)) fail('Invalid username')
  const auth = input.auth === undefined ? 'microsoft' : input.auth
  if (!['microsoft', 'offline'].includes(auth)) fail('auth must be microsoft or offline')
  if (auth === 'offline' && !allowOffline) fail('Offline authentication is disabled')
  if (auth === 'offline' && !/^[a-zA-Z0-9_]{1,16}$/.test(input.username)) fail('Invalid offline username')
  for (const key of ['autostart', 'reconnect']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') fail(`${key} must be a boolean`)
  }
  return { id, username: input.username, auth, autostart: input.autostart ?? false, reconnect: input.reconnect ?? false }
}

function directory (location) {
  fs.mkdirSync(location, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(location)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Profile path must be a real directory')
  fs.chmodSync(location, 0o700)
}

class AccountManager {
  constructor (config, createBot, timers = { setTimeout, clearTimeout }) {
    this.config = config
    this.createBot = createBot
    this.timers = timers
    this.accounts = new Map()
    this.sessions = new Map()
    this.closed = false
    directory(config.profilesDir)
    if (fs.existsSync(config.accountsFile)) {
      const stat = fs.lstatSync(config.accountsFile)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('Invalid accounts file')
      const data = JSON.parse(fs.readFileSync(config.accountsFile, 'utf8'))
      if (!Array.isArray(data) || data.length > MAX_ACCOUNTS) throw new Error('Accounts file must be an array of at most 100 accounts')
      for (const input of data) {
        const account = accountConfig(input, config.allowOffline, false)
        if (this.accounts.has(account.id)) throw new Error('Duplicate account id in accounts file')
        if ([...this.accounts.values()].some(record => record.config.username.toLowerCase() === account.username.toLowerCase())) {
          throw new Error('Duplicate username in accounts file')
        }
        this.accounts.set(account.id, this.record(account))
      }
      fs.chmodSync(config.accountsFile, 0o600)
    }
  }

  record (config) {
    return { config, state: 'stopped', error: null, login: null, desired: false, retry: null, attempt: 0 }
  }

  save () {
    const filename = this.config.accountsFile
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
    if (fs.existsSync(filename) && fs.lstatSync(filename).isSymbolicLink()) throw new Error('Accounts file must not be a symlink')
    const temporary = `${filename}.${randomUUID()}.new`
    let fd
    try {
      fd = fs.openSync(temporary, 'wx', 0o600)
      fs.writeFileSync(fd, JSON.stringify([...this.accounts.values()].map(record => record.config), null, 2) + '\n')
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      fs.renameSync(temporary, filename)
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary)
    }
  }

  get (id) {
    const record = this.accounts.get(id)
    if (!record) fail('Account not found', 404)
    return record
  }

  add (input) {
    if (this.closed) fail('Manager is shutting down', 503)
    const config = accountConfig(input, this.config.allowOffline)
    if (this.accounts.size >= MAX_ACCOUNTS) fail('Account limit reached', 409)
    if (this.accounts.has(config.id) || this.sessions.has(config.id)) fail('Account id is already in use', 409)
    if ([...this.accounts.values()].some(record => record.config.username.toLowerCase() === config.username.toLowerCase())) {
      fail('Username is already configured', 409)
    }
    if ([...this.sessions.values()].some(session => session.username.toLowerCase() === config.username.toLowerCase())) {
      fail('Username has a previous login still pending', 409)
    }
    const record = this.record(config)
    this.accounts.set(config.id, record)
    try { this.save() } catch (error) { this.accounts.delete(config.id); throw error }
    if (config.autostart) this.start(config.id)
    return this.statusAccount(record)
  }

  remove (id) {
    const record = this.get(id)
    this.accounts.delete(id)
    try { this.save() } catch (error) { this.accounts.set(id, record); throw error }
    this.stopRecord(id, record)
  }

  statusAccount (record) {
    const pending = this.sessions.get(record.config.id)
    if (record.login && record.login.expiresAt <= Date.now()) record.login = null
    return {
      ...record.config, state: record.state, error: record.error,
      login: record.login, reconnectAttempt: record.attempt,
      pendingLogin: Boolean(pending?.authPending)
    }
  }

  status () {
    return {
      accounts: [...this.accounts.values()].map(record => this.statusAccount(record)),
      server: { host: this.config.mcHost, port: this.config.mcPort, version: this.config.mcVersion || 'auto' }
    }
  }

  autostart () {
    for (const record of this.accounts.values()) if (record.config.autostart) this.start(record.config.id)
  }

  start (id) {
    if (this.closed) fail('Manager is shutting down', 503)
    const record = this.get(id)
    if (this.sessions.has(id)) {
      if (record.desired) return this.statusAccount(record)
      fail('Previous Microsoft login is still pending; complete it or wait for expiry before restarting', 409)
    }
    this.cancelRetry(record)
    record.desired = true
    record.attempt = 0
    this.launch(record)
    return this.statusAccount(record)
  }

  launch (record) {
    const id = record.config.id
    if (this.closed || !record.desired || this.sessions.has(id)) return
    const session = {
      bot: null, username: record.config.username, cancelled: false,
      authPending: record.config.auth === 'microsoft', finalized: false, ending: false,
      holds: new Map(), sockets: new Set()
    }
    this.sessions.set(id, session)
    record.state = 'connecting'
    record.error = null
    record.login = null
    const current = () => !session.cancelled && this.sessions.get(id) === session && this.accounts.get(id) === record && record.desired
    const finish = () => {
      if (session.finalized) return
      if (!session.authPending) session.finalized = true
      this.clearSession(session)
      record.login = null
      if (session.authPending) return
      if (this.sessions.get(id) === session) this.sessions.delete(id)
      if (!currentRecord()) return
      if (!record.desired || this.closed) { record.state = 'stopped'; return }
      record.state = record.error ? 'error' : 'disconnected'
      this.reconnect(record)
    }
    const currentRecord = () => this.accounts.get(id) === record
    try {
      const profilesFolder = path.join(this.config.profilesDir, id)
      directory(profilesFolder)
      session.bot = this.createBot({
        host: this.config.mcHost, port: this.config.mcPort,
        version: this.config.mcVersion || false,
        username: record.config.username, auth: record.config.auth,
        profilesFolder, hideErrors: true, logErrors: false,
        // Gate both version probes and post-auth connections. An old device
        // login must never reconnect a bot that has been stopped or removed.
        connect: client => {
          if (!current()) {
            session.authPending = false
            finish()
            return
          }
          const socket = net.connect(this.config.mcPort, this.config.mcHost)
          session.sockets.add(socket)
          socket.once('close', () => session.sockets.delete(socket))
          client.setSocket(socket)
        },
        onMsaCode: data => {
          if (!current()) return
          const uri = data.verification_uri || data.verification_url
          if (typeof uri !== 'string' || typeof data.user_code !== 'string') return
          let url
          try { url = new URL(uri) } catch { return }
          if (url.protocol !== 'https:' || !['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com'].includes(url.hostname)) return
          record.state = 'awaiting_login'
          record.login = {
            uri: url.href, code: data.user_code.slice(0, 64),
            expiresAt: Date.now() + Math.min(Math.max(Number(data.expires_in) || 900, 1), 1800) * 1000
          }
        }
      })
      session.bot._client?.on('session', () => {
        session.authPending = false
        if (!current()) finish()
      })
      session.bot.on('connect', () => {
        session.authPending = false
        if (current()) { record.state = 'connecting'; record.login = null }
        else finish()
      })
      session.bot.on('spawn', () => {
        if (!current()) { this.clearSession(session); return }
        session.authPending = false
        record.state = 'online'
        record.login = null
        record.error = null
        record.attempt = 0
      })
      session.bot.on('kicked', () => {
        if (current()) record.error = 'Disconnected by server'
      })
      session.bot.on('error', () => {
        // Never expose raw library errors: they may contain credentials.
        if (current()) record.error = 'Login or connection failed; check account ownership, server address and version'
        // A failed version probe may leave its device flow polling. Fence its
        // eventual connection permanently, but let failed/expired logins retry.
        session.authPending = false
        session.cancelled = true
        finish()
      })
      session.bot.on('end', () => {
        if (session.authPending && current()) {
          record.desired = false
          record.state = 'error'
          record.error = 'Connection ended while Microsoft authentication was pending'
        }
        session.cancelled = true
        finish()
      })
    } catch {
      session.authPending = false
      session.cancelled = true
      record.error = 'Could not create bot; check server version and profile directory'
      finish()
    }
  }

  clearSession (session) {
    for (const timer of session.holds.values()) this.timers.clearTimeout(timer)
    session.holds.clear()
    try { session.bot?.clearControlStates() } catch {}
    for (const socket of session.sockets) socket.destroy()
    session.sockets.clear()
    if (session.cancelled && !session.ending) {
      session.ending = true
      try { session.bot?.end('Manager stopped') } catch {}
    }
  }

  cancelRetry (record) {
    if (record.retry !== null) this.timers.clearTimeout(record.retry)
    record.retry = null
  }

  reconnect (record) {
    if (!record.config.reconnect || !record.desired || this.closed || record.retry !== null) return
    if (record.attempt >= 8) { record.state = 'error'; record.desired = false; return }
    const delay = Math.min(1000 * 2 ** record.attempt++, 60000)
    record.state = 'reconnecting'
    record.retry = this.timers.setTimeout(() => {
      record.retry = null
      this.launch(record)
    }, delay)
  }

  stopRecord (id, record) {
    record.desired = false
    this.cancelRetry(record)
    record.attempt = 0
    record.login = null
    record.state = 'stopped'
    const session = this.sessions.get(id)
    if (!session) return
    session.cancelled = true
    this.clearSession(session)
    if (!session.authPending && this.sessions.get(id) === session) this.sessions.delete(id)
  }

  stop (id) {
    const record = this.get(id)
    this.stopRecord(id, record)
    return this.statusAccount(record)
  }

  online (id) {
    const record = this.get(id)
    const session = this.sessions.get(id)
    if (record.state !== 'online' || !session || session.cancelled) fail('Account is not online', 409)
    return session
  }

  chat (id, input) {
    object(input, ['message'])
    if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 256 ||
        /[\x00-\x1f\x7f]/.test(input.message)) fail('message must contain 1–256 characters without control characters')
    this.online(id).bot.chat(input.message)
  }

  move (id, input) {
    object(input, ['control', 'durationMs'])
    if (!CONTROLS.has(input.control) || !Number.isInteger(input.durationMs) || input.durationMs < 50 || input.durationMs > 5000) {
      fail('Invalid control or durationMs (50–5000)')
    }
    const session = this.online(id)
    if (session.holds.has(input.control)) this.timers.clearTimeout(session.holds.get(input.control))
    session.bot.setControlState(input.control, true)
    session.holds.set(input.control, this.timers.setTimeout(() => {
      session.holds.delete(input.control)
      if (!session.cancelled) {
        try { session.bot.setControlState(input.control, false) } catch {}
      }
    }, input.durationMs))
  }

  async look (id, input) {
    object(input, ['yaw', 'pitch'])
    if (!Number.isFinite(input.yaw) || Math.abs(input.yaw) > Math.PI ||
        !Number.isFinite(input.pitch) || Math.abs(input.pitch) > Math.PI / 2) fail('Invalid yaw or pitch in radians')
    await this.online(id).bot.look(input.yaw, input.pitch)
  }

  shutdown () {
    this.closed = true
    for (const [id, record] of this.accounts) this.stopRecord(id, record)
    for (const session of this.sessions.values()) {
      session.cancelled = true
      this.clearSession(session)
    }
  }
}

module.exports = { AccountManager, accountConfig, object }
