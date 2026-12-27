// 原生面板端到端检查。在官方 kit 的本地测试宿主里操作插件，全程只用临时目录与模拟响应。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { PRESET_IDS } from '../lib/constants.js'
import { getByPath } from '../lib/extract.js'
import { createStore } from '../lib/index.js'
import { presetDraft } from '../lib/presets.js'
import { createState, panelData, panelView, providerForm, servicePages } from '../lib/view.js'
import { discoverMetrics } from '../lib/discovery.js'
import { createRunner } from '../lib/query.js'

const kit = path.resolve(process.argv[2] || process.env.DSH_GO_PLUGIN_KIT ||
  path.join(homedir(), '.dsh', 'skills', 'dsh-go-plugin', 'kit'))
const load = (file) => import(pathToFileURL(path.join(kit, 'lib', file)).href)
const { checkView } = await load('view-check.js')
const { createTestHost, defaultCaps } = await load('testing.js')
const dir = path.resolve(import.meta.dirname, '..')
const stats = { panels: 0, invocations: 0, maxView: 0, maxData: 0, maxNodes: 0, maxPatch: 0 }
const bytes = (data) => Buffer.byteLength(JSON.stringify(data))
const now = Date.parse('2026-11-06T01:10:00Z')
const probeId = 'p_abc12345'
const languages = ['zh-CN', 'en-US']

function walk (root, test) {
  if (!root || typeof root !== 'object') return
  test(root)
  for (const child of Object.values(root)) walk(child, test)
}

function verify (view, data, context) {
  const report = checkView(view, { data, budget: 'panel', lang: 'en' })
  const attention = report.issues.filter((issue) => issue.kind !== 'note' || !/contrast|adjusted/i.test(issue.message))
  assert.deepEqual(attention, [], context)
  assert.ok(report.ok && !report.fatal && !report.placeholders && !report.truncated, context)
  assert.ok(bytes(view) <= 32768 && bytes(data) <= 32768 && report.components <= 120, context)
  walk(view, (node) => {
    const binding = node.bind || node.$
    if (typeof binding === 'string') assert.notEqual(getByPath({ data }, binding), undefined, context + ' ' + binding)
    if (view.v !== 2) return
    // App 的 list 三列与 progress 标签都限制为一行。动态内容必须有完整换行空间。
    assert.notEqual(node.type, 'list', context)
    if (node.type === 'collapsible') {
      assert.ok(node.label && node.children.length, context)
      assert.ok(node.expanded === true || node.expanded === undefined, context)
    }
    if (node.type === 'progress') {
      assert.match(node.caption, /^[<>]?\d{1,3}(?:\.\d+)?%$/, context)
      assert.ok(node.caption.length <= (node.label ? 4 : 7), context)
      if (node.label) assert.match(node.label, /^(剩余|已用|Left|Used)$/i, context)
    }
    if (node.type === 'text' || node.type === 'metric') assert.equal(node.style?.maxLines, undefined, context)
  })
  stats.panels++
  stats.maxView = Math.max(stats.maxView, report.bytes)
  stats.maxData = Math.max(stats.maxData, bytes(data))
  stats.maxNodes = Math.max(stats.maxNodes, report.components)
}

function stressPages (caps) {
  const state = createState({ now, displaySettings: true })
  for (let i = 0; i < 24; i++) {
    const id = 'p_' + String(i).padStart(8, '0')
    state.config.providers.push({ ...presetDraft('acedata'), id, name: '测试🔬'.repeat(7) + i })
    state.results[id] = {
      ok: true, fetchedAt: now, lastError: '模拟错误'.repeat(30),
      applications: Array.from({ length: 24 }, (_, j) => ({ unit: 'points', remaining: 72 + j, used: 0.1234 + j })),
      usage: [{ label: '近7天调用', kind: 'count', value: 289000 }],
      details: Array.from({ length: 6 }, (_, j) => ({ label: '明细 ' + j, kind: 'text', value: '模拟'.repeat(40) })),
    }
  }
  for (let i = 0; i < 24; i++) {
    state.menuId = state.config.providers[i].id
    const pages = servicePages(state, caps.locale)
    state.page = pages.findIndex(page => page.some(item => item.index === i))
    const view = panelView(state, caps)
    verify(view, panelData(state, caps), '24 服务的全部菜单 ' + i)
    const actions = []
    walk(view, (node) => {
      if (['card-refresh', 'card-menu'].includes(node.action?.id)) actions.push(node.action.args.id)
    })
    assert.deepEqual(actions, pages[state.page].map(item => item.provider.id))
    for (const card of view.children.slice(0, actions.length)) {
      const [header, body] = card.children
      assert.doesNotMatch(JSON.stringify(header), /289,000|23\.1234|应用 24|App 24/)
      assert.match(JSON.stringify(body), caps.locale.startsWith('en') ? /App 24 used/ : /应用 24 已用/)
      assert.match(JSON.stringify(body), /23\.1234/)
    }
  }
}

