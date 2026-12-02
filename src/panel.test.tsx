import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { BridgeSnapshot } from './types'

const snapshot: BridgeSnapshot = {
  connection: { state: 'unconfigured', since: 0 },
  targetBot: 'Tars',
  hasToken: false,
  webhookConfigured: false,
  routes: [],
  allowedChannelIds: [],
  requestTimeoutSec: 600,
  ownerPaired: false,
  stats: { totalRequests: 0, inFlight: 0, notifications: 0 }
}

test('panel saves the token through the worker and shows the pairing code', async () => {
  const saved: string[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => snapshot,
      'bridge.saveToken': ({ token }) => (saved.push(token), { ...snapshot, hasToken: true }),
      'bridge.generatePairingCode': () => ({ code: '123456', expiresAt: 1 })
    }
  })
  const view = await mount(panel, { host })
  await view.type({ label: 'Discord bot token' }, 'abc.def')
  await view.press({ text: 'Save token' })
  assert.deepEqual(saved, ['abc.def'])
  assert.equal(view.valueOf({ label: 'Discord bot token' }), '')
  await view.press({ text: 'Generate pairing code' })
  assert.ok(view.find({ text: '/pair 123456' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
