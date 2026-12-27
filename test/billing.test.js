import test from 'node:test'
import assert from 'node:assert/strict'
import { createRunner } from '../lib/query.js'
import { presetDraft } from '../lib/presets.js'
import { financialSummary } from '../lib/summary.js'
import { panelView, panelData, createState } from '../lib/view.js'

const mock = 'https://api.example.test'
const today = Date.parse('2026-12-27T11:25:00Z')
const providerId = 'p_23456789'
const secret = 'fixture-ignore-this-bearer'
const caps = { components: ['form', 'textField', 'tabs', 'list', 'metric', 'progress'], locale: 'zh' }
const usd = { quota_per_unit: 100000, quota_display_type: 'USD', display_in_currency: true }

async function inspect (payload, path = '/balance', status = {}, changes = {}, headers = {}) {
  const url = path.startsWith('https://') ? path : mock + path
  const calls = []
  const provider = { ...presetDraft('auto'), name: '账务', secret, id: providerId, url, ...changes }
  const runner = createRunner({ now: () => today, fetchImpl: async (endpoint, init) => {
    calls.push({ url: endpoint, method: init.method, headers: init.headers })
    if (endpoint === url) return Response.json(payload, { headers })
    return typeof status === 'function' ? status(endpoint) : Response.json(status)
  } })
  const result = await runner.queryProvider(provider)
  if (provider.autoUnit && ['newapi', 'oneapi'].includes(provider.preset)) {
    assert.deepEqual(calls[0], { url: mock + '/api/status', method: 'GET', headers: { Accept: 'application/json' } })
    assert.equal(calls[1].url, url)
  } else assert.equal(calls[0].url, url)
  const state = createState({ now: today, config: { providers: [provider] }, results: { [providerId]: result }, menuId: providerId })
  const data = panelData(state, caps, { rows: true })
  const view = panelView(state, caps)
  const wire = JSON.stringify({ view, data, result })
  assert.doesNotMatch(wire, /fixture-ignore-this-bearer|fixture-private|fixture-token-name/)
  const summary = financialSummary(provider, result, provider, 'zh')
  const seen = [summary.main, ...summary.fields, ...summary.windows].filter(Boolean).map(item => [item.label, item.value])
  return { result, calls, data, wire, seen, summary, view }
}

test('实际站点倍率仅用于原始 quota，反代路径、无凭据状态 GET、次数及 Token 分别校验', async () => {
  const response = { success: true, data: { quota: '250000', used_quota: '900000', request_count: 0, token_used: 198, email: 'fixture-private' } }
  const sample = await inspect(response, '/tenant-a/api/user/self/?opaque=fixture-private', { data: {
    ...usd, quota_display_type: 'CNY', usd_exchange_rate: '7.2',
  } })
  assert.equal(sample.calls.length, 2)
  assert.deepEqual(sample.calls[1], { url: mock + '/tenant-a/api/status', method: 'GET', headers: { Accept: 'application/json' } })
  assert.deepEqual(sample.seen, [
    ['账户 · 剩余额度', '¥18.00'], ['账户 · 已用额度', '¥64.80'], ['请求次数', '0 次'], ['Token 用量', '198 Token'],
  ])
  assert.equal(sample.data.rows[0].trailing, '¥18.00')
  assert.equal(sample.data.cards[0].balance, '¥18.00')
  for (const suffix of ['/other', '/api/user/self/internal', '/api/not-self']) {
    const other = await inspect(response, suffix, usd)
    assert.equal(other.calls.length, 1)
    assert.doesNotMatch(other.seen[0][1], /¥|\$/)
  }
})

test('新旧中转站与自定义单位仅在有完整换算信息时折算', async () => {
  const fields = { quota: 100000, used_quota: 250000 }
  for (const [meta, expected] of [
    [usd, '$1.00'], [{ display_in_currency: true, quota_per_unit: 250000 }, '$0.40'],
    [{ ...usd, quota_display_type: 'CUSTOM', custom_currency_symbol: '🍪', custom_currency_exchange_rate: 8 }, '🍪8.00'],
    [{ ...usd, quota_display_type: 'CNY', usd_exchange_rate: 0 }, '100,000 配额'],
    [{ ...usd, quota_display_type: 'TOKENS', display_in_currency: false }, '100,000 配额'],
    [{ ...usd, display_in_currency: false }, '100,000 配额'], [{ quota_display_type: 'USD' }, '100,000 配额'],
    [{ quota_per_unit: 500000 }, '100,000 配额'], [{}, '100,000 配额'],
    [() => new Response('unavailable', { status: 403 }), '100,000 配额'],
  ]) {
    const { seen } = await inspect({ data: fields }, '/api/user/self', meta)
    assert.equal(seen[0][1], expected)
  }
  for (const body of [{ data: fields, ...usd }, { data: { ...fields, ...usd } }]) {
    const sample = await inspect(body)
    assert.equal(sample.seen[0][1], '$1.00')
    assert.equal(sample.calls.length, 1)
  }
  const conflict = await inspect({ quota_display_type: 'USD', data: { ...fields, quota_per_unit: 500000 } }, '/api/user/self', usd)
  assert.equal(conflict.seen[0][1], '100,000 配额')
  assert.equal(conflict.calls.length, 1)
})

