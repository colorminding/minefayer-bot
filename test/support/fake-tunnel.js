'use strict'

const tunnelPath = require.resolve('../../lib/tunnel')
require.cache[tunnelPath] = {
  id: tunnelPath,
  filename: tunnelPath,
  loaded: true,
  exports: {
    startTunnel ({ token }) {
      if (token !== 'test-placeholder') throw new Error('Unexpected token')
      console.log('fake tunnel started')
      return { stop () { console.log('fake tunnel stopped') } }
    }
  }
}
