'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { randomUUID } = require('node:crypto')
const { createDashboard, BODY_LIMIT } = require('../lib/http')

async function setup (t) {
  const token = randomUUID()
  const calls = []
  const manager = {
    status: () => ({ accounts: [{ username: 'private@example.com' }], server: { host: 'private-host' } }),
    add: input => { calls.push(['add', input]); return input },
    remove: id => calls.push(['remove', id]),
    start: id => ({ id, state: 'connecting' }),
    stop: id => ({ id, state: 'stopped' }),
    chat: (id, input) => calls.push(['chat', id, input]),
    move: (id, input) => calls.push(['move', id, input]),
    look: async (id, input) => calls.push(['look', id, input])
  }
  const server = createDashboard(manager, token)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const origin = `http://127.0.0.1:${server.address().port}`
  const auth = { Authorization: 'Bearer ' + token }
  return { server, origin, auth, calls, manager }
}

test('public dashboard contains no account data; all API routes require bearer', async t => {
  const { origin } = await setup(t)
  const shell = await fetch(origin)
  assert.equal(shell.status, 200)
  assert.equal((await shell.text()).includes('private@example.com'), false)
  assert.match(shell.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.equal(shell.headers.get('cache-control'), 'no-store')
  assert.equal(shell.headers.get('x-content-type-options'), 'nosniff')
  for (const route of ['/api/status', '/api/accounts', '/api/accounts/one/start', '/api/missing']) {
    const response = await fetch(origin + route)
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: 'Unauthorized' })
  }
  const query = await fetch(origin + '/api/status?token=secret')
  assert.equal(query.status, 400)
  const storage = await fetch(origin + '/accounts.json')
  assert.equal(storage.status, 404)
  const traversal = await fetch(origin + '/%2e%2e%2fbot.js')
  assert.equal(traversal.status, 404)
})

test('authenticated status and account/control routes', async t => {
  const { origin, auth, calls } = await setup(t)
  const response = await fetch(origin + '/api/status', { headers: auth })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).accounts[0].username, 'private@example.com')
  const post = async (route, input) => fetch(origin + route, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(input)
  })
  assert.equal((await post('/api/accounts', { username: 'owner@example.com' })).status, 201)
  for (const action of ['start', 'stop']) assert.equal((await post(`/api/accounts/one/${action}`, {})).status, 200)
  for (const [action, input] of [['chat', { message: 'hi' }], ['move', { control: 'forward', durationMs: 500 }], ['look', { yaw: 0, pitch: 0 }]]) {
    assert.equal((await post(`/api/accounts/one/${action}`, input)).status, 200)
  }
  assert.equal((await fetch(origin + '/api/accounts/one', { method: 'DELETE', headers: auth })).status, 200)
  assert.equal(calls.length, 5)
  assert.equal((await post('/api/accounts/one/start', { unexpected: true })).status, 400)
  assert.equal((await post('/api/accounts/one/attack', {})).status, 404)
})

test('rejects invalid JSON, wrong content-type and oversized body', async t => {
  const { origin, auth, calls } = await setup(t)
  const post = (body, contentType = 'application/json') => fetch(origin + '/api/accounts', {
    method: 'POST', headers: { ...auth, 'Content-Type': contentType }, body
  })
  assert.equal((await post('{bad')).status, 400)
  assert.equal((await post('{}', 'text/plain')).status, 415)
  const response = await post(JSON.stringify({ username: 'x'.repeat(BODY_LIMIT) }))
  assert.equal(response.status, 413)
  assert.equal(response.headers.get('connection'), 'close')
  assert.equal(calls.length, 0)
})

test('streamed oversized body is bounded and internal errors are not disclosed', async t => {
  const { origin, auth, manager, calls } = await setup(t)
  const status = await new Promise((resolve, reject) => {
    const request = http.request(origin + '/api/accounts', {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }
    }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
    request.on('error', reject)
    request.write('x'.repeat(BODY_LIMIT))
    request.end('x'.repeat(BODY_LIMIT))
  })
  assert.equal(status, 413)
  assert.equal(calls.length, 0)
  manager.add = () => { throw new Error('******') }
  const response = await fetch(origin + '/api/accounts', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}'
  })
  assert.deepEqual(await response.json(), { error: 'Operation failed' })
})

test('partial JSON body times out instead of hanging indefinitely', async t => {
  const { origin, auth } = await setup(t)
  const status = await new Promise((resolve, reject) => {
    const request = http.request(origin + '/api/accounts', {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Content-Length': '100' }
    }, response => {
      response.resume()
      response.on('end', () => { request.destroy(); resolve(response.statusCode) })
    })
    request.on('error', error => { if (error.code !== 'ECONNRESET') reject(error) })
    request.write('{')
  })
  assert.equal(status, 408)
})