test('New API 密钥的余额与账户余额分开，明确不限额时隐藏密钥的剩余和总额', async () => {
  const token = { object: 'token_usage', name: 'fixture-token-name', total_available: 250000, total_granted: 400000,
    total_used: 150000, unlimited_quota: false, expires_at: 0, user_quota: { total_available: 500000, total_used: 200000 } }
  const path = '/group/api/usage/token/'
  const limited = await inspect({ code: true, data: token }, path, usd)
  assert.equal(limited.calls[1].url, mock + '/group/api/status')
  assert.deepEqual(limited.seen, [
    ['密钥 · 剩余额度', '$2.50'], ['密钥 · 总额度', '$4.00'], ['密钥 · 已用额度', '$1.50'],
    ['账户 · 剩余额度', '$5.00'], ['账户 · 已用额度', '$2.00'],
  ])
  const open = await inspect({ code: true, data: { ...token, unlimited_quota: true, total_available: 0 } }, path, usd)
  assert.deepEqual(open.seen[0], ['密钥限额', '不限额'])
  assert.doesNotMatch(open.wire, /\$0\.00|密钥 · 总额度/)
  const empty = await inspect({ code: true, data: { object: 'token_usage', unlimited_quota: true } }, path)
  assert.equal(empty.result.ok, true)
  assert.equal(empty.calls.length, 1)
  assert.equal(empty.data.rows[0].trailing, '不限额')
  const denied = await inspect({ code: false, message: 'fixture-private', data: token }, path, usd)
  assert.equal(denied.result.ok, false)
  assert.equal(denied.calls.length, 1)
})

test('账单接口已按基础单位放大 100，普通 total_usage 不可当作美元或 raw quota', async () => {
  const report = { object: 'list', total_usage: '123.5', currency: 'USD' }
  const billed = await inspect(report, '/v1/dashboard/billing/usage?start_date=2026-12-01', usd)
  assert.equal(billed.calls.length, 1)
  assert.deepEqual(billed.seen, [['花费', '$1.235']])
  const other = await inspect({ total_usage: 1100 }, '/usage', usd)
  assert.doesNotMatch(JSON.stringify(other.seen), /\$|¥|11\.00/)
})

test('中转站多行用量按列求和，不把缺项算零，One API 输入输出必须成对', async () => {
  const one = await inspect({ success: true, data: [
    { prompt_tokens: 2, completion_tokens: 3, request_count: 1, quota: 50000 },
    { prompt_tokens: 8, completion_tokens: 5, request_count: 4, quota: 75000 },
  ] }, '/tenant/api/user/dashboard', usd)
  assert.equal(one.calls[1].url, mock + '/tenant/api/status')
  assert.deepEqual(one.seen.map(row => row[1]), ['18 Token', '5 次', '$1.25'])
  const partial = await inspect({ data: [{ count: 1, token_used: 90 }, { count: 0, token_used: null }] }, '/api/data/self')
  assert.deepEqual(partial.seen, [['请求次数', '1 次']])
  assert.deepEqual(partial.result.partial, ['metrics'])
  assert.equal(partial.calls.length, 1)
  assert.match(partial.wire, /账务明细/)
})

test('Sub2API 钱包回传 remaining 与 balance 不重复，标价和实扣、今日和累计各自独立', async () => {
  const sample = await inspect({ mode: 'unrestricted', isValid: true, planName: 'fixture-private',
    remaining: 7.56, unit: 'USD', balance: 7.56, usage: {
      today: { requests: 0, total_tokens: 0, cost: 0, actual_cost: 0 },
      total: { requests: 25, total_tokens: 62132, actual_cost: 0.13, cost: 0.56 },
    },
  }, '/v1/usage')
  assert.equal(sample.calls.length, 1)
  assert.equal(sample.seen.filter(([, value]) => value === '$7.56').length, 1)
  assert.ok(sample.seen.some(([label, value]) => label === '今天 · 实际扣费' && value === '$0.00'))
  assert.ok(sample.seen.some(([label, value]) => label === '累计 · 实际扣费' && value === '$0.13'))
  assert.ok(sample.seen.some(([label, value]) => label === '累计 · 标价用量' && value === '$0.56'))
  assert.ok(!sample.seen.some(([label]) => label === '今天 · 标价用量'))
  assert.equal(sample.summary.available, undefined)
})

