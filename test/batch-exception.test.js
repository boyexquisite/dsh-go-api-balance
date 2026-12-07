import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { configPath, saveConfig } from '../lib/config.js'
import { createStore } from '../lib/index.js'
import { presetDraft } from '../lib/presets.js'
import { panelData } from '../lib/view.js'

const caps = { locale: 'zh-CN', components: ['form', 'textField', 'tabs'] }
const makeProvider = () => ({
  ...presetDraft('custom'), id: 'p_abc12345', name: 'Example',
  url: 'https://api.example.test/balance', authType: 'bearer', secret: 'secret',
  balancePath: 'data.balance', enriched: true, generation: 'g1', symbol: '¥',
})
async function setup (t, runner, now) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-batch-'))
  t.after(() => fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await saveConfig({ v: 1, providers: [makeProvider()], settings: { refreshOnOpen: false, timeoutMs: 12000 } }, configPath(home))
  const store = createStore({ home, runner, now, fetchImpl: async () => { throw new Error('unexpected actual fetch') } })
  await store.ensureReady()
  t.after(() => store.dispose())
  return { store, home }
}
async function refresh (store) {
  return store.actions.refresh({}, { locale: 'zh-CN', value: {} }).result()
}
const card = (store) => panelData(store.state, caps, { rows: false }).cards[0]
const success = (now, balance = 123) => ({ id: 'p_abc12345', ok: true, balance, symbol: '¥', fetchedAt: now, usage: [] })
function subscribeUntil (store, predicate) {
  let panel
  store.attach({ panel (_id, def) { panel = def }, refresh () {} })
  let timer
  let cancel
  const promise = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('background refresh did not update the panel')), 2500)
    cancel = panel.data({ sessionId: 'batch' }, (data) => {
      if (predicate(data)) resolve(data)
    }, caps)
  }).finally(() => { clearTimeout(timer); cancel?.() })
  return promise
}

test('whole-run exceptions are visible for manual and background refresh and clear on success', async (t) => {
  let now = new Date(2026, 10, 12, 9, 12).getTime()
  let fail = false
  const runner = {
    async queryAll () { if (fail) throw new Error('raw-secret-must-not-leak'); return [success(now)] },
    clearTokenCache () {},
  }
  const { store, home } = await setup(t, runner, () => now)
  await refresh(store)
  assert.equal(card(store).balance, '¥123.00')
  fail = true
  now += 1000
  assert.match((await refresh(store)).toast, /失败/)
  assert.equal(card(store).balance, '¥123.00')
  assert.match(card(store).status, /^刷新失败/)
  assert.notEqual(card(store).error, '')
  assert.ok(!JSON.stringify(store.state.results).includes('raw-secret-must-not-leak'))
  fail = false
  now += 1000
  await refresh(store)
  assert.match(card(store).status, /^成功/)
  assert.equal(card(store).error, '')
  fail = true
  now += 65000
  store.state.config.settings.refreshOnOpen = true
  await subscribeUntil(store, (data) => data.cards?.[0]?.status?.startsWith('刷新失败'))
  assert.equal(card(store).balance, '¥123.00')
  const restored = createStore({ home, runner, now: () => now })
  t.after(() => restored.dispose())
  await restored.ensureReady()
  assert.match(card(restored).status, /^刷新失败/)
})

test('an older background exception cannot overwrite a newer manual success', async (t) => {
  let now = new Date(2026, 10, 12, 9, 12).getTime()
  let mode = 'ok'
  let rejectOld
  let started
  const began = new Promise((resolve) => { started = resolve })
  const runner = {
    queryAll () {
      if (mode === 'hold') return new Promise((_resolve, reject) => { rejectOld = reject; started() })
      return Promise.resolve([success(now, mode === 'new' ? 456 : 123)])
    },
    clearTokenCache () {},
  }
  const { store } = await setup(t, runner, () => now)
  await refresh(store)
  now += 65000
  mode = 'hold'
  store.state.config.settings.refreshOnOpen = true
  let panel
  store.attach({ panel (_id, def) { panel = def }, refresh () {} })
  const cancel = panel.data({ sessionId: 'batch' }, () => {}, caps)
  t.after(cancel)
  await Promise.race([began, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('background did not start')), 2500))])
  mode = 'new'
  now += 1000
  await refresh(store)
  assert.equal(card(store).balance, '¥456.00')
  rejectOld(new Error('old background failure'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(card(store).balance, '¥456.00')
  assert.match(card(store).status, /^成功/)
  assert.equal(card(store).error, '')
})
