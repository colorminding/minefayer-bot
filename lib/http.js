'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { timingSafeEqual } = require('node:crypto')
const { object } = require('./manager')

const BODY_LIMIT = 16 * 1024
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
}

function readBody (request) {
  return new Promise((resolve, reject) => {
    let length = 0
    const chunks = []
    let complete = false
    const fail = (message, status) => {
      if (complete) return
      complete = true
      clearTimeout(timeout)
      reject(Object.assign(new Error(message), { status }))
    }
    const timeout = setTimeout(() => fail('Request body timed out', 408), 5000)
    request.on('data', chunk => {
      length += chunk.length
      if (length > BODY_LIMIT) fail('Request body too large', 413)
      else if (!complete) chunks.push(chunk)
    })
    request.on('error', () => fail('Invalid request body', 400))
    request.on('aborted', () => fail('Request aborted', 400))
    request.on('end', () => {
      if (complete) return
      clearTimeout(timeout)
      complete = true
      try { resolve(length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }))
      }
    })
  })
}

function createDashboard (manager, token) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('A strong manager token is required')
  const expected = Buffer.from('Bearer ' + token)
  const assets = new Map([
    ['/', { type: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(__dirname, '../public/index.html')) }],
    ['/app.js', { type: 'text/javascript; charset=utf-8', body: fs.readFileSync(path.join(__dirname, '../public/app.js')) }],
    ['/style.css', { type: 'text/css; charset=utf-8', body: fs.readFileSync(path.join(__dirname, '../public/style.css')) }]
  ])
  const server = http.createServer(async (request, response) => {
    for (const [key, value] of Object.entries(HEADERS)) response.setHeader(key, value)
    const send = (status, value) => {
      if (response.destroyed || response.writableEnded) return
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify(value))
    }
    let pathname
    try {
      const url = new URL(request.url, 'http://dashboard.local')
      if (url.search) { send(400, { error: 'Query parameters are not supported' }); return }
      pathname = url.pathname
    } catch { send(400, { error: 'Invalid URL' }); return }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      const actual = Buffer.from(request.headers.authorization || '')
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        response.setHeader('WWW-Authenticate', 'Bearer')
        response.setHeader('Connection', 'close')
        send(401, { error: 'Unauthorized' })
        return
      }
      try {
        if (request.method === 'GET' && pathname === '/api/status') { send(200, manager.status()); return }
        if (request.method === 'POST' && pathname === '/api/accounts') {
          if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
            send(415, { error: 'Content-Type must be application/json' }); return
          }
          send(201, manager.add(await readBody(request)))
          return
        }
        const match = /^\/api\/accounts\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?:\/(start|stop|chat|move|look))?$/.exec(pathname)
        if (!match) { send(404, { error: 'Not found' }); return }
        const [, id, action] = match
        if (request.method === 'DELETE' && !action) {
          manager.remove(id)
          send(200, { ok: true })
          return
        }
        if (request.method !== 'POST' || !action) { send(405, { error: 'Method not allowed' }); return }
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
          send(415, { error: 'Content-Type must be application/json' }); return
        }
        const body = await readBody(request)
        if (action === 'start' || action === 'stop') {
          object(body, [])
          send(200, manager[action](id))
        } else {
          await manager[action](id, body)
          send(200, { ok: true })
        }
      } catch (error) {
        if (error.status === 413 || error.status === 408) response.setHeader('Connection', 'close')
        send(error.status || 500, { error: error.status ? error.message : 'Operation failed' })
      }
      return
    }
    const asset = assets.get(pathname)
    if (!asset) { send(404, { error: 'Not found' }); return }
    if (!['GET', 'HEAD'].includes(request.method)) { send(405, { error: 'Method not allowed' }); return }
    response.writeHead(200, { 'Content-Type': asset.type })
    response.end(request.method === 'HEAD' ? undefined : asset.body)
  })
  server.requestTimeout = 10000
  server.headersTimeout = 10000
  server.keepAliveTimeout = 5000
  server.maxHeadersCount = 32
  server.on('clientError', (_, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    else socket.destroy()
  })
  return server
}

module.exports = { createDashboard, BODY_LIMIT }