test('Sub2API 每个窗口独立标注限额、消耗和重置；按订阅返回实际日/周/月单位', async () => {
  const limits = await inspect({ mode: 'quota_limited', isValid: true, remaining: 13,
    quota: { remaining: 13, limit: 15, used: 2, unit: 'USD' },
    rate_limits: [
      { window: '5h', limit: 5, remaining: 0, used: 6, reset_at: '2027-01-01T00:00:00Z' },
      { window: '1d', limit: 10, remaining: 7, used: 3 },
      { window: '7d', remaining: 9, used: 1 },
    ],
  }, '/v1/usage')
  assert.equal(limits.seen[0][1], '$13.00')
  assert.equal(limits.seen.filter(([, value]) => value === '$13.00').length, 1)
  assert.match(limits.wire, /24 小时/)
  assert.match(limits.wire, /5 小时/)
  assert.match(limits.wire, /7 天/)
  assert.match(limits.wire, /202[67]-/)
  const sub = await inspect({ mode: 'unrestricted', subscription: {
    daily_usage_usd: 0, daily_limit_usd: 30, weekly_usage_usd: 35, monthly_limit_usd: null,
  }, remaining: 12, unit: 'USD' })
  assert.deepEqual(sub.seen.map(row => row[1]), ['$12.00', '$0.00', '$30.00', '$35.00'])
})

test('One API 看板兼容 Go 导出字段；两套拼写不能重复计费或掩盖冲突', async () => {
  const rows = [
    { PromptTokens: 200, CompletionTokens: 20, RequestCount: 3, Quota: 10000 },
    { prompt_tokens: 4, completion_tokens: 8, RequestCount: 2, request_count: 2, quota: 190000 },
  ]
  const sample = await inspect({ success: true, data: rows }, '/api/user/dashboard', usd)
  assert.deepEqual(sample.seen.map(x => x[1]), ['232 Token', '5 次', '$2.00'])
  const conflict = await inspect({ success: true, data: [{ ...rows[0], prompt_tokens: 0 }, rows[1]] }, '/api/user/dashboard', usd)
  assert.deepEqual(conflict.seen.map(x => x[1]), ['5 次', '$2.00'])
  assert.deepEqual(conflict.result.partial, ['metrics'])
  const preset = { ...presetDraft('oneapi', { base: mock }), url: mock + '/api/user/self', secret }
  const stored = await inspect({ success: true, data: { quota: 250000 } }, '/api/user/self',
    url => Response.json(url.endsWith('/api/status') ? usd : { success: true, data: rows }), preset)
  assert.deepEqual(stored.result.usage.map(x => x.value), [232, 5])
})

test('New API 独立核对总量、缓存读和写，不将缓存再加到 Token 总量', async () => {
  const rows = [{ count: 1, token_used: 40, cache_read_tokens: 5, cache_creation_tokens: 0 },
    { count: 1, token_used: 60, cache_read_tokens: 55, cache_creation_tokens: 6 }]
  const sample = await inspect({ data: rows }, '/api/data/self')
  assert.deepEqual(sample.seen.map(x => x[1]), ['100 Token', '2 次', '60 Token', '6 Token'])
  const old = { ...presetDraft('newapi', { base: mock }), url: mock + '/api/user/self', secret, extraUrl: '' }
  const saved = await inspect({ success: true, data: { quota: 130000 } }, '/api/user/self',
    url => Response.json(url.endsWith('/api/status') ? usd : { data: rows }), old)
  assert.deepEqual(saved.result.usage.map(x => x.value), [100, 2, 60, 6])
})

test('明确声明另一计量单位的额度，不套用旧式美元或同站 /api/status 换算', async () => {
  for (const extra of [
    { unit: 'CNY', display_in_currency: true, quota_per_unit: 100000 }, { currency_code: 'EUR' },
    { unit: 'CNY', ...usd }, { currencyCode: 'CNY', ...usd }, { quota_unit: 'tokens', ...usd },
  ]) {
    const r = await inspect({ data: { object: 'token_usage', total_available: 100000, ...extra } }, '/api/usage/token', usd)
    assert.equal(r.calls.length, 1)
    assert.deepEqual(r.seen.map(x => x[1]), ['100,000 配额'])
  }
})

test('Sub2API 的 -1 仅在确认为无周期限额的订阅时表示不限额', async () => {
  for (const subscription of [{}, { daily_limit_usd: 0, weekly_limit_usd: null, monthly_limit_usd: '0' }]) {
    const r = await inspect({ mode: 'unrestricted', remaining: -1, subscription }, '/v1/usage')
    assert.deepEqual(r.seen, [['套餐额度', '不限额']])
    assert.equal(r.result.ok, true)
    assert.equal(r.data.cards[0].balance, '不限额')
  }
  const broken = await inspect({ mode: 'unrestricted', remaining: -1, subscription: { weekly_limit_usd: 6 } }, '/v1/usage')
  assert.deepEqual(broken.seen.map(x => x[1]), ['$6.00'])
  assert.deepEqual(broken.result.partial, ['metrics'])
  const wallet = await inspect({ mode: 'unrestricted', balance: -1, remaining: -1 }, '/v1/usage')
  assert.deepEqual(wallet.seen.map(x => x[1]), ['-$1.00'])
})

