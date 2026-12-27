import assert from 'node:assert/strict'
import { calendarAt } from './local-time.js'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { autoDraft } from '../lib/actions.js'
import { configPath, loadConfig, resultsPath, validateProvider } from '../lib/config.js'
import { PRESET_IDS } from '../lib/constants.js'
import { discoverMetrics } from '../lib/discovery.js'
import { financialSummary } from '../lib/summary.js'
import { getByPath } from '../lib/extract.js'
import { createStore } from '../lib/index.js'
import { presetDraft } from '../lib/presets.js'
import { createState, panelData, panelView, sessionOf } from '../lib/view.js'

const caps = { locale: 'zh-CN', components: ['form', 'tabs', 'textField', 'metric', 'progress', 'list', 'emptyState'] }
const foldCaps = { ...caps, components: [...caps.components, 'collapsible', 'actions', 'stack', 'text'] }
const now = Date.parse('2026-12-26T10:30:00+08:00')
const phone = { sessionId: 'phone' }
const tablet = { sessionId: 'tablet' }
const endpoint = 'https://ledger.example.test/billing'
const id = 'p_12345678'

function nodes (view, type) {
  const out = []
  function visit (object) {
    if (!object || typeof object !== 'object') return
    if (type ? object.type === type : object.type) out.push(object)
    for (const item of Object.values(object)) visit(item)
  }
  visit(view)
  return out
}

function fixture (preset, raw, changes = {}) {
  const provider = { ...presetDraft(preset, { base: 'https://relay.example.test' }), id, name: 'Demo', ...changes }
  const result = { ok: true, fetchedAt: now, balance: null, ...raw }
  return createState({ now, config: { providers: [provider] }, results: { [id]: result } })
}

function automatic (json) {
  return fixture('auto', { metrics: discoverMetrics(json) })
}

function checkBindingsAndSize (state, options = caps, scope = undefined) {
  const view = panelView(state, options, scope)
  const data = panelData(state, options, { scope, rows: true })
  const json = JSON.stringify(view)
  assert.ok(Buffer.byteLength(json) <= 32768)
  assert.ok(Buffer.byteLength(JSON.stringify(data)) <= 32768)
  assert.ok(nodes(view).length <= 120)
  const resolved = JSON.parse(json, (key, item) => {
    if (item && typeof item.$ === 'string') {
      const value = getByPath({ data }, item.$)
      assert.notEqual(value, undefined, item.$)
      return value
    }
    return item
  })
  return { view, data, resolved, visible: JSON.stringify(resolved) }
}

const submit = (values) => ({ value: { values: Object.fromEntries(Object.entries(values).map(([k, v]) => ['data.form.' + k, v])) } })
async function running (t, fetchImpl) {
  const home = await mkdtemp(path.join(tmpdir(), 'balance-panel-'))
  const store = createStore({ home, now: () => now, fetchImpl })
  await store.ensureReady()
  t.after(async () => {
    store.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 })
  })
  return { home, store }
}

async function waitResult (home, id) {
  for (let tick = 0; tick < 150; tick++) {
    const json = await readFile(resultsPath(home), 'utf8').catch(() => '{}')
    if (JSON.parse(json).results?.[id]) return json
    await delay(10)
  }
  assert.fail('没有收到落盘结果')
}

test('自动添加只收地址、密钥和可选名称，提交不会探测其他地址或继承隐藏字段', async (t) => {
  const sent = []
  const { store, home } = await running(t, async (url, init) => {
    sent.push({ url, init })
    return Response.json({ data: { balance: 0, currency: 'EUR', auth: 'do-not-store', raw: 'private' } })
  })
  await store.actions.add(phone, {})
  const initial = store.panelView(caps, phone)
  assert.equal(nodes(initial, 'list').length, 0)
  assert.deepEqual(nodes(initial, 'textField').map(({ bind, required }) => [bind, Boolean(required)]), [
    ['data.form.url', true], ['data.form.secret', true], ['data.form.name', false],
  ])
  const effects = await store.actions.save(phone, submit({
    url: endpoint, secret: 'only-this-key', preset: 'custom', method: 'POST', authType: 'header',
    usageUrl: 'https://second.example.test/', headersText: '{"secret":"forged"}',
    balancePath: 'raw', detailText: 'raw=raw', enabled: false,
  }))
  assert.equal(effects.at(-1).text, '已保存')
  const { providers: [saved] } = await loadConfig(configPath(home))
  assert.equal(saved.name, 'ledger.example.test')
  assert.equal(saved.preset, 'auto')
  assert.equal(saved.symbol, '')
  assert.equal(saved.method, 'GET')
  assert.equal(saved.authType, 'bearer')
  assert.equal(saved.usageUrl + saved.headersText + saved.balancePath, '')
  assert.deepEqual(saved.detailPaths, [])
  const cache = await waitResult(home, saved.id)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, endpoint)
  assert.equal(sent[0].init.method, 'GET')
  assert.equal(sent[0].init.headers.Authorization, 'Bearer only-this-key')
  assert.doesNotMatch(cache, /only-this-key|do-not-store|private|forged/)
  assert.doesNotMatch(JSON.stringify(effects), /only-this-key|forged/)
  assert.equal((await stat(configPath(home))).mode & 0o777, 0o600)
  assert.equal((await stat(resultsPath(home))).mode & 0o777, 0o600)
  const reopened = createStore({ home, fetchImpl: async () => assert.fail('读缓存不能联网') })
  t.after(() => reopened.dispose())
  await reopened.ensureReady()
  assert.match(checkBindingsAndSize(reopened.state).visible, /€0\.00/)
})

