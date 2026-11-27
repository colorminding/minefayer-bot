'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')
const { Readable } = require('node:stream')
const { provision, startTunnel, requestAsset, VERSION } = require('../lib/tunnel')

async function fixture (t) {
  const dir = path.join(__dirname, `tunnel-fixture-${crypto.randomBytes(8).toString('hex')}`)
  await fs.mkdir(dir)
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

function fakeChild () {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.signals = []
  child.kill = signal => { child.signals.push(signal); return true }
  return child
}

test('provisions verified binary atomically, rechecks cache and replaces corruption', async t => {
  const cache = await fixture(t)
  const data = Buffer.from('fake cloudflared executable')
  const sha256 = crypto.createHash('sha256').update(data).digest('hex')
  const releases = { x64: { asset: 'test-asset', sha256 } }
  let downloads = 0
  const options = {
    platform: 'linux', arch: 'x64', cache, releases,
    download: async (url) => {
      downloads++
      assert.equal(url, `https://github.com/cloudflare/cloudflared/releases/download/${VERSION}/test-asset`)
      return Readable.from([data])
    }
  }
  const binary = await provision(options)
  assert.equal((await fs.stat(binary)).mode & 0o777, 0o700)
  assert.deepEqual(await fs.readFile(binary), data)
  assert.equal(await provision(options), binary)
  assert.equal(downloads, 1)
  await fs.writeFile(binary, 'tampered')
  assert.equal(await provision(options), binary)
  assert.equal(downloads, 2)
  assert.deepEqual(await fs.readFile(binary), data)
  assert.deepEqual(await fs.readdir(cache), [path.basename(binary)])
})

test('rejects unverified and interrupted downloads without publishing partial files', async t => {
  const cache = await fixture(t)
  const releases = { x64: { asset: 'test-asset', sha256: '0'.repeat(64) } }
  const options = { platform: 'linux', arch: 'x64', cache, releases }
  await assert.rejects(provision({ ...options, download: async () => Readable.from(['bad']) }), /SHA-256 mismatch/)
  assert.deepEqual(await fs.readdir(cache), [])
  const abort = new AbortController()
  const input = new Readable({ read () { this.push('partial'); abort.abort() } })
  await assert.rejects(provision({ ...options, signal: abort.signal, download: async () => input }), { name: 'AbortError' })
  assert.deepEqual(await fs.readdir(cache), [])
})

test('rejects unsupported systems and untrusted download redirects', async t => {
  const cache = await fixture(t)
  await assert.rejects(provision({ cache, platform: 'win32', arch: 'x64' }), /Unsupported system/)
  await assert.rejects(provision({ cache, platform: 'linux', arch: 'ia32' }), /Unsupported system/)
  await assert.rejects(requestAsset('http://github.com/cloudflare', undefined), /untrusted/)
  await assert.rejects(requestAsset('https://github.com.evil.example/cloudflare', undefined), /untrusted/)
})

test('passes token only in environment and treats unexpected exit as fatal', async () => {
  const child = fakeChild()
  const failures = []
  let call
  const supervisor = startTunnel({
    token: 'test-placeholder', env: { EXAMPLE: 'value' },
    provisionBinary: async () => '/cache/cloudflared',
    spawnProcess: (...args) => { call = args; return child },
    onFailure: message => failures.push(message)
  })
  await supervisor.ready
  assert.equal(call[0], '/cache/cloudflared')
  assert.deepEqual(call[1], ['tunnel', '--no-autoupdate', 'run'])
  assert.deepEqual(call[2].env, { EXAMPLE: 'value', TUNNEL_TOKEN: 'test-placeholder' })
  assert.equal(call[2].shell, false)
  assert.equal(call[2].stdio, 'ignore')
  child.emit('exit', 1, null)
  child.emit('error', new Error('test-placeholder'))
  assert.equal(failures.length, 1)
  assert.match(failures[0], /exited unexpectedly/)
  assert.doesNotMatch(failures[0], /test-placeholder/)
})

test('shutdown cancels provisioning and cannot launch a late child', async () => {
  let finish
  let signal
  let spawned = false
  const supervisor = startTunnel({
    token: 'test-placeholder',
    provisionBinary: options => { signal = options.signal; return new Promise(resolve => { finish = resolve }) },
    spawnProcess: () => { spawned = true },
    onFailure: () => assert.fail('shutdown must not report a failure')
  })
  supervisor.stop()
  assert.equal(signal.aborted, true)
  finish('/cache/cloudflared')
  await supervisor.ready
  assert.equal(spawned, false)
})

test('shutdown terminates child and suppresses fatal handling', async () => {
  const child = fakeChild()
  const supervisor = startTunnel({
    token: 'test-placeholder', provisionBinary: async () => '/cache/cloudflared',
    spawnProcess: () => child,
    onFailure: () => assert.fail('shutdown must not report a failure')
  })
  await supervisor.ready
  supervisor.stop()
  supervisor.stop()
  assert.deepEqual(child.signals, ['SIGTERM'])
  child.signalCode = 'SIGTERM'
  child.emit('exit', null, 'SIGTERM')
})