test('硅基流动多余额、地区默认与业务错误分开处理，镜像不沿用官网币种', async () => {
  const body = { code: 20000, status: true, data: {
    balance: '0.88', chargeBalance: '88.00', totalBalance: '88.88', email: 'fixture-private',
  } }
  for (const [host, symbol] of [
    ['api.siliconflow.cn', '¥'], ['api.siliconflow.com', '$'], ['api.ap.siliconflow.com', '$'],
    ['api.siliconflow.cn.example', ''], ['api.siliconflow.cn:444', ''],
  ]) {
    const report = await inspect(body, 'https://' + host + '/v1/user/info')
    assert.equal(report.calls.length, 1)
    assert.deepEqual(report.seen.map(x => x[1]), [symbol + '88.88', symbol + (symbol ? '88.00' : '88'), symbol + '0.88'])
    assert.doesNotMatch(report.wire, /赠送/)
  }
  for (const data of [{ ...body, status: false }, { ...body, error: { message: 'fixture-private' } },
    { ...body, data: { balance: 1 } }]) {
    const broken = await inspect(data)
    assert.equal(broken.result.ok, false)
  }
})

test('Kimi 国内国际、DeepSeek 零余额不可用与 MiMo 授信均保留独立语义', async () => {
  for (const [host, prefix] of [['api.moonshot.ai', '$'], ['api.moonshot.cn', '¥']]) {
    const sample = await inspect({ code: 0, data: { available_balance: 100, voucher_balance: 60, cash_balance: 40 } },
      'https://' + host + '/v1/users/me/balance')
    assert.deepEqual(sample.seen.map(x => x[1]), ['100.00', '40.00', '60.00'].map(x => prefix + x))
    assert.match(sample.wire, /代金券/)
  }
  const deep = await inspect({ is_available: false, balance_infos: [
    { currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' },
    { currency: 'USD', total_balance: '-1.50', granted_balance: '0.00', topped_up_balance: '-1.50' },
  ] }, 'https://api.deepseek.com/user/balance')
  assert.equal(deep.summary.available, false)
  assert.equal(deep.summary.funding, null)
  assert.match(deep.wire, /不可用/)
  assert.match(deep.wire, /-\$1\.50/)
  const wallet = await inspect({ balance_infos: [
    { currency: 'CNY', cash_balance: '7.70', gift_balance: '0.3', credit_limit: '10', credit_available: 5, total_available: 13 },
  ] })
  assert.equal(wallet.summary.main.value, '¥8.00')
  assert.equal(wallet.summary.funding.percentage, 96.25)
  assert.deepEqual(wallet.seen.slice(-3), [['可用授信 · CNY', '¥5.00'], ['授信总额 · CNY', '¥10.00'], ['含授信可用额 · CNY', '¥13.00']])
})

test('OpenRouter 官方 credits 才计算余额，密钥限制、生效预算和 BYOK 分列', async () => {
  const credits = { data: { total_credits: 25, total_usage: 32 } }
  const paid = await inspect(credits, 'https://openrouter.ai/api/v1/credits')
  assert.deepEqual(paid.seen.map(x => x[1]), ['-$7.00', '$25.00', '$32.00'])
  const mirror = await inspect(credits, '/api/v1/credits')
  assert.deepEqual(mirror.seen.map(x => x[1]), ['25', '32'])
  const key = { data: { limit: 10, limit_remaining: 7, usage: 3, usage_daily: 0, usage_monthly: 2,
    effective_budget: { scope: 'org', remaining_usd: 5, limit_usd: 60, spend_usd: 55 }, byok_usage: 20,
    label: 'fixture-private', name: 'fixture-token-name',
  } }
  for (const change of [{}, presetDraft('openrouter')]) {
    const view = await inspect(key, 'https://openrouter.ai/api/v1/key', {}, change)
    assert.ok(view.seen.some(([label, value]) => label === '密钥剩余限额' && value === '$7.00'))
    assert.ok(view.seen.some(([label, value]) => label.includes('生效预算') && value === '$5.00'))
    assert.ok(view.seen.some(([label, value]) => label.includes('自带密钥') && value === '$20.00'))
    assert.doesNotMatch(view.wire, /账户余额/)
  }
})

test('Tavily 套餐、密钥和按量计费分开列，LiteLLM 的预算和已花费不当成余额', async () => {
  const usage = await inspect({ key: { usage: 0, limit: 100 }, account: {
    plan_usage: 10, plan_limit: 1000, paygo_usage: 1, paygo_limit: 0, email: 'fixture-private',
  } }, 'https://api.tavily.com/usage')
  assert.deepEqual(usage.seen.map(x => x[1]), ['0 积分', '100 积分', '10 积分', '1,000 积分', '1 积分', '0 积分'])
  const budget = await inspect({ info: { max_budget: 60, spend: 10, currency: 'USD', key: 'fixture-private' } }, '/key/info')
  assert.deepEqual(budget.seen, [['实际扣费', '$10.00'], ['预算', '$60.00']])
})

test('微单位、分、盒内外声明完整送到卡片，不能重复缩放或遗留原数', async () => {
  for (const [body, value] of [
    [{ balanceUnit: 'micros', balance: { currency: 'USD', value: 123 } }, '$0.000123'],
    [{ unit: 'USD_MICROS', balance: { currency: 'USD', value: -12345 } }, '-$0.012345'],
    [{ balance: { unit: 'cents', currency: 'USD', value: 1034 } }, '$10.34'],
    [{ balance_usd_cents: 125, currency: 'USD' }, '$1.25'],
    [{ currency: 'CNY', unit: 'fen', balance: 703 }, '¥7.03'],
    [{ unit: 'CNY_FEN', balance: 0 }, '¥0.00'],
    [{ 余额: 77, 单位: '元' }, '¥77.00'],
    [{ points_unit: 'microcredits', points: 123 }, '0.000123 积分'],
    [{ pointsUnit: 'microcredits', points: { value: 1234 } }, '0.001234 积分'],
  ]) {
    const view = await inspect({ data: { ...body, request_count: 0, total_tokens: 1500 } })
    assert.deepEqual(view.seen.map(x => x[1]), [value, '0 次', '1,500 Token'], JSON.stringify(body))
    assert.equal(view.data.cards[0].balance, value)
    assert.equal(view.result.partial, undefined)
  }
  for (const body of [
    { balance: 100, unit: 'cents' }, { balance_cents: 100, currency: 'KRW' }, { balance_cents: 100, currency: 'KWD' },
    { balance: 100, unit: 'fen' }, { balance_usd_cents: 100, currency: 'CNY' },
    { balance: 2, currency: 'USD', balance_usd_cents: 100 }, { balance: 1e-323, unit: 'USD_MICROS' },
  ]) {
    const view = await inspect({ ...body, request_count: 7 })
    assert.deepEqual(view.seen, [['请求次数', '7 次']], JSON.stringify(body))
    assert.deepEqual(view.result.partial, ['metrics'])
  }
  const manual = await inspect({ balance: 1234, unit: 'usd_cents' }, '/balance', {}, { balancePath: 'balance', divisor: 100, symbol: '$' })
  assert.deepEqual(manual.seen.map(x => x[1]), ['$12.34'])
  assert.equal(manual.calls.length, 1)
})

test('ICU 货币单位交叉检查，不把小数位或符号套用到其他币种', async () => {
  for (const [currency, figure] of [
    ['KWD', 'KWD 7.000'], ['HKD', 'HK$7.00'], ['JPY', '¥7'], ['CNY', '¥7.00'], ['KRW', '₩7'],
    ['USDT', 'USDT 7'], ['USDC', 'USDC 7'], ['MXN', 'MXN 7.00'], ['XYZ', '7'],
  ]) {
    const sample = await inspect({ balance: 7, currency })
    assert.equal(sample.data.rows[0].trailing, figure, currency)
  }
  const summary = await inspect({ balances: { all: 9, try: 1, USD: 5, JPY: 4 } })
  assert.deepEqual(summary.seen.map(x => x[1]), ['$5.00', '¥4'])
})

test('Gemini usageMetadata 只读本次用量，缓存、推理、工具细分不再加到总量', async () => {
  const value = await inspect({ candidates: [{ content: { parts: [{ balance: 123, text: 'fixture-private' }] } }],
    usageMetadata: { promptTokenCount: 123, totalTokenCount: 200, candidatesTokenCount: 22, thoughtsTokenCount: 50,
      cachedContentTokenCount: 104, toolUsePromptTokenCount: 5, balance: 444, currency: 'CNY',
      promptTokensDetails: [{ tokenCount: 123, data: { balance: 456 } }] } })
  assert.deepEqual(value.seen.map(x => x[1]), ['200 Token', '123 Token', '22 Token', '104 Token', '50 Token', '5 Token'])
  assert.doesNotMatch(JSON.stringify([value.view, value.result, value.data.cards, value.data.rows]), /账户余额|可用余额|fixture-private|¥/)
})


test('同一响应附带的限流头只补充速率，不抢占余额、费用或用量主位，也不保留其他头', async () => {
  const headers = {
    'x-ratelimit-limit-requests': '500', 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '2m1s',
    'x-ratelimit-remaining-tokens': '14444', 'anthropic-ratelimit-input-tokens-remaining': '15000',
    'set-cookie': 'session=fixture-private', 'x-server-id': 'fixture-private',
  }
  for (const [payload, primary] of [
    [{ balance: '12.34', currency: 'USD' }, '$12.34'], [{ currency: 'USD', cost: 0.035 }, '$0.035'],
    [{ usage: { total_tokens: 100, input_tokens: 65, output_tokens: 35 } }, '100 Token'],
  ]) {
    const sample = await inspect(payload, '/balance', {}, {}, headers)
    assert.equal(sample.data.cards[0].balance, primary)
    assert.ok(sample.seen.some(([k, v]) => k.includes('请求限流') && v === '0 次'))
    assert.ok(sample.seen.some(([k, v]) => k.includes('输入 Token 限流') && v === '≈15,000 Token'))
    assert.ok(sample.seen.some(([k, v]) => k.includes('Token 限流') && v === '14,444 Token'))
    assert.equal(sample.result.metrics.find(m => m.key === 'resetAt').value, today / 1000 + 121)
    assert.equal(sample.calls.length, 1)
  }
  const denied = await inspect({ success: false, balance: 123 }, '/balance', {}, {}, headers)
  assert.equal(denied.result.ok, false)
  assert.equal(denied.seen.length, 0)
  const manual = await inspect({ balance: 7 }, '/balance', {}, { balancePath: 'balance' }, headers)
  assert.deepEqual(manual.seen.map(x => x[1]), ['7.00'])
})

test('自动识别组织成本：每个币种单独合计，保持一次查询，实际金额和标价不得相加', async () => {
  const report = await inspect({ data: [{ results: [
    { amount: { value: 0.1, currency: 'USD' }, list_amount: { value: 5, currency: 'USD' } },
    { amount: { value: 0.2, currency: 'usd' }, project_id: 'fixture-private' },
    { amount: { value: 0, currency: 'eur' } },
  ] }] }, 'https://api.openai.com/v1/organization/costs?start_time=1710000000')
  assert.deepEqual(report.seen, [['花费', '$0.30'], ['花费', '€0.00']])
  assert.equal(report.calls.length, 1)
  assert.equal(report.calls[0].headers.Authorization, 'Bearer ' + secret)
  assert.equal(report.result.monthly, false)
  assert.equal(report.result.metrics[0].value, 0.3)
  const page = await inspect({ data: [{ results: [{ amount: { value: 100, currency: 'USD' } }] }],
    has_more: true, next_page: 'fixture-private' }, '/v1/organization/costs')
  assert.deepEqual(page.seen, [])
  assert.deepEqual(page.result.partial, ['metrics'])
  assert.match(page.data.cards[0].status, /部分数据/)
  for (const data of [[], [{ results: [] }]]) {
    const empty = await inspect({ data }, '/v1/organization/costs')
    assert.deepEqual(empty.seen, [])
    assert.match(empty.data.cards[0].status, /暂无记录/)
  }
})

test('Claude 组织接口鉴权限于官方 HTTPS 原站，金额只缩放一次，代理与显式设置保持原样', async () => {
  const body = { data: [{ results: [{ amount: '0.0012', currency: 'USD' }, { amount: '0.0138', currency: 'usd' }] }] }
  const path = '/v1/organizations/cost_report'
  const url = 'https://api.anthropic.com' + path
  for (const [target, changes, native] of [
    [url, {}, true], [url + '/?limit=1', {}, true], ['https://api.anthropic.com:443' + path, {}, true],
    ['https://api.anthropic.com:4443' + path, {}, false],
    ['https://api.anthropic.com.example' + path, {}, false], [path, {}, false],
    [url, { headersText: '{"x-test":"ok"}' }, false],
  ]) {
    const sample = await inspect(body, target.replace(':443/', '/'), {}, changes)
    assert.deepEqual(sample.seen, [['花费', '$0.00015']])
    assert.equal(sample.calls.length, 1)
    const { headers } = sample.calls[0]
    assert.equal(headers.Authorization, native ? undefined : 'Bearer ' + secret)
    assert.equal(headers['x-api-key'], native ? secret : undefined)
    assert.equal(headers['anthropic-version'], native ? '2023-06-01' : undefined)
  }
  const custom = await inspect(body, url, {}, { authType: 'header', secretHeader: 'X-Own' })
  assert.equal(custom.calls[0].headers['X-Own'], secret)
  assert.equal(custom.calls[0].headers['x-api-key'], undefined)
  const usage = await inspect({ data: [{ results: [{
    uncached_input_tokens: 14, cache_read_input_tokens: 16, output_tokens: 0, workspace_id: 'fixture-private',
  }] }] }, 'https://api.anthropic.com/v1/organizations/usage_report/messages')
  assert.equal(usage.calls[0].headers['x-api-key'], secret)
  assert.deepEqual(usage.seen, [['未缓存输入 Token', '14 Token'], ['输出 Token', '0 Token'], ['缓存命中 Token', '16 Token']])
})

test('组织月报未到第一个计费边界时不发送空范围，也不展示上个月金额', async () => {
  for (const [preset, now, notice] of [
    ['anthropic-cost', Date.UTC(2027, 0, 1, 23, 59), '本月尚无完整 UTC 日'],
    ['openai-cost', new Date(2027, 0, 1).getTime(), '本月计费周期刚开始'],
  ]) {
    const provider = { ...presetDraft(preset), id: providerId, secret }
    const start = preset === 'anthropic-cost' ? Date.UTC(2027, 0, 1) : now
    const dataOf = result => panelData(createState({ config: { providers: [provider] }, now, results: { [providerId]: result } }), caps)
    let requests = 0
    const run = createRunner({ fetchImpl: async () => { requests++; return Response.json({}) }, now: () => now })
    const result = await run.queryProvider(provider)
    assert.equal(requests, 0)
    assert.equal(result.ok, true)
    assert.equal(result.notice, 'period-not-started')
    assert.ok(dataOf(result).cards[0].status.includes(notice))
    const old = { ...result, notice: null, fetchedAt: start - 1, metrics: [{ key: 'cost', value: 11, unit: 'USD', group: '' }] }
    assert.equal(dataOf(old).cards[0].balance, '—')
    assert.equal(dataOf({ ...old, fetchedAt: start }).cards[0].balance, '$11.00')
  }
})

test('组织月报的附加请求必须与主查询同源同平台，失败保留成本并提示缺项', async () => {
  for (const extraUrl of [
    'https://api.anthropic.com.evil.example/v1/organizations/usage_report/messages',
    'https://api.anthropic.com/v1/organization/usage/completions',
    'https://api.anthropic.com/v1/some-other-route',
  ]) {
    const provider = { ...presetDraft('anthropic-cost'), extraUrl, id: providerId, secret }
    const urls = []
    const runner = createRunner({ now: () => today, fetchImpl: async url => {
      urls.push(url)
      return Response.json({ data: [{ results: [{ amount: '100' }] }] })
    } })
    const sample = await runner.queryProvider(provider)
    assert.equal(urls.length, 1)
    assert.deepEqual(sample.partial, ['extra'])
    const summary = financialSummary(provider, sample, provider, 'zh')
    assert.equal(summary.main.value, '$1.00')
    assert.match(summary.main.label, /截至 UTC 昨日/)
  }
})

test('自动专用鉴权和无凭据状态只允许同地址规范化，不能被重定向去其它同站路径', async () => {
  for (const path of ['https://open.bigmodel.cn/api/monitor/usage/quota/limit', 'https://api.anthropic.com/v1/organizations/cost_report']) {
    let calls = 0
    const runner = createRunner({ fetchImpl: async () => {
      calls++
      return new Response('', { status: 302, headers: { location: '/capture' } })
    } })
    const result = await runner.queryProvider({ ...presetDraft('auto'), url: path, id: providerId, secret })
    assert.equal(calls, 1)
    assert.equal(result.ok, false)
    assert.match(result.error, /接口跳转改变了账务地址/)
  }
  const sample = await inspect({ data: { quota: 15, used_quota: 7 } }, '/api/user/self',
    () => new Response('', { status: 302, headers: { location: '/capture?user=fixture-private' } }))
  assert.equal(sample.calls.length, 2)
  assert.deepEqual(sample.seen.map(x => x[1]), ['15 配额', '7 配额'])
})

test('New API 订阅按有效期和套餐分列，amount_total 为 0 的不限额套餐不与有限套餐相减', async () => {
  const t = today / 1000
  const sub = (amount_total, amount_used, data = {}) => ({ subscription: {
    status: 'active', start_time: t - 5, end_time: t + 1800, amount_total, amount_used, ...data,
    user_id: 'fixture-private',
  } })
  const body = { data: {
    subscriptions: [
      sub(0, 17), sub(1000000, 300000, { next_reset_time: t + 600 }), sub(300, 12, { end_time: t - 1 }),
      sub(300, 0, { status: 'cancelled' }), sub(400, 0, { start_time: t + 100 }),
    ],
    all_subscriptions: [sub(9999999, 0)],
  } }
  const r = await inspect(body, '/tenant/api/subscription/self', usd)
  assert.equal(r.calls.length, 2)
  assert.equal(r.calls[1].url, mock + '/tenant/api/status')
  assert.equal(r.seen[0][1], '不限额')
  assert.deepEqual(r.seen[3], ['#2 · 剩余额度', '$7.00'])
  assert.equal(r.result.metrics.length, 8)
  assert.deepEqual([...new Set(r.result.metrics.map(row => row.group))], ['item1', 'item2'])
  const pending = await inspect({ data: { subscriptions: [sub(0, 0, { status: 'pending' })] } }, '/api/subscription/self')
  assert.equal(pending.calls.length, 1)
  assert.deepEqual(pending.seen, [])
  assert.match(pending.data.cards[0].status, /暂无记录/)
  const damaged = await inspect({ data: { subscriptions: [sub(5000, null), sub(null, 15)] } }, '/api/subscription/self', usd)
  assert.deepEqual(damaged.result.partial, ['metrics'])
  assert.deepEqual(damaged.result.metrics.map(x => x.key), ['total', 'expiresAt'])
  assert.doesNotMatch(damaged.wire, /不限额|剩余额度/)
})

test('OpenCode Go 仅精确迁移内置旧 GET，不修改用户镜像、查询串、自动或自定义地址', async () => {
  const legacy = 'https://opencode.ai/zen/go/v1/usage'
  const updated = 'https://opencode.ai/inference/go/v1/usage'
  for (const [preset, url, expected] of [
    ['opencode-go', legacy, updated], ['opencode-go', legacy + '?v=1', legacy + '?v=1'],
    ['opencode-go', mock + '/zen/go/v1/usage', mock + '/zen/go/v1/usage'],
    ['auto', legacy, legacy], ['custom', legacy, legacy],
  ]) {
    const calls = []
    const runner = createRunner({ fetchImpl: async endpoint => {
      calls.push(endpoint)
      return Response.json({ usage: { rolling: { status: 'ok', percent: 60 } } })
    } })
    const sample = await runner.queryProvider({ ...presetDraft(preset), id: providerId, url, secret })
    assert.deepEqual(calls, [expected])
    if (preset !== 'custom') assert.equal(sample.windows[0].value, 40)
  }
})

test('云账单返回可用额度、现金、授信及欠费时按协议分列，原始用户标识不落盘', async () => {
  const aliyun = { Code: '200', Success: true, RequestId: 'fixture-private', Data: {
    Currency: 'CNY', AvailableAmount: '10000.00', AvailableCashAmount: '3000.00',
    CreditAmount: '7000.00', MybankCreditAmount: 0, QuotaLimit: 42,
  } }
  const ali = await inspect(aliyun)
  assert.deepEqual(ali.seen.map(x => x[1]), ['¥10,000.00', '¥3,000.00', '¥7,000.00', '¥0.00', '42 配额'])
  assert.equal(ali.calls.length, 1)
  assert.equal((await inspect({ ...aliyun, Success: false })).result.ok, false)
  const volc = { ResponseMetadata: { Action: 'QueryBalanceAcct', RequestId: 'fixture-private' }, Result: {
    AccountID: 'fixture-private', AvailableBalance: '77.01', CashBalance: '83.01', CreditLimit: '0.01',
    FreezeAmount: '5.01', ArrearsBalance: '1.01',
  } }
  const result = await inspect(volc)
  assert.deepEqual(result.seen, [['可用余额', '77.01'], ['现金余额', '83.01'], ['授信总额', '0.01'], ['冻结金额', '5.01'], ['欠费金额', '1.01']])
  const denied = await inspect({ ...volc, ResponseMetadata: { Error: { Code: 'InvalidSignature', Message: 'fixture-private' } } })
  assert.equal(denied.result.ok, false)
})

test('腾讯云以分为单位，优先 RealBalance，不合计新旧同义余额，不擅自猜站点币种', async () => {
  const fields = { Balance: -123, RealBalance: '-123.45', CashAccountBalance: 0,
    CreditBalance: 1888, RealCreditBalance: 1800, FreezeAmount: 88, OweAmount: '123.45', RequestId: 'fixture-private' }
  const raw = await inspect({ Response: fields })
  assert.deepEqual(raw.seen, [['可用余额', '-123.45 分'], ['现金余额', '0 分'], ['冻结金额', '88 分'], ['欠费金额', '123.45 分'], ['可用授信', '1,800 分']])
  const cny = await inspect({ currency: 'CNY', Response: fields })
  assert.deepEqual(cny.seen.map(x => x[1]), ['-¥1.2345', '¥0.00', '¥0.88', '¥1.2345', '¥18.00'])
  const denied = await inspect({ Response: { ...fields, Error: { Message: 'fixture-private' } } })
  assert.equal(denied.result.ok, false)
  const other = await inspect({ Response: { Balance: '123.45', Currency: 'USD' } })
  assert.deepEqual(other.seen, [['账户余额', '$123.45']])
})

test('华为云各账户类型保持独立，专款、信用额度和保证金不进入可用余额', async () => {
  const account = (account_type, amount, measure_id = 1) => ({ currency: 'CNY', account_id: 'fixture-private',
    amount, account_type, measure_id, credit_amount: 120, memo: 'fixture-private' })
  const report = await inspect({ account_balances: [
    { ...account(1, 10), designated_amount: 3 }, account(2, 100), account(5, 0), account(7, 12), account(8, 4), account(1, 1244, 9),
  ] })
  assert.deepEqual(report.seen.map(row => row[1]), ['¥10.00', '¥3.00', '¥100.00', '¥120.00', '¥0.00', '¥12.00', '¥4.00'])
  assert.deepEqual(report.result.partial, ['metrics'])
  assert.match(report.wire, /保证金/)
  assert.match(report.wire, /专款余额/)
})

test('混合响应同时展示钱包、窗口与用量，专用窗口不重复，关闭的积分不回流', async () => {
  const rate_limit = { primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_after_seconds: 250 } }
  const sample = await inspect({ currency: 'USD', balance: 19, requests: 500, total_tokens: 123, rate_limit,
    credits: { has_credits: false, balance: '15422.01' } })
  assert.deepEqual(sample.seen, [['账户余额', '$19.00'], ['请求次数', '500 次'], ['Token 用量', '123 Token'], ['5 小时剩余', '80%']])
  assert.equal(sample.summary.windows[0].progress, 80)
  assert.doesNotMatch(sample.wire, /15,?422\.01|20%|已用比例/)
  const go = await inspect({ balance_micros: 550000, currency: 'USD', usage: {
    rolling: { status: 'ok', percent: 100, resetsAt: '2027-01-01T00:00:00Z' },
    cache_creation_input_tokens: 35, cache_read_input_tokens: 120, total_tokens: 144,
  } })
  assert.deepEqual(go.seen.map(x => x[1]), ['$0.55', '144 Token', '120 Token', '35 Token', '0%'])
  assert.equal(go.summary.windows.length, 1)
  const broken = await inspect({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 110 } } })
  assert.equal(broken.result.ok, false)
})

test('中转余额主响应附带的 Token、缓存和现金不丢失，仍保留原始配额', async () => {
  const sample = await inspect({ data: { quota: 160000, used_quota: 819, request_count: 999, total_tokens: 263891,
    cached_tokens: 133, currency: 'CNY', cash_balance: 8 } }, '/api/user/self')
  assert.deepEqual(sample.seen.map(x => x[1]), ['160,000 配额', '819 配额', '999 次', '¥8.00', '263,891 Token', '133 Token'])
  assert.equal(sample.calls.length, 1)
})
