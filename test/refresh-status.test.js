import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { configPath, saveConfig } from '../lib/config.js'
import { apply } from '../lib/index.js'
import { presetDraft } from '../lib/presets.js'
import { panelData } from '../lib/view.js'

const full = { locale: 'zh-CN', components: ['form', 'textField', 'tabs'] }
const old = { locale: 'zh-CN', components: [] }
const provider = () => ({
  ...presetDraft('custom'), id: 'p_abc12345', name: 'DeepSeek',
  url: 'https://api.example.test/balance', authType: 'bearer', secret: 'sk-secret-123456',
  balancePath: 'data.balance', enriched: true, generation: 'g1', symbol: '¥',
})
const host = () => ({ get: () => undefined, inject: (_deps, fn) => fn({ dshGo: { panel () {}, refresh () {} } }) })
const response = (balance) => ({ ok: true, status: 200, headers: new Map(), async text () { return JSON.stringify({ data: { balance } }) } })
async function setup (t, options = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-status-'))
  t.after(() => fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await saveConfig({ v: 1, providers: [provider()], settings: { refreshOnOpen: false, timeoutMs: 12000 } }, configPath(home))
  const store = apply(host(), { home, ...options })
  await store.ensureReady()
  t.after(() => store.dispose())
  return { home, store }
}
async function refresh (store) {
  const action = store.actions.refresh({}, { locale: 'zh-CN', value: {} })
  return action.result()
}
function nodes (value, predicate, found = []) {
  if (Array.isArray(value)) for (const item of value) nodes(item, predicate, found)
  else if (value && typeof value === 'object') {
    if (predicate(value)) found.push(value)
    for (const item of Object.values(value)) nodes(item, predicate, found)
  }
  return found
}

test('failure keeps the last balance, shows failure and success times, and clears after recovery', async (t) => {
  let now = new Date(2026, 10, 12, 9, 12).getTime()
  let fail = false
  let balance = 123.45
  const { home, store } = await setup(t, {
    now: () => now,
    fetchImpl: async () => { if (fail) throw new Error('network down'); return response(balance) },
  })
  await refresh(store)
  now = new Date(2026, 10, 13, 9, 30).getTime()
  fail = true
  await refresh(store)

  const v2 = panelData(store.state, full, { rows: false }).cards[0]
  assert.equal(v2.balance, '¥123.45')
  assert.equal(v2.status, '刷新失败 · 09:30 · 上次成功 11-12 09:12')
  assert.notEqual(v2.error, '')
  const warnings = nodes(store.panelView(full), (item) => item.type === 'callout' && item.tone === 'bad')
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].text.$, 'data.cards[0].error')

  const row = panelData(store.state, old, { rows: true }).rows[0]
  assert.equal(row.trailing, '¥123.45')
  assert.equal(row.tone, 'bad')
  assert.match(row.subtitle, /^刷新失败 · 09:30 · 上次成功 11-12 09:12/)
  assert.ok(row.subtitle.includes(v2.error))
  assert.ok(nodes(store.panelView(old), (item) => item.type === 'list' && item.items?.$ === 'data.rows').length > 0)

  const en = panelData(store.state, { ...full, locale: 'en-US' }, { rows: true })
  assert.match(en.cards[0].status, /^Refresh failed · 09:30 · Last success 11-12 09:12/)
  assert.equal(en.rows[0].tone, 'bad')
  assert.notEqual(en.cards[0].error, '')

  const restored = apply(host(), { home, now: () => now, fetchImpl: async () => response(0) })
  t.after(() => restored.dispose())
  await restored.ensureReady()
  assert.equal(panelData(restored.state, full).cards[0].status, v2.status)
  assert.equal(panelData(restored.state, full).cards[0].balance, v2.balance)

  fail = false
  balance = 99
  now = new Date(2026, 10, 13, 9, 40).getTime()
  await refresh(store)
  const recovered = panelData(store.state, full).cards[0]
  assert.equal(recovered.balance, '¥99.00')
  assert.equal(recovered.status, '成功 · 09:40')
  assert.equal(recovered.error, '')
  assert.equal(nodes(store.panelView(full), (item) => item.type === 'callout' && item.tone === 'bad').length, 0)
})

test('a successful usage-only result remains visible after a failed refresh', async (t) => {
  let fail = false
  const { store } = await setup(t, { fetchImpl: async () => { if (fail) throw new Error('network down'); return response(123) } })
  await refresh(store)
  const previous = store.state.results.p_abc12345
  previous.balance = null
  previous.usage = [{ label: '请求', value: 42 }]
  fail = true
  await refresh(store)
  const card = panelData(store.state, full).cards[0]
  assert.equal(card.balance, '—')
  assert.deepEqual(card.usage0, { label: '请求', value: '42' })
  assert.match(card.status, /^刷新失败/)
  assert.notEqual(card.error, '')
})
