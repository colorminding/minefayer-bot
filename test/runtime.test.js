'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmpdir } = require('node:os')
const net = require('node:net')
const { randomUUID } = require('node:crypto')
const { spawn, spawnSync } = require('node:child_process')
const protocol = require('minecraft-protocol')

const entrypoint = path.resolve(__dirname, '../bot.js')

test('actual entrypoint fails safely when MANAGER_TOKEN is missing', () => {
  const result = spawnSync(process.execPath, [entrypoint], {
    env: { ...process.env, MANAGER_TOKEN: '' }, encoding: 'utf8', timeout: 10000
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /MANAGER_TOKEN is required/)
})

test('real Mineflayer offline loopback login, authenticated dashboard and SIGTERM', { timeout: 20000 }, async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'mineflayer-runtime-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mcServer = protocol.createServer({ host: '127.0.0.1', port: 0, version: '1.21.1', 'online-mode': false })
  mcServer.on('error', () => {})
  await new Promise(resolve => mcServer.once('listening', resolve))
  t.after(() => {
    for (const client of Object.values(mcServer.clients)) client.end('Test ended')
    mcServer.close()
  })
  const reservation = net.createServer()
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve))
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const accountsFile = path.join(root, 'accounts.json')
  fs.writeFileSync(accountsFile, JSON.stringify([
    { id: 'smoke', username: 'SmokePlayer', auth: 'offline', autostart: true, reconnect: false }
  ]))
  const token = randomUUID()
  const loggedIn = new Promise(resolve => mcServer.once('login', client => {
    resolve(client.username)
    setTimeout(() => client.end('Intentional test disconnect'), 50)
  }))
  const child = spawn(process.execPath, [entrypoint], {
    env: {
      ...process.env, MANAGER_TOKEN: token, HOST: '127.0.0.1', PORT: String(port),
      MC_HOST: '127.0.0.1', MC_PORT: String(mcServer.socketServer.address().port), MC_VERSION: '1.21.1',
      ACCOUNTS_FILE: accountsFile, PROFILES_DIR: path.join(root, 'profiles'), ALLOW_OFFLINE: 'true'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stderr.on('data', data => { output += data })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
  })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', data => {
      output += data
      if (output.includes('dashboard listening')) resolve()
    })
    child.once('exit', code => reject(new Error(`Entrypoint exited early (${code}): ${output}`)))
  })
  assert.equal(await loggedIn, 'SmokePlayer')
  const response = await fetch(`http://127.0.0.1:${port}/api/status`, {
    headers: { Authorization: 'Bearer ' + token }
  })
  assert.equal(response.status, 200)
  const status = await response.json()
  assert.equal(status.accounts[0].id, 'smoke')
  assert.equal(status.accounts[0].auth, 'offline')
  assert.equal(child.exitCode, null)
  child.kill('SIGTERM')
  const exit = await exited
  assert.equal(exit.code, 0, output)
  assert.equal(exit.signal, null)
})
