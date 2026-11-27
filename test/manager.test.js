'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmpdir } = require('node:os')
const { EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const { AccountManager, accountConfig } = require('../lib/manager')
const { loadConfig } = require('../lib/config')

function setup (t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'mineflayer-test-'))
  const config = {
    mcHost: 'localhost', mcPort: 25565, accountsFile: path.join(root, 'accounts.json'),
    profilesDir: path.join(root, 'profiles'), allowOffline: true, ...overrides
  }
  const bots = []
  const scheduled = new Map()
  let timerId = 0
  const manager = new AccountManager(config, options => {
    const bot = new EventEmitter()
    bot._client = new EventEmitter()
    bot.options = options
    bot.controls = []
    bot.clearControlStates = () => bot.controls.push(['clear'])
    bot.setControlState = (...args) => bot.controls.push(args)
    bot.chat = message => { bot.lastChat = message }
    bot.look = async (...args) => { bot.lastLook = args }
    bot.end = () => bot.emit('end')
    bots.push(bot)
    return bot
  }, {
    setTimeout: (fn, delay) => { const id = ++timerId; scheduled.set(id, { fn, delay }); return id },
    clearTimeout: id => scheduled.delete(id)
  })
  t.after(() => { manager.shutdown(); fs.rmSync(root, { recursive: true, force: true }) })
  return { manager, config, bots, scheduled, root }
}

test('startup config requires token and validates ports and offline opt-in', () => {
  assert.throws(() => loadConfig({}), /MANAGER_TOKEN/)
  assert.throws(() => loadConfig({ MANAGER_TOKEN: 'x'.repeat(31) }), /MANAGER_TOKEN/)
  const env = { MANAGER_TOKEN: randomUUID() }
  const config = loadConfig(env)
  assert.equal(config.mcHost, 'localhost')
  assert.equal(config.mcPort, 25565)
  assert.equal(config.port, 3000)
  assert.equal(config.host, '0.0.0.0')
  assert.equal(config.mcVersion, undefined)
  assert.equal(config.allowOffline, false)
  assert.throws(() => loadConfig({ ...env, PORT: '1.5' }), /PORT/)
  assert.throws(() => loadConfig({ ...env, ALLOW_OFFLINE: 'yes' }), /ALLOW_OFFLINE/)
})

test('account validation rejects path traversal, malformed types and credentials', () => {
  const base = { id: 'player', username: 'owner@example.com' }
  for (const extra of [
    { id: '../escape' }, { id: '' }, { username: 1 }, { username: 'a\nb' },
    { username: 'x'.repeat(255) }, { auth: 'mojang' }, { autostart: 'false' },
    { reconnect: 1 }, { password: 'never-save' }, { auth: null }
  ]) assert.throws(() => accountConfig({ ...base, ...extra }, false))
  assert.throws(() => accountConfig({ ...base, auth: 'offline' }, false), /disabled/)
  assert.throws(() => accountConfig({ ...base, auth: 'offline' }, true), /offline username/)
})

test('account file persists only approved fields and isolates private profiles', t => {
  const { manager, config, bots } = setup(t)
  manager.add({ id: 'one', username: 'Player', auth: 'offline' })
  assert.throws(() => manager.add({ id: 'two', username: 'PLAYER', auth: 'offline' }), /already configured/)
  const disk = JSON.parse(fs.readFileSync(config.accountsFile))
  assert.deepEqual(disk, [{ id: 'one', username: 'Player', auth: 'offline', autostart: false, reconnect: false }])
  assert.equal(fs.statSync(config.accountsFile).mode & 0o777, 0o600)
  manager.start('one')
  assert.equal(bots[0].options.profilesFolder, path.join(config.profilesDir, 'one'))
  assert.equal(fs.statSync(bots[0].options.profilesFolder).mode & 0o777, 0o700)
  assert.equal(bots[0].options.version, false)
})

test('movement holds release and all controls/timers clear on stop', async t => {
  const { manager, bots, scheduled } = setup(t)
  manager.add({ id: 'one', username: 'Player', auth: 'offline' })
  manager.start('one')
  const bot = bots[0]
  bot.emit('spawn')
  manager.move('one', { control: 'forward', durationMs: 500 })
  manager.move('one', { control: 'forward', durationMs: 600 })
  assert.equal(scheduled.size, 1)
  const [id, timer] = [...scheduled][0]
  scheduled.delete(id)
  timer.fn()
  assert.deepEqual(bot.controls.at(-1), ['forward', false])
  manager.chat('one', { message: '/list' })
  assert.equal(bot.lastChat, '/list')
  await manager.look('one', { yaw: 1, pitch: 0.5 })
  assert.deepEqual(bot.lastLook, [1, 0.5])
  assert.throws(() => manager.move('one', { control: 'attack', durationMs: 500 }))
  assert.throws(() => manager.move('one', { control: 'forward', durationMs: 5001 }))
  assert.throws(() => manager.chat('one', { message: 'x'.repeat(257) }))
  await assert.rejects(manager.look('one', { yaw: 5, pitch: 0 }))
  manager.move('one', { control: 'jump', durationMs: 500 })
  manager.stop('one')
  assert.equal(scheduled.size, 0)
  assert.equal(manager.status().accounts[0].state, 'stopped')
  assert.throws(() => manager.chat('one', { message: 'hello' }), /not online/)
})