test('其他登录方式、返回自动入口、取消操作均仅作用于当前面板', async (t) => {
  const { store } = await running(t, async () => assert.fail('打开表单不应发请求'))
  await store.actions.add(phone, {})
  await store.actions['other-templates'](phone, {})
  assert.ok(nodes(store.panelView(caps, phone), 'actions').flatMap((node) => node.items)
    .some((i) => i.action?.args?.preset === 'acedata'))
  assert.equal(nodes(store.panelView(caps, tablet), 'form').length, 0)
  await store.actions['quick-start'](phone, {})
  assert.equal(store.panelData(caps, phone).form.preset, 'auto')
  await store.actions['form-cancel'](phone, {})
  assert.equal(nodes(store.panelView(caps, phone), 'form').length, 0)
  await store.actions['quick-start'](phone, {})
  assert.equal(nodes(store.panelView(caps, phone), 'form').length, 0)
})

test('自动入口校验原始 URL 及凭据，既有自定义服务仍需要路径', () => {
  const form = { url: endpoint, secret: 'token' }
  assert.ok(validateProvider(autoDraft(form)).ok)
  for (const url of ['http://127.0.0.1/demo', 'https://user:pwd@host.test/', 'https://h\nost.test/', 'https://bad host.test/']) {
    assert.equal(validateProvider(autoDraft({ ...form, url })).ok, false, url)
  }
  assert.equal(validateProvider(autoDraft({ url: endpoint })).ok, false)
  assert.equal(validateProvider({ ...autoDraft(form), preset: 'custom' }).ok, false)
  assert.equal(autoDraft({ ...form, url: endpoint + '?key=never-in-title' }).name, 'ledger.example.test')
})

test('自动模式可在高级页补字段，换域名不能复用旧密钥，改名不改取数设置', async (t) => {
  const { store, home } = await running(t, async () => Response.json({ envelope: { cents: 4321 } }))
  await store.actions.add(phone, {})
  await store.actions.save(phone, submit({ secret: 'initial', url: endpoint }))
  const provider = store.state.config.providers[0]
  const cache = await waitResult(home, provider.id)
  assert.equal(JSON.parse(cache).results[provider.id].ok, false)
  await store.actions['card-edit'](phone, { value: { id: provider.id } })
  assert.ok(nodes(store.panelView(caps, phone), 'tabs').length)
  const invalid = await store.actions.save(phone, submit({ url: 'https://other.example.test/billing', secret: '' }))
  assert.match(Array.isArray(invalid) ? invalid.at(-1).text : invalid.text, /密钥/)
  assert.equal((await loadConfig(configPath(home))).providers[0].url, endpoint)
  await store.actions['card-edit'](phone, { value: { id: provider.id } })
  await store.actions.save(phone, submit({ balancePath: 'envelope.cents', divisor: 100, symbol: '$', secret: '' }))
  const persisted = await waitResult(home, provider.id)
  assert.equal(JSON.parse(persisted).results[provider.id].balance, 4321)
  assert.match(checkBindingsAndSize(store.state, caps, phone).visible, /\$43\.21/)
  await store.actions['card-edit'](phone, { value: { id: provider.id } })
  await store.actions.save(phone, submit({ name: 'Renamed', secret: '' }))
  const [updated] = (await loadConfig(configPath(home))).providers
  assert.equal(updated.name, 'Renamed')
  assert.equal(updated.divisor, 100)
  assert.equal(updated.balancePath, 'envelope.cents')
  assert.equal(updated.secret, 'initial')
  await waitResult(home, provider.id)
})

test('空值不占位置。0、不可用、极小额欠款分别保留，旧版摘要也一致', () => {
  const state = automatic({ is_available: false, balance: '0', currency: 'CNY', gifted: null, total_tokens: 0, requests: 0 })
  const { visible, data } = checkBindingsAndSize(state)
  assert.match(visible, /不可用/)
  assert.match(visible, /¥0\.00/)
  assert.match(visible, /0 Token/)
  assert.match(visible, /0 次/)
  const detail = checkBindingsAndSize({ ...state, menuId: id }).visible
  assert.match(detail, /0 Token/)
  assert.match(detail, /0 次/)
  assert.doesNotMatch(visible, /赠送|—|null/)
  assert.equal(data.rows[0].tone, 'bad')
  assert.equal(data.rows[0].trailing, '¥0.00')
  const debt = automatic({ balance: -0.000015, currency: 'USD' })
  assert.match(checkBindingsAndSize(debt).visible, /-\$0\.000015/)
  const unavailable = fixture('deepseek', { availableFlag: false })
  const noFunds = checkBindingsAndSize(unavailable)
  assert.match(noFunds.visible, /不可用/)
  assert.equal(nodes(noFunds.view, 'metric').length, 0)
  assert.equal(Object.hasOwn(noFunds.data.rows[0], 'trailing'), false)
})

test('只有同账本且对账一致的分项才配对，金额用独立指标完整展示', () => {
  const base = { balance: 128.6, currency: 'CNY', topped_up_balance: 100, granted_balance: 28.6 }
  const state = automatic(base)
  const { resolved } = checkBindingsAndSize(state)
  const split = (sample) => financialSummary(sample.config.providers[0], sample.results[id], {}, 'zh').funding
  assert.ok(Math.abs(split(state).percentage - 100 / 128.6 * 100) < 1e-8)
  assert.deepEqual(nodes(resolved, 'metric').map((item) => item.value), ['¥128.60', '¥100.00', '¥28.60'])
  assert.equal(nodes(resolved, 'progress').length, 0)
  for (const patch of [{ balance: 200 }, { granted_balance: null }, { currency: undefined },
    { balance: 0, topped_up_balance: 0, granted_balance: 0 },
    { balance: 100, topped_up_balance: 110, granted_balance: -10 }]) {
    const next = automatic({ ...base, ...patch })
    assert.equal(split(next), null)
    assert.equal(nodes(panelView(next, caps), 'progress').length, 0)
  }
  const separate = automatic({ balances: [
    { currency: 'CNY', balance: 128.6, topped_up_balance: 100 },
    { currency: 'USD', granted_balance: 28.6 },
  ] })
  assert.equal(split(separate), null)
  assert.equal(nodes(panelView(separate, caps), 'progress').length, 0)
  const missingProgress = checkBindingsAndSize(state, { ...caps, components: ['form', 'textField', 'tabs'] })
  assert.equal(nodes(missingProgress.view, 'progress').length, 0)
  assert.equal(nodes(missingProgress.view, 'metric').length, 0)
  assert.match(missingProgress.visible, /¥28\.60/)
})