async function adaptivePages (caps) {
  const state = createState({ now })
  const fixtures = [
    ['/api/usage/token', { data: { object: 'token_usage', total_available: 300000, total_used: 0, user_quota: { total_available: 450000 } } }],
    ['/v1/usage', { mode: 'unrestricted', remaining: -1, subscription: { daily_usage_usd: 0, weekly_usage_usd: 1.1 } }],
    ['/summary', { balance_usd_micros: 321987654, total_tokens: 20042, request_count: 141 }],
    ['/plans', { plan_type: 'plus', rate_limit: { secondary_window: { limit_window_seconds: 604800, used_percent: 80.58 } },
      additional_rate_limits: Array.from({ length: 24 }, (_, i) => ({ limit_name: 'private-fixture',
        rate_limit: { primary_window: { used_percent: i, limit_window_seconds: 18000, reset_after_seconds: 500 } } })) }],
    ['/api/monitor/usage/quota/limit', { data: { limits: [
      { type: 'TOKENS_LIMIT', number: 5, unit: 3, percentage: 0 },
      { type: 'TIME_LIMIT', number: 1, unit: 5, percentage: 75 },
    ] } }],
    ['/v1/organizations/cost_report', { data: [{ results: [{ amount: '0.001', currency: 'USD' }] }] }],
    ['/wallets', { wallets: Array.from({ length: 24 }, (_, i) => ({
      currency: i % 2 ? 'BHD' : 'JPY', balance: 9007199254740000 + i, email: 'private-fixture',
    })) }],
    ['/key', { credits: { monthlyCredits: 93, monthlyCreditsGranted: 100,
      windowLimits: { fiveHour: { cap: 12, used: 2, resetAt: now + 3600000 }, weekly: { cap: 100, used: 7 } } } }],
  ]
  for (let i = 0; i < 24; i++) {
    const id = 'p_' + String(i).padStart(8, '0')
    const [route, payload] = fixtures[i % fixtures.length]
    const name = '自适应🔬'.repeat(4) + i
    const provider = { ...presetDraft('auto'), id, name, url: 'https://test.invalid' + route, secret: 'private-fixture' }
    state.config.providers.push(provider)
    const runner = createRunner({ now: () => now, fetchImpl: async (url) => {
      if (url.endsWith('/api/status')) return Response.json({ quota_per_unit: 100000, quota_display_type: 'USD' })
      assert.equal(url, provider.url)
      return Response.json(payload, { headers: {
        'x-ratelimit-remaining-tokens': '14333', 'x-ratelimit-reset-tokens': '6m0s', 'set-cookie': 'private-fixture',
      } })
    } })
    const result = await runner.queryProvider(provider)
    assert.equal(result.ok, true, route + ' ' + result.error)
    if (i % fixtures.length === 3) assert.equal(result.windows.length, 24)
    state.results[id] = result
  }
  const legacy = { components: ['list', 'stack', 'actions'], locale: caps.locale }
  const simple = { ...caps, components: caps.components.filter(name => name !== 'progress' && name !== 'metric') }
  for (const [i, provider] of state.config.providers.entries()) {
    for (const profile of [caps, simple, legacy, { ...legacy, components: [...legacy.components, 'text'] }]) {
      for (const mode of [{}, { privateMode: true }, { compact: true }, { plainCards: true }]) {
        const current = { ...state, ...mode, menuId: provider.id }
        current.page = servicePages(current, profile.locale).findIndex(page => page.some(item => item.index === i))
        assert.ok(current.page >= 0)
        const view = panelView(current, profile)
        const data = panelData(current, profile, { rows: true })
        verify(view, data, '自动识别分组、菜单与隐私 ' + i)
        const wire = JSON.stringify({ view, data })
        assert.doesNotMatch(wire, /private-fixture/)
        if (mode.privateMode) assert.doesNotMatch(wire, /321\.987654|14,333|19\.42%|9,007,199/)
      }
    }
  }
}