test('pending Microsoft login stop blocks restart and stale post-auth connections', t => {
  const { manager, bots } = setup(t)
  manager.add({ id: 'one', username: 'owner@example.com' })
  manager.start('one')
  manager.start('one')
  assert.equal(bots.length, 1)
  const old = bots[0]
  old.options.onMsaCode({ verification_uri: 'https://www.microsoft.com/link', user_code: 'ABCD', expires_in: 900, access_token: 'secret' })
  assert.equal(manager.status().accounts[0].login.code, 'ABCD')
  assert.equal(JSON.stringify(manager.status()).includes('secret'), false)
  manager.stop('one')
  assert.equal(manager.status().accounts[0].login, null)
  assert.equal(manager.status().accounts[0].pendingLogin, true)
  assert.throws(() => manager.start('one'), /pending/)
  old._client.emit('session', { accessToken: 'not-exposed' })
  let connected = false
  old.options.connect({ setSocket: () => { connected = true } })
  assert.equal(connected, false)
  manager.start('one')
  assert.equal(bots.length, 2)
  bots[1].emit('spawn')
  old.emit('spawn')
  old.emit('end')
  old.emit('error', new Error('******'))
  old.options.connect({ setSocket: () => { connected = true } })
  assert.equal(manager.status().accounts[0].state, 'online')
  assert.equal(manager.status().accounts[0].error, null)
  assert.equal(connected, false)
})

test('device link allowlist and upstream error redaction', t => {
  const { manager, bots } = setup(t)
  manager.add({ id: 'one', username: 'owner@example.com' })
  manager.start('one')
  bots[0].options.onMsaCode({ verification_uri: 'https://evil.example', user_code: 'X' })
  assert.equal(manager.status().accounts[0].login, null)
  bots[0].emit('error', new Error('accessToken=private-token'))
  assert.equal(JSON.stringify(manager.status()).includes('private-token'), false)
})

test('disconnect retries are bounded exponential, idempotent and independent', t => {
  const { manager, bots, scheduled } = setup(t)
  manager.add({ id: 'one', username: 'Player', auth: 'offline', reconnect: true })
  manager.add({ id: 'two', username: 'Other', auth: 'offline' })
  manager.start('one')
  manager.start('two')
  bots[1].emit('spawn')
  const delays = []
  for (let i = 0; i < 8; i++) {
    const current = bots.at(-1).options.username === 'Player' ? bots.at(-1) : bots[0]
    current.emit('error', new Error('network'))
    current.emit('end')
    assert.equal(scheduled.size, 1)
    const [id, timer] = [...scheduled][0]
    delays.push(timer.delay)
    scheduled.delete(id)
    timer.fn()
  }
  bots.at(-1).emit('end')
  assert.equal(scheduled.size, 0)
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000])
  assert.equal(manager.status().accounts.find(account => account.id === 'two').state, 'online')
  assert.equal(manager.status().accounts.find(account => account.id === 'one').state, 'error')
})

test('remove pending login reserves identity until auth settles; shutdown clears retry', t => {
  const { manager, bots, scheduled } = setup(t)
  manager.add({ id: 'one', username: 'owner@example.com' })
  manager.start('one')
  manager.remove('one')
  assert.equal(manager.status().accounts.length, 0)
  assert.throws(() => manager.add({ id: 'two', username: 'OWNER@example.com' }), /pending/)
  bots[0]._client.emit('session', {})
  manager.add({ id: 'two', username: 'owner@example.com', reconnect: true })
  manager.start('two')
  bots[1]._client.emit('session', {})
  bots[1].emit('error', new Error('failed'))
  assert.equal(scheduled.size, 1)
  manager.shutdown()
  assert.equal(scheduled.size, 0)
  assert.throws(() => manager.start('two'), /shutting down/)
})

test('version probe or auth error permits retry but permanently fences stale login', t => {
  const { manager, bots } = setup(t)
  manager.add({ id: 'one', username: 'owner@example.com' })
  manager.start('one')
  const old = bots[0]
  old.emit('error', new Error('version probe failed'))
  assert.equal(manager.status().accounts[0].state, 'error')
  assert.equal(manager.status().accounts[0].pendingLogin, false)
  manager.start('one')
  bots[1].emit('spawn')
  let connected = false
  old._client.emit('session', {})
  old.options.connect({ setSocket: () => { connected = true } })
  old.emit('error', new Error('late auth failure'))
  old.emit('end')
  assert.equal(connected, false)
  assert.equal(manager.status().accounts[0].state, 'online')
  assert.equal(manager.status().accounts[0].error, null)
  manager.remove('one')
  manager.add({ id: 'two', username: 'owner@example.com' })
  assert.equal(manager.status().accounts[0].state, 'stopped')
})

test('loaded duplicate usernames and symlink profile directories are rejected', t => {
  const { manager, config, root } = setup(t)
  fs.writeFileSync(config.accountsFile, JSON.stringify([
    { id: 'one', username: 'Owner@example.com' }, { id: 'two', username: 'owner@example.com' }
  ]))
  assert.throws(() => new AccountManager(config, () => {}), /Duplicate username/)
  fs.unlinkSync(config.accountsFile)
  fs.mkdirSync(path.join(root, 'elsewhere'))
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(config.profilesDir, 'one'))
  manager.add({ id: 'one', username: 'Player', auth: 'offline' })
  manager.start('one')
  assert.equal(manager.status().accounts[0].state, 'error')
})