test('人民币、日元、美元独立展示，两个相同币种的钱包也不会合并', () => {
  const auto = automatic({ balances: { CNY: 7, USD: 3, JPY: 4 } })
  const display = checkBindingsAndSize(auto).visible
  assert.match(display, /CNY/)
  assert.match(display, /JPY/)
  assert.match(display, /\$3\.00/)
  const state = fixture('deepseek', {
    balance: 72, currency: 'CNY',
    wallets: [
      { balance: 72, currency: 'CNY', gift: 5 }, { balance: 18, currency: 'USD' },
      { balance: 11, currency: 'CNY' },
    ],
  })
  state.menuId = id
  const { visible } = checkBindingsAndSize(state)
  assert.match(visible, /#1 · CNY/)
  assert.match(visible, /#2 · USD/)
  assert.match(visible, /#3 · CNY/)
  assert.match(visible, /¥72\.00/)
  assert.match(visible, /\$18\.00/)
  assert.match(visible, /¥11\.00/)
  assert.doesNotMatch(visible, /¥83\.00|101\.00/)
})

test('Ace 旧版显示名去除固定单位，混合应用按单位独立标注', () => {
  const state = fixture('acedata', {
    applications: [{ unit: 'calls', remaining: 0, used: 6 }, { unit: 'points', remaining: 0.1234, used: 0.3 }],
    usage: [{ label: '近7天调用', kind: 'count', value: 48 }],
  }, { name: 'Ace Data Cloud（积分）' })
  state.menuId = id
  const { visible } = checkBindingsAndSize(state)
  assert.doesNotMatch(visible, /（积分）|0\.4234|¥|\$|剩余积分/)
  assert.match(visible, /0 次/)
  assert.match(visible, /0\.1234 积分/)
  assert.match(visible, /6 次/)
  assert.match(visible, /0\.3 积分/)
  assert.match(visible, /48/)
})

test('Ace 通用余额、零消耗、零调用保留真实含义，不给通用或旧缓存加积分后缀', () => {
  const state = fixture('acedata', {
    balance: 15.1534, applications: [{ unit: '', global: true, remaining: 15.1534 }],
    usage: [{ kind: 'amount', label: '近7天消耗', value: 0 }, { kind: 'count', label: '近7天调用', value: 0 }],
  }, { name: 'Ace Data Cloud（积分）' })
  const { visible, resolved } = checkBindingsAndSize(state)
  assert.match(visible, /通用余额/)
  assert.deepEqual(nodes(resolved, 'metric').map(item => item.value), ['15.1534', '0 次', '0'])
  assert.match(visible, /近7天调用/)
  assert.doesNotMatch(visible, /点标题/)
  const detail = checkBindingsAndSize({ ...state, menuId: id }).visible
  assert.match(detail, /近7天消耗.*?"0"/)
  assert.match(detail, /近7天调用.*?0 次/)
  assert.doesNotMatch(visible, /积分|¥|\$|部分数据|trend/)
  assert.match(checkBindingsAndSize(state, { ...caps, locale: 'en-US' }).visible, /Global balance/)
  state.results[id].usage[0].value = null
  const missing = checkBindingsAndSize(state)
  assert.doesNotMatch(missing.visible, /近7天消耗|—/)
  const oneDetail = checkBindingsAndSize({ ...state, menuId: id }).visible
  assert.doesNotMatch(oneDetail, /近7天消耗/)
  assert.match(oneDetail, /近7天调用.*?0 次/)
  delete state.results[id].applications
  assert.doesNotMatch(checkBindingsAndSize(state).visible, /积分|通用余额/)
})

test('Ace 只在消耗项上绘制可核对的真实七日趋势，不将日期缺口视作零', () => {
  const dailySpend = [0.5, 1, 0, 1, 1, 0, 2.1]
  const state = fixture('acedata', {
    balance: 65.3783,
    applications: [{ unit: 'points', remaining: 65.3783 }], dailySpend,
    usage: [{ kind: 'count', label: '近7天调用', value: 28 }, { kind: 'amount', label: '近7天消耗', value: 5.6 }],
  })
  const { resolved } = checkBindingsAndSize(state)
  const [main, requests, spent] = nodes(resolved, 'metric')
  assert.equal(main.value, '65.3783')
  assert.equal(main.label, '剩余积分')
  assert.deepEqual(spent.trend, dailySpend)
  assert.match(spent.value, /5\.6 积分/)
  assert.equal(requests.value, '28 次')
  for (const bad of [[], [1], dailySpend.slice(1), dailySpend.map((v, i) => i === 2 ? null : v),
    dailySpend.map((v) => v + 1), [1, 1, 1, 1, 1, 1, -0.4]]) {
    state.results[id].dailySpend = bad
    assert.doesNotMatch(checkBindingsAndSize(state).visible, /trend/)
  }
})

test('订阅百分比区分已用与剩余，缺失的窗口、时间戳、金额均不占位', () => {
  const state = automatic({ rate_limit: {
    primary_window: null,
    secondary_window: { limit_window_seconds: 604800, used_percent: 100, reset_after_seconds: 120 },
  } })
  const { resolved, visible } = checkBindingsAndSize(state)
  const [bar] = nodes(resolved, 'progress')
  assert.equal(bar.value, 100)
  assert.match(visible, /7 天/)
  assert.equal(bar.label, '已用')
  assert.equal(bar.tone, 'bad')
  assert.equal(bar.caption, '100%')
  assert.ok(visible.includes('重置 ' + calendarAt(now + 120000, true)))
  assert.doesNotMatch(visible, /5 小时|账户余额|可用余额|—/)
  const validZero = checkBindingsAndSize(automatic({ weekly: { remaining_percent: 0 } }))
  assert.equal(nodes(validZero.view, 'progress')[0].value, 0)
  const secondary = fixture('openai-codex', {
    usage: [{ label: '5小时剩余%', value: null }, { label: '本周剩余%', value: 28 }],
    details: [{ kind: 'datetime', label: '5小时重置', value: 1798623100 }, { kind: 'datetime', label: '周重置', value: 1798823100 }],
  })
  const only = nodes(checkBindingsAndSize(secondary).resolved, 'progress')
  assert.equal(only.length, 1)
  assert.equal(only[0].value, 28)
  assert.equal(only[0].caption, '28%')
  assert.ok(checkBindingsAndSize(secondary).visible.includes('重置 ' + calendarAt(1798823100000, true)))
})

test('OpenRouter 区分密钥限额与花费，OpenKodo 无时间窗时不造窗口', () => {
  let state = fixture('openrouter', { balance: 0, usage: [{ label: '今日花费', value: 0.011 }] })
  let check = checkBindingsAndSize(state)
  assert.match(check.visible, /密钥剩余限额/)
  assert.doesNotMatch(check.visible, /账户余额|可用余额/)
  state = fixture('openrouter', { balance: null, usage: [{ label: '今日花费', value: 0 }] })
  check = checkBindingsAndSize(state)
  assert.doesNotMatch(check.visible, /密钥剩余限额|余额|—/)
  assert.match(check.visible, /今日花费/)
  state = fixture('custom', { balance: 86420000 }, {
    method: 'POST', url: 'https://api.openkodo.dev/v1/chat/completions',
    balancePath: '@header:x-openkodo-credits-remaining-micros', symbol: '$', divisor: 1e6,
  })
  check = checkBindingsAndSize(state)
  assert.match(check.visible, /本月剩余额度/)
  assert.match(check.visible, /\$86\.42/)
  assert.doesNotMatch(check.visible, /5小时|本周|重置|progress|trend/)
})

test('站点货币无法确认时，显示原始配额，不沿用模板的换算比例或货币符号', () => {
  const state = fixture('newapi', { balance: 999999, unit: null, partial: ['unit'] })
  const { visible } = checkBindingsAndSize(state)
  assert.match(visible, /原始配额/)
  assert.match(visible, /999,999/)
  assert.match(visible, /部分数据/)
  assert.doesNotMatch(visible, /¥|\$/)
  state.menuId = id
  state.results[id].partial.push('arbitrary-server-message')
  const expanded = checkBindingsAndSize(state).visible
  assert.match(expanded, /计量单位/)
  assert.doesNotMatch(expanded, /arbitrary-server-message/)
})

test('紧凑卡在余额失败时把成功的用量和标签放在一起，金额位置留空', () => {
  const state = fixture('custom', { ok: false, error: '失败', usage: [{ label: '独立请求数', value: 35, kind: 'count' }] })
  state.compact = true
  const { view, data, visible } = checkBindingsAndSize(state)
  assert.equal(data.rows[0].trailing, undefined)
  assert.match(data.rows[0].subtitle, /独立请求数 35/)
  assert.match(visible, /独立请求数 +35/)
  assert.match(visible, /失败/)
  assert.doesNotMatch(visible, /可用余额/)
  assert.equal(nodes(view, 'metric').length, 0)
})

test('损坏的时间和单位只影响对应字段，无法核实的站点换算直接展示原始配额', () => {
  const malformed = { toString: null }
  for (const key of ['divisor', 'multiplier', 'decimals', 'symbol']) {
    const state = fixture('newapi', {
      balance: 54321, fetchedAt: malformed, lastError: '失败', lastErrorAt: [malformed],
      unit: { divisor: 500000, multiplier: 1, decimals: 2, symbol: '$', [key]: malformed },
    })
    state.menuId = id
    const { visible } = checkBindingsAndSize(state)
    assert.match(visible, /原始配额/)
    assert.match(visible, /54,321/)
    assert.doesNotMatch(visible, /\$|¥|1970|object Object/)
  }
})

test('隐藏时不向 v1 行、v2 卡、菜单、错误、进度条或趋势传递金额和用量', async (t) => {
  const { store } = await running(t, async () => assert.fail('显示切换不能发请求'))
  const original = fixture('openai-codex', {
    balance: 34.52,
    usage: [{ label: '5小时剩余%', value: 34.52 }, { label: '本周剩余%', value: 48.7 }],
    details: [{ label: '套餐', value: 'hidden-plan-998', kind: 'text' }],
    error: 'hidden-error-782',
  })
  const wallet = automatic({ data: { balance: 368.77, currency: 'USD', request_count: 1856, tokens_used: 37357 } })
  original.config.providers.push({ ...wallet.config.providers[0], id: 'p_wallet12' })
  original.results.p_wallet12 = wallet.results[id]
  store.state.config = original.config
  store.state.results = original.results
  const effects = await store.actions['toggle-privacy'](phone, {})
  assert.doesNotMatch(JSON.stringify(effects), /34\.5|48\.7|hidden-|368\.77|1,856|37,357/)
  await store.actions['card-menu'](phone, { value: { id } })
  for (const size of [caps, {}, { ...caps, locale: 'en-US' }]) {
    const view = checkBindingsAndSize(store.state, size, phone)
    assert.doesNotMatch(JSON.stringify(view), /34\.5|48\.7|hidden-|368\.77|1,856|37,357|"progress"|trend/)
    assert.match(view.visible, /••••/)
  }
  await store.actions['toggle-compact'](phone, {})
  assert.doesNotMatch(checkBindingsAndSize(store.state, caps, phone).visible, /34\.5|48\.7|hidden-|368\.77/)
  const other = checkBindingsAndSize(store.state, caps, tablet)
  assert.match(other.visible, /368\.77/)
  assert.match(other.visible, /progress/)
  assert.equal(sessionOf(store.state, tablet).compact, false)
  await store.actions['toggle-privacy'](phone, {})
  assert.match(checkBindingsAndSize(store.state, caps, phone).visible, /368\.77/)
})

test('停用及配置换代后不展示余额、用量、套餐、错误或旧趋势，停用项仍可编辑', () => {
  const state = fixture('openai-codex', {
    generation: 'v1', balance: 72.6, usage: [{ label: '本周剩余%', value: 41.3 }],
    details: [{ label: '套餐', kind: 'text', value: 'internal-plan' }],
    extra: [{ label: '用量', value: 1632 }], error: 'old-error',
  })
  state.menuId = id
  for (const options of [{ enabled: false, generation: 'v1' }, { enabled: true, generation: 'v2' }]) {
    Object.assign(state.config.providers[0], options)
    const { visible, data } = checkBindingsAndSize(state)
    assert.doesNotMatch(visible + JSON.stringify(data), /72\.6|41\.3|old-error|internal-plan|1,632/)
    assert.match(visible, /card-edit/)
    if (!options.enabled) assert.doesNotMatch(visible, /card-refresh/)
  }
})

test('紧凑列表、配色与菜单均可切换，不把用户留在不可编辑的页面', async (t) => {
  const { store } = await running(t, async () => assert.fail('设置不应联网'))
  const state = automatic({ data: { balance: 1.23, currency: 'USD' } })
  Object.assign(store.state, { config: state.config, results: state.results })
  await store.actions['display-settings'](phone, {})
  const settings = store.panelView(caps, phone)
  for (const action of ['toggle-privacy', 'toggle-compact', 'toggle-tint']) assert.match(JSON.stringify(settings), new RegExp(action))
  await store.actions['toggle-tint'](phone, {})
  assert.equal(store.panelView(caps, phone).children[0].style.card, 'surface')
  await store.actions['toggle-compact'](phone, {})
  const compact = store.panelView(caps, phone).children[0]
  assert.equal(compact.type, 'stack')
  assert.equal(compact.style.card, undefined)
  assert.ok(nodes(compact, 'text').some((line) => line.text.includes('$1.23')))
  const toggle = nodes(compact, 'actions')[0].items[0]
  assert.equal(toggle.action.id, 'card-menu')
  assert.ok(toggle.label.endsWith('›'))
  await store.actions['card-menu'](phone, { value: toggle.action.args })
  const full = store.panelView(caps, phone).children[0]
  assert.equal(full.type, 'stack')
  assert.match(JSON.stringify(full), /card-edit/)
  await store.actions['card-menu'](phone, { value: { id } })
  assert.deepEqual(store.panelView(caps, phone).children[0], compact)
})

test('24 家大账本按服务分页，标题合起时每个应用的剩余量与已用量仍在卡面', () => {
  const state = createState({ now, displaySettings: true })
  for (let i = 0; i < 24; i++) {
    const service = 'p_' + String(i).padStart(8, '0')
    state.config.providers.push({ id: service, ...presetDraft('acedata'), name: '喵'.repeat(22) + i })
    state.results[service] = {
      ok: true, fetchedAt: now, error: '旧错误'.repeat(200),
      applications: Array.from({ length: 24 }, (_, j) => ({ unit: j % 2 ? 'tokens' : 'points', remaining: 300 + j, used: 500 + j })),
      usage: Array.from({ length: 2 }, () => ({ label: '很长'.repeat(300), value: 8374832 })),
      details: Array.from({ length: 6 }, () => ({ kind: 'text', label: '明细'.repeat(40), value: '数据'.repeat(100) })),
    }
  }
  for (const size of [caps, { ...caps, locale: 'en-US' }, foldCaps, { ...foldCaps, locale: 'en-US' },
    { ...caps, components: ['form', 'textField', 'tabs', 'list'] }]) {
    const actual = []
    for (let page = 0; page < 24; page++) {
      state.page = page
      const { view, resolved, data } = checkBindingsAndSize(state, size)
      assert.equal(data.cards.length, 24)
      assert.equal(data.rows.length, 24)
      const cards = resolved.children.filter(card => card.type === 'stack')
      assert.ok(cards.length > 0 && cards.length <= 8)
      for (const card of cards) {
        const [header, body] = card.children
        const json = JSON.stringify(body)
        const action = nodes(header, 'actions')[0].items[0].action
        assert.ok(['card-menu', 'card-refresh'].includes(action.id))
        assert.doesNotMatch(JSON.stringify(header), /523|加载完整账目|Load all figures/)
        if (header.type === 'collapsible') {
          assert.equal(header.expanded, undefined)
          assert.deepEqual(nodes(header, 'actions')[0].items.map(i => i.action.id),
            ['card-refresh', 'card-edit', 'card-delete'])
        }
        for (let i = 0; i < 24; i++) {
          const unit = i % 2 ? (size.locale === 'en-US' ? 'tokens' : 'Token') : (size.locale === 'en-US' ? 'pts' : '积分')
          assert.ok(json.includes((300 + i) + ' ' + unit))
          assert.ok(json.includes((500 + i) + ' ' + unit))
        }
        actual.push(action.args.id)
      }
      assert.doesNotMatch(JSON.stringify(view), /chevron_|未显示/)
      if (!JSON.stringify(view).includes('"page-next"')) break
    }
    assert.deepEqual(actual, state.config.providers.map((p) => p.id))
  }
})

test('所有模板中英文、紧凑、隐私、无结果状态使用有效绑定，无空指标和越界节点', () => {
  for (const preset of PRESET_IDS) {
    const state = fixture(preset, {
      usage: [{ label: '缺项', value: null }], extra: [{ label: '缺值', value: '' }], details: [],
    })
    for (const size of [caps, { ...caps, locale: 'en-US' }, {}]) {
      for (const mode of [{ compact: false }, { compact: true }, { compact: false, privateMode: true }]) {
        Object.assign(state, { privateMode: false, ...mode })
        const { visible } = checkBindingsAndSize(state, size)
        assert.doesNotMatch(visible, /缺项|缺值|—|NaN|Infinity|undefined/)
      }
    }
  }
})

function narrowCard (state, options = foldCaps) {
  const { resolved } = checkBindingsAndSize(state, options)
  const [header, ...body] = resolved.children[0].children
  assert.equal(header.type, 'collapsible')
  assert.equal(nodes(resolved, 'list').length, 0)
  assert.doesNotMatch(JSON.stringify(resolved), /点标题|Tap the title|详情|"trailing"|"maxLines"/)
  // v2 显示 spans 时不再绘制作为旧版后备的 text，按屏幕上的实际文字检查。
  const visible = (_, item) => item?.spans
    ? item.spans.map(span => span.text).join('').replace(/[\u00a0\u2002]/g, ' ')
    : item
  return { header, body, face: JSON.stringify(body, visible), inside: JSON.stringify(header.children) }
}

test('单一来源的充值和赠送也直接显示，标题只保留开合箭头、状态与管理操作', () => {
  for (const [paid, gift] of [[123.48, 0], [0, 123.48]]) {
    const state = fixture('deepseek', {
      balance: 123.48, availableFlag: true,
      details: [{ label: '充值余额', value: paid }, { label: '赠送余额', value: gift }],
    }, { name: 'DeepSeek' })
    const { header, face, inside } = narrowCard(state)
    assert.equal(header.label, 'DeepSeek')
    assert.equal(header.expanded, undefined)
    assert.equal(face.match(/¥123\.48/g)?.length, 2)
    assert.match(face, /充值余额/)
    assert.match(face, /赠送余额/)
    assert.match(face, /¥0\.00/)
    assert.doesNotMatch(face, /progress|成功|可用 · /)
    assert.doesNotMatch(inside, /充值余额|赠送余额|¥/)
    assert.match(inside, /可用 · /)
    assert.deepEqual(nodes(header, 'actions')[0].items.map(i => i.action.id), ['card-refresh', 'card-edit', 'card-delete'])
  }
})

test('通用应用的四项明细直接显示，零调用和零消耗保留，单位不明时不猜积分', () => {
  const state = fixture('acedata', {
    balance: 63.4128, applications: [{ global: true, unit: '', remaining: 63.4128 }],
    usage: [{ label: '近7天调用', kind: 'count', value: 0 }, { label: '近7天消耗', kind: 'amount', value: 0 }],
    details: [{ label: '累计消耗', value: 35 }, { label: '应用数', value: 1, kind: 'count' }],
  }, { name: 'Ace Data Cloud（积分）' })
  for (const compact of [false, true]) {
    const { header, face, inside } = narrowCard({ ...state, compact })
    assert.equal(header.label, 'Ace Data Cloud')
    assert.match(face, /通用余额/)
    assert.match(face, /63\.4128/)
    assert.doesNotMatch(face, /积分|¥|\$|成功/)
    assert.match(face, /近7天调用.*?0 次/)
    assert.match(face, /近7天消耗.*?0/)
    assert.match(face, /累计消耗.*?35/)
    assert.match(face, /应用数.*?1/)
    assert.doesNotMatch(inside, /近7天|累计消耗|应用数|63\.4128/)
  }
})

test('零消耗、已耗尽的余额与剩余额度、仅有的用量指标都直接展示', () => {
  const state = fixture('custom', {
    balance: 0, usage: [{ label: '近7天调用', value: 0 }, { label: '剩余请求次数', value: 0 }],
  }, { symbol: '$' })
  const { face, inside } = narrowCard(state)
  assert.match(face, /\$0\.00/)
  assert.match(face, /剩余请求次数/)
  assert.match(face, /近7天调用.*?0/)
  assert.doesNotMatch(inside, /近7天调用|剩余请求次数/)
  const only = fixture('custom', { usage: [{ label: '请求次数', value: 0, kind: 'count' }] })
  assert.match(narrowCard(only).face, /请求次数/)
  assert.match(narrowCard(automatic({ requests: 0 })).face, /0 次/)
  assert.match(narrowCard(automatic({ balance: 0, currency: 'USD', remaining_requests: 0 })).face, /剩余次数/)
})

test('超长名称、单位和精确欠费可折行，精度和符号与 data 一致', () => {
  const name = '中转站-AsiaPacific-12345678'
  const state = automatic({ balance: -0.000015, currency: 'USD' })
  state.config.providers[0].name = name
  for (const options of [foldCaps, { ...foldCaps, locale: 'en-US' },
    { ...foldCaps, components: foldCaps.components.filter(k => k !== 'metric') }]) {
    const { face, header } = narrowCard(state, options)
    assert.equal(header.label, name)
    assert.match(face, /-\$0\.000015/)
    assert.equal(panelData(state, options).cards[0].balance, '-$0.000015')
    assert.doesNotMatch(face, /maxLines|ellipsis/)
  }
})

test('有小数的百分比独占进度条，重置时间和自定义窗口标题不挤占数值', () => {
  const state = fixture('openai-codex', { windows: [
    { scope: 'primary', seconds: 18000, value: 0, reset: 1798823100 },
    { scope: 'secondary', seconds: 604800, value: 99.99, reset: 1798823100 },
    { scope: 'extra', index: 1, seconds: 1800, value: 100, reset: 1798823100 },
  ] })
  for (const locale of ['zh-CN', 'en-US']) {
    const { body, face } = narrowCard(state, { ...foldCaps, locale })
    const bars = nodes(body, 'progress')
    assert.deepEqual(bars.map(row => row.caption), ['0%', '99.99%', '100%'])
    assert.equal(bars[1].label, undefined)
    assert.equal(bars[0].tone, 'bad')
    assert.match(face, locale === 'zh-CN' ? /7 天剩余/ : /7d left/)
    assert.ok(face.includes(calendarAt(1798823100000, true)))
    assert.ok(bars.every(item => !item.caption.includes(' · ')))
  }
})

test('折叠标题不掩盖部分失败、停用、不可用、旧余额和查询风险', () => {
  for (const [patch, expected] of [
    [{ partial: ['usage'] }, /部分数据未更新/],
    [{ availableFlag: false }, /不可用/],
    [{ lastError: '旧余额不可当作最新值', lastErrorAt: now }, /刷新失败.*上次成功/],
    [{ ok: false, error: '服务不可达' }, /服务不可达/],
  ]) {
    const { face } = narrowCard(fixture('deepseek', { balance: 0, ...patch }))
    assert.match(face, expected)
  }
  const paid = fixture('custom', { balance: 1 }, { method: 'POST' })
  assert.match(narrowCard(paid).inside, /可能触发模型调用并扣费/)
  const confirm = checkBindingsAndSize({ ...paid, confirmRefreshId: id }, foldCaps)
  assert.equal(nodes(confirm.view, 'collapsible').length, 0)
  assert.match(confirm.visible, /可能触发模型调用并扣费/)
  assert.match(confirm.visible, /card-refresh-confirm/)
  assert.match(confirm.visible, /card-refresh-cancel/)
  paid.config.providers[0].enabled = false
  assert.match(narrowCard(paid).face, /已停用/)
})

test('隐藏金额也清空折叠内容；旧端只要支持正文就保留可换行的绑定', () => {
  const state = fixture('custom', {
    balance: 431.89, usage: [{ label: '调用量', value: 999 }], details: [{ label: '内部明细', value: 879.12 }],
    lastError: '失败内容 92315',
  }, { symbol: '$' })
  const v1 = { locale: 'zh-CN', components: ['stack', 'list', 'actions', 'text'] }
  const legacy = checkBindingsAndSize(state, v1)
  assert.equal(nodes(legacy.view, 'list').length, 0)
  assert.match(legacy.visible, /\$431\.89/)
  for (const options of [v1, foldCaps]) {
    const hidden = checkBindingsAndSize({ ...state, privateMode: true, menuId: id }, options)
    assert.doesNotMatch(JSON.stringify(hidden), /431\.89|92315|内部明细|879\.12|999/)
    assert.match(hidden.visible, /••••/)
  }
})

test('自动识别的一张卡同时显示余额、两种来源、账单、请求与输入输出 Token', () => {
  const state = automatic({
    balance: 13.75, currency: 'USD', topped_up_balance: 13.75, granted_balance: 0,
    request_count: 10001, total_tokens: 0, input_tokens: 41, output_tokens: 12,
    today_cost: 0, monthly_cost: 2.53, email: 'private@example.invalid',
  })
  const items = [
    ['账户余额', '$13.75'], ['充值余额', '$13.75'], ['赠送余额', '$0.00'],
    ['本月花费', '$2.53'], ['今日花费', '$0.00'], ['请求次数', '10,001 次'],
    ['Token 用量', '0 Token'], ['输入 Token', '41 Token'], ['输出 Token', '12 Token'],
  ]
  for (const mode of [{}, { compact: true }, { plainCards: true }, { menuId: id }]) {
    const { face, inside } = narrowCard({ ...state, ...mode })
    for (const [label, value] of items) {
      assert.ok(face.includes(label) && face.includes(value), label)
      assert.ok(!inside.includes(label) && !inside.includes(value), label)
    }
    assert.doesNotMatch(face + inside, /private@example|邮箱|加载完整账目/)
  }
  const legacy = checkBindingsAndSize(state, { locale: 'zh-CN', components: ['stack', 'text', 'actions', 'list'] })
  for (const [label, value] of items) assert.ok(legacy.visible.includes(label) && legacy.visible.includes(value))
})

test('窗口和普通用量同时返回时，超过三个的窗口及所有分项均可直接阅读', () => {
  const state = fixture('auto', {
    windows: Array.from({ length: 11 }, (_, i) => ({
      scope: 'extra', seconds: 18000, index: i + 1, value: 70 + i, reset: 1798823100 + i * 86400,
    })),
    metrics: discoverMetrics({ balance: 8.43, currency: 'CNY', total_tokens: 4321, request_count: 0 }),
    extra: [{ label: '套餐', kind: 'text', value: 'Team' }],
  })
  for (const compact of [false, true]) {
    const { face, inside } = narrowCard({ ...state, compact })
    for (let i = 0; i < 11; i++) {
      assert.ok(face.includes((70 + i) + '%'))
      assert.ok(face.includes(calendarAt((1798823100 + i * 86400) * 1000, true)))
    }
    for (const token of ['¥8.43', '4,321 Token', '0 次', '套餐', 'Team']) {
      assert.ok(face.includes(token))
      assert.ok(!inside.includes(token))
    }
  }
})

test('只有钱包原始分项的旧结果可补齐零赠送，已配置的别名不重复、不虚构数据', () => {
  const state = fixture('deepseek', {
    balance: 77.15, currency: 'CNY', wallets: [{ currency: 'CNY', balance: 77.15, topped: 77.15, gift: 0 }],
    details: [{ label: '自费本金', value: 77.15 }],
  }, { detailPaths: [{ label: '自费本金', path: 'balance_infos[0].topped_up_balance' }] })
  const { face, inside } = narrowCard(state)
  assert.match(face, /自费本金.*?¥77\.15/)
  assert.match(face, /赠送余额.*?¥0\.00/)
  assert.doesNotMatch(face, /充值余额|现金余额|授信|未知/)
  assert.doesNotMatch(inside, /¥|赠送|本金/)
  delete state.results[id].wallets[0].gift
  assert.doesNotMatch(narrowCard(state).face, /赠送/)
})

test('Ace 单个应用的用量按声明单位展示，应用数与近七天请求不套用积分', () => {
  for (const [unit, suffix] of [['points', ' 积分'], ['tokens', ' Token'], ['calls', ' 次'], ['', '']]) {
    const state = fixture('acedata', {
      balance: 82.5, applications: [{ remaining: 82.5, unit, used: 12.3456, global: !unit }],
      usage: [{ label: '近7天调用', kind: 'count', value: 1234567 }],
      details: [{ label: '应用数', kind: 'count', value: 1 }],
    })
    const { face, inside } = narrowCard(state)
    assert.match(face, /近7天调用 +1,234,567 次/)
    assert.ok(face.includes('12.3456' + suffix))
    assert.match(face, /应用数 +1/)
    assert.doesNotMatch(inside, /累计消耗|近7天调用|应用数/)
    if (!unit) assert.doesNotMatch(face, /积分|¥|\$/)
    const en = narrowCard(state, { ...foldCaps, locale: 'en-US' })
    const calls = nodes(en.body, 'metric').find(row => row.label === 'Calls (7d)')
    assert.equal(calls.value, '1,234,567 calls')
    const enValue = '12.3456' + ({ points: ' pts', calls: ' calls', tokens: ' tokens', '': '' })[unit]
    const spent = nodes(en.body, 'metric').find(row => row.label === 'Total used')
    if (spent) assert.equal(spent.value, enValue)
    else assert.ok(en.face.includes('Total used  ' + enValue))
    assert.match(en.face, /Apps +1/)
  }
})

test('缺少用量和确实返回零严格区分，重绘后移除旧项，隐私模式不含富文本原值', () => {
  const state = fixture('acedata', {
    balance: 37.12, applications: [{ global: true, remaining: 37.12, unit: '' }],
    usage: [{ label: '近7天调用', kind: 'count', value: 0 }, { label: '近7天消耗', kind: 'amount', value: 0 }],
  })
  const result = state.results[id]
  assert.match(narrowCard(state).face, /近7天调用 +0 次/)
  result.usage = [{ label: '近7天调用', kind: 'count', value: 2314 }, { label: '近7天消耗', kind: 'amount', value: null }]
  const updated = narrowCard(state).face
  assert.match(updated, /近7天调用 +2,314 次/)
  assert.doesNotMatch(updated, /近7天消耗|0 次/)
  const hidden = checkBindingsAndSize({ ...state, privateMode: true }, foldCaps)
  assert.doesNotMatch(JSON.stringify(hidden), /2,314|2314|37\.12|近7天|spans/)
  result.usage = []
  assert.doesNotMatch(narrowCard(state).face, /近7天/)
})

test('多页面板的箭头只打开管理项，上一页和下一页遍历全部大账本，不触发查询', async (t) => {
  const { store } = await running(t, async () => assert.fail('翻页和展开不应发请求'))
  const providers = []
  for (let i = 0; i < 19; i++) {
    const key = 'p_' + String(i).padStart(8, '0')
    providers.push({ ...presetDraft('acedata'), id: key, name: '渠道' + i })
    store.state.results[key] = {
      ok: true, fetchedAt: now, applications: Array.from({ length: 24 }, (_, j) => ({ remaining: i * 100 + j, used: 23000 + j, unit: 'tokens' })),
      details: Array.from({ length: 6 }, (_, j) => ({ label: '账单' + j, value: '数'.repeat(72), kind: 'text' })),
    }
  }
  store.state.config.providers = providers
  const options = { ...foldCaps, components: [...foldCaps.components, 'keyValue'] }
  const read = scope => store.panelView(options, scope)
  const keys = view => nodes(view, 'collapsible').map(header => nodes(header, 'actions')[0].items[0].action.args.id)
  const start = keys(read(phone))
  assert.ok(start.length < 8)
  const visited = []
  for (let i = 0; i < providers.length; i++) {
    const view = read(phone)
    const ids = keys(view)
    assert.ok(ids.length > 0)
    for (const card of view.children.slice(0, ids.length)) {
      assert.doesNotMatch(JSON.stringify(card.children[0]), /23,023|账单/)
      assert.match(JSON.stringify(card.children[1]), /23,023 Token/)
    }
    visited.push(...ids)
    if (!JSON.stringify(view).includes('"page-next"')) break
    await store.actions['page-next'](phone, { locale: 'zh-CN' })
    assert.deepEqual(keys(read(tablet)), start)
  }
  assert.deepEqual(visited, providers.map(p => p.id))
  for (let i = 0; i < providers.length && JSON.stringify(read(phone)).includes('"page-prev"'); i++) {
    await store.actions['page-prev'](phone, { locale: 'zh-CN' })
  }
  assert.deepEqual(keys(read(phone)), start)
})

test('仅有原生列表的旧客户端逐项展示明细和重置时间，未上报能力的桥接保留旧绑定', () => {
  const state = fixture('auto', {
    metrics: discoverMetrics({ currency: 'USD', balance: 5.67, request_count: 0, tokens_used: 9954, used_amount: 1.25 }),
    windows: [{ scope: 'primary', seconds: 18000, value: 61, reset: 1798823100 }],
  })
  const options = { locale: 'zh-CN', components: ['stack', 'actions', 'list'] }
  const { resolved } = checkBindingsAndSize(state, options)
  const rows = nodes(resolved, 'list').flatMap(n => n.items)
  for (const [label, value] of [['账户余额', '$5.67'], ['请求次数', '0 次'], ['Token 用量', '9,954 Token'],
    ['已用额度', '$1.25'], ['重置', calendarAt(1798823100000, true)]]) {
    assert.ok(rows.some(r => r.title === label && r.subtitle === value), label)
  }
  assert.ok(rows.every(r => !r.action))
  const hidden = checkBindingsAndSize({ ...state, privateMode: true }, options)
  assert.doesNotMatch(JSON.stringify(hidden), /9,954|5\.67|请求次数|61%/)
  assert.match(hidden.visible, /••••/)
  const fallback = panelView(state, { ...options, components: [] })
  assert.equal(nodes(fallback, 'list')[0].items.$, 'data.rows')
})
