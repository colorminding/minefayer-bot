'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const https = require('node:https')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')

const VERSION = '2026.11.2'
const RELEASES = {
  x64: { asset: 'cloudflared-linux-amd64', sha256: '56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf' },
  arm64: { asset: 'cloudflared-linux-arm64', sha256: '04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281' }
}
const MAX_BYTES = 100 * 1024 * 1024
const DOWNLOAD_TIMEOUT = 120000
const ALLOWED_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
const CACHE = path.resolve(__dirname, '../.cloudflared-bin')
const CHILD_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']

function requestAsset (url, signal, redirects = 0) {
  return new Promise((resolve, reject) => {
    let parsed
    try { parsed = new URL(url) } catch { return reject(new Error('Invalid download URL')) }
    if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname) ||
        parsed.port || parsed.username || parsed.password) {
      return reject(new Error('Download redirect to an untrusted host was blocked'))
    }
    const req = https.get(parsed, { signal, headers: { 'User-Agent': 'minefayer-bot' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.resume()
        if (redirects >= 5 || !res.headers.location) return reject(new Error('Too many or invalid download redirects'))
        let next
        try { next = new URL(res.headers.location, parsed).href } catch { return reject(new Error('Invalid download redirect')) }
        resolve(requestAsset(next, signal, redirects + 1))
      } else if (res.statusCode !== 200) {
        res.resume()
        reject(new Error(`Download returned HTTP ${res.statusCode}`))
      } else if (Number(res.headers['content-length']) > MAX_BYTES) {
        res.destroy()
        reject(new Error('Download exceeds size limit'))
      } else {
        resolve(res)
      }
    })
    req.on('error', reject)
  })
}

async function digestFile (file, signal) {
  const hash = crypto.createHash('sha256')
  let size = 0
  for await (const chunk of fs.createReadStream(file, { signal })) {
    size += chunk.length
    if (size > MAX_BYTES) throw new Error('Cached binary exceeds size limit')
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function provision ({ signal, platform = process.platform, arch = process.arch, cache = CACHE, releases = RELEASES, download = requestAsset } = {}) {
  const release = releases[arch]
  if (platform !== 'linux' || !release) throw new Error('Unsupported system: cloudflared requires Linux x64 or arm64')
  signal?.throwIfAborted()
  await fsp.mkdir(cache, { recursive: true, mode: 0o700 })
  const binary = path.join(cache, `${release.asset}-${VERSION}`)
  try {
    const stat = await fsp.lstat(binary)
    if (stat.isFile() && await digestFile(binary, signal) === release.sha256) {
      await fsp.chmod(binary, 0o700)
      signal?.throwIfAborted()
      return binary
    }
  } catch (error) {
    if (signal?.aborted) throw error
    if (error.code !== 'ENOENT') {
      if (error.message !== 'Cached binary exceeds size limit') throw error
    }
  }
  const temporary = path.join(cache, `.download-${crypto.randomBytes(16).toString('hex')}`)
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT)
  const downloadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const input = await download(`https://github.com/cloudflare/cloudflared/releases/download/${VERSION}/${release.asset}`, downloadSignal)
    let size = 0
    const hash = crypto.createHash('sha256')
    const verifier = new Transform({
      transform (chunk, encoding, callback) {
        size += chunk.length
        if (size > MAX_BYTES) return callback(new Error('Download exceeds size limit'))
        hash.update(chunk)
        callback(null, chunk)
      }
    })
    await pipeline(input, verifier, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o700 }), { signal: downloadSignal })
    if (hash.digest('hex') !== release.sha256) throw new Error('Downloaded binary SHA-256 mismatch')
    downloadSignal.throwIfAborted()
    await fsp.rename(temporary, binary)
    signal?.throwIfAborted()
    return binary
  } finally {
    await fsp.rm(temporary, { force: true })
  }
}

function startTunnel ({ token, onFailure, spawnProcess = spawn, provisionBinary = provision, env = process.env }) {
  const controller = new AbortController()
  let child
  let stopped = false
  let killTimer
  let failed = false
  function fail (message) {
    if (stopped || failed) return
    failed = true
    onFailure(message)
  }
  const ready = (async () => {
    try {
      const binary = await provisionBinary({ signal: controller.signal })
      if (stopped) return
      const childEnv = Object.fromEntries(CHILD_ENV.filter(key => env[key] !== undefined).map(key => [key, env[key]]))
      childEnv.TUNNEL_TOKEN = token
      child = spawnProcess(binary, ['tunnel', '--no-autoupdate', 'run'], {
        env: childEnv, stdio: 'ignore', shell: false
      })
      child.once('error', () => fail('Could not launch cloudflared; check executable permissions.'))
      child.once('exit', (code, signal) => {
        clearTimeout(killTimer)
        if (!stopped) fail(`cloudflared exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`}); check tunnel configuration and network.`)
      })
    } catch (error) {
      if (!stopped) {
        let detail = 'check network access and cache directory permissions.'
        if (error.message.includes('Unsupported system')) detail = error.message
        else if (error.message.includes('SHA-256 mismatch')) detail = 'downloaded binary failed SHA-256 verification.'
        else if (error.name === 'TimeoutError') detail = 'download timed out; check network access.'
        else if (error.code === 'EACCES' || error.code === 'EPERM') detail = 'check cache directory and executable permissions.'
        fail(`Could not provision cloudflared: ${detail}`)
      }
    }
  })()
  function stop () {
    if (stopped) return
    stopped = true
    controller.abort()
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 1000)
      killTimer.unref()
    }
  }
  return { ready, stop }
}

module.exports = { provision, startTunnel, requestAsset, VERSION, RELEASES, MAX_BYTES }