function templates (caps) {
  for (const preset of PRESET_IDS) {
    const provider = { ...presetDraft(preset, { base: 'https://fake.example.test' }), id: probeId, name: preset }
    const result = {
      ok: true, balance: 38.1, currency: 'USD', fetchedAt: now, error: '',
      details: provider.detailPaths.map((item) => ({ label: item.label, kind: item.kind, value: item.kind === 'datetime' ? 1771000000 : 37 })),
      usage: provider.usageFields.map((item) => ({ label: item.label, kind: item.kind, value: 27 })),
    }
    if (preset === 'auto') {
      result.balance = null
      result.metrics = discoverMetrics({
        is_available: true, currency: 'CNY', balance: 128.6, granted_balance: 28.6, topped_up_balance: 100,
        daily_cost: 0.001, request_count: 0, weekly: { remaining_percent: 0, reset_after_seconds: 7200 },
      })
    }
    const state = createState({ now, config: { providers: [provider] }, results: { [probeId]: result } })
    for (const mode of [{}, { menuId: probeId }, { privateMode: true, menuId: probeId }, { compact: true },
      { plainCards: true }, { confirmDelete: { id: probeId } }, { displaySettings: true },
      { formOpen: true, editingId: probeId, form: providerForm(provider) }]) {
      const current = { ...state, ...mode }
      verify(panelView(current, caps), panelData(current, caps), preset + ' ' + Object.keys(mode))
    }
    const legacy = { components: ['list', 'stack', 'actions'], locale: caps.locale }
    verify(panelView(state, legacy), panelData(state, legacy), 'v1 ' + preset)
    const wrapping = { ...legacy, components: [...legacy.components, 'text'] }
    verify(panelView(state, wrapping), panelData(state, wrapping), 'v1 text ' + preset)
  }
}

async function exerciseHost (locale) {
  const home = await mkdtemp(path.join(tmpdir(), 'dsh-balance-ui-'))
  const host = createTestHost({ dir, caps: { app: '2.3.0', locale } })
  let requests = 0
  const store = createStore({ home, now: () => now, fetchImpl: async (url, init) => {
    requests++
    assert.equal(url, 'https://ledger.example.test/balance')
    assert.equal(init.method, 'GET')
    return Response.json({ currency: 'USD', balance: 18.56, requests: 0, email: 'do-not-emit' })
  } })
  const scope = { sessionId: 'mobile' }
  try {
    store.attach(host.dshGo)
    await store.ensureReady()
    await host.view('balance', scope)
    const feed = host.subscribe('balance', scope)
    await feed.settled
    async function inspect () {
      const { view } = await host.view('balance', scope)
      assert.deepEqual(feed.errors, [])
      verify(view, feed.data, 'host ' + locale)
      assert.doesNotMatch(JSON.stringify([feed.data, view]), /do-not-emit|test-secret/)
      return view
    }
    async function invoke (action, value = {}) {
      const response = await host.invoke('balance', { scope, action, value, locale, surface: 'panel' })
      stats.invocations++
      assert.deepEqual(response.issues || [], [], action)
      const result = response.settled ? await response.settled : response
      assert.deepEqual(result.issues || [], [], action)
      assert.doesNotMatch(JSON.stringify(result), /test-secret|do-not-emit/)
      for (const effect of result.effects) {
        if (effect.type !== 'patch') continue
        assert.ok(bytes(effect.data) <= 16384)
        stats.maxPatch = Math.max(stats.maxPatch, bytes(effect.data))
      }
      return inspect()
    }
    await inspect()
    await invoke('add')
    await invoke('other-templates')
    const quick = await invoke('quick-start')
    const values = {}
    const input = { url: 'https://ledger.example.test/balance', name: '', secret: 'test-secret' }
    walk(quick, (node) => {
      if (node.bind) values[node.bind] = input[node.bind.split('.').at(-1)]
    })
    assert.equal(Object.keys(values).length, 3)
    await invoke('save', { values })
    for (let i = 0; i < 100 && !feed.data.cards?.[0]?.balance?.includes('18.56'); i++) await delay(10)
    assert.equal(feed.data.cards[0]?.balance, '$18.56')
    const id = store.state.config.providers[0].id
    await invoke('display-settings')
    await invoke('toggle-compact')
    await invoke('toggle-privacy')
    assert.doesNotMatch(JSON.stringify(feed.data), /18\.56/)
    await invoke('toggle-privacy')
    await invoke('toggle-tint')
    await invoke('card-menu', { id })
    await invoke('card-edit', { id })
    await invoke('form-cancel')
    await invoke('card-menu', { id })
    await invoke('card-refresh', { id })
    assert.equal(requests, 2)
    await invoke('card-delete', { id })
    await invoke('card-delete-cancel', { id })
    assert.equal(store.state.config.providers.length, 1)
    assert.deepEqual(host.violations, [])
    feed.stop()
  } finally {
    store.dispose()
    host.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

for (const locale of languages) {
  const caps = defaultCaps({ app: '2.3.0', locale })
  templates(caps)
  stressPages(caps)
  await adaptivePages(caps)
  await exerciseHost(locale)
}
console.log('DSH Go panel checks OK', JSON.stringify(stats))
