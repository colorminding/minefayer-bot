'use strict'

let token = ''
let generation = 0
let refreshing = false
const cards = new Map()
const notice = document.getElementById('notice')

function element (tag, text) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function lock () {
  token = ''
  generation++
  document.getElementById('token').value = ''
  document.getElementById('dashboard').hidden = true
  document.getElementById('accounts').replaceChildren()
  cards.clear()
}

async function api (route, method = 'GET', body) {
  if (!token) throw new Error('Unlock the dashboard first')
  const response = await fetch(route, {
    method,
    headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
    cache: 'no-store',
    credentials: 'omit'
  })
  const data = await response.json()
  if (response.status === 401) lock()
  if (!response.ok) throw new Error(data.error || 'Request failed')
  return data
}

async function action (route, method, body) {
  try {
    await api(route, method, body)
    notice.textContent = ''
    await refresh()
  } catch (error) { notice.textContent = error.message }
}

function button (text, handler) {
  const node = element('button', text)
  node.type = 'button'
  node.addEventListener('click', handler)
  return node
}

function createCard (account) {
  const root = element('article')
  const title = element('h3')
  const state = element('p')
  const login = element('p')
  const base = `/api/accounts/${account.id}`
  root.append(title, state, login)
  root.append(
    button('Start', () => action(`${base}/start`, 'POST', {})),
    button('Stop', () => action(`${base}/stop`, 'POST', {})),
    button('Delete', () => {
      if (window.confirm('Remove this account? The private login cache remains on disk.')) action(base, 'DELETE')
    })
  )
  const chat = element('form')
  const message = element('input')
  message.placeholder = 'Chat or /command'
  message.maxLength = 256
  message.required = true
  message.setAttribute('aria-label', 'Chat message')
  const send = element('button', 'Send')
  chat.append(message, send)
  chat.addEventListener('submit', event => {
    event.preventDefault()
    action(`${base}/chat`, 'POST', { message: message.value })
    message.value = ''
  })
  root.append(chat, element('p', 'Movement: click to hold for 500 ms (no continuous movement).'))
  for (const control of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
    root.append(button(control, () => action(`${base}/move`, 'POST', { control, durationMs: 500 })))
  }
  const look = element('form')
  const yaw = element('input')
  const pitch = element('input')
  for (const [input, label, max] of [[yaw, 'Yaw (degrees)', 180], [pitch, 'Pitch (degrees)', 90]]) {
    input.type = 'number'
    input.min = -max
    input.max = max
    input.step = 'any'
    input.value = '0'
    input.required = true
    const wrapper = element('label', label)
    wrapper.append(input)
    look.append(wrapper)
  }
  look.append(element('button', 'Look'))
  look.addEventListener('submit', event => {
    event.preventDefault()
    action(`${base}/look`, 'POST', { yaw: Number(yaw.value) * Math.PI / 180, pitch: Number(pitch.value) * Math.PI / 180 })
  })
  root.append(look)
  return { root, title, state, login }
}

async function refresh () {
  if (!token || refreshing) return
  refreshing = true
  const epoch = generation
  try {
    const data = await api('/api/status')
    if (epoch !== generation || !token) return
    document.getElementById('dashboard').hidden = false
    document.getElementById('server').textContent = `Server: ${data.server.host}:${data.server.port} (${data.server.version})`
    const present = new Set()
    for (const account of data.accounts) {
      present.add(account.id)
      let card = cards.get(account.id)
      if (!card) {
        card = createCard(account)
        cards.set(account.id, card)
        document.getElementById('accounts').append(card.root)
      }
      card.title.textContent = `${account.username} — ${account.auth}`
      card.state.textContent = `${account.state}${account.error ? `: ${account.error}` : ''}${account.pendingLogin ? ' (Microsoft authentication pending; finish login or wait for expiry before restarting)' : ''}`
      card.login.replaceChildren()
      if (account.login) {
        const link = element('a', 'Open Microsoft device login')
        const uri = new URL(account.login.uri)
        if (uri.protocol === 'https:' && ['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com'].includes(uri.hostname)) {
          link.href = uri.href
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          card.login.append(link, element('span', ` Code: ${account.login.code} (expires ${new Date(account.login.expiresAt).toLocaleTimeString()})`))
        }
      }
    }
    for (const [id, card] of cards) {
      if (!present.has(id)) { card.root.remove(); cards.delete(id) }
    }
  } catch (error) {
    if (epoch === generation) notice.textContent = error.message
  } finally { refreshing = false }
}

document.getElementById('unlock').addEventListener('submit', event => {
  event.preventDefault()
  token = document.getElementById('token').value
  document.getElementById('token').value = ''
  generation++
  notice.textContent = ''
  refresh()
})
document.getElementById('lock').addEventListener('click', () => {
  lock()
  notice.textContent = 'Locked'
})
document.getElementById('add').addEventListener('submit', async event => {
  event.preventDefault()
  const form = event.currentTarget
  await action('/api/accounts', 'POST', {
    username: form.elements.username.value,
    auth: form.elements.auth.value,
    autostart: form.elements.autostart.checked,
    reconnect: form.elements.reconnect.checked
  })
})
setInterval(refresh, 3000)
