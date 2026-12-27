import test from 'node:test'
import assert from 'node:assert/strict'
import { decimal, discoverMetrics, isBusinessFailure, metricLabel, normalizeMetrics, timestamp } from '../lib/discovery.js'

function row (key, value, unit = '', group = '') {
  return { key, value, unit, group }
}

test('自动识别保留真实零值与 false，空字符串、空数组、缺失值不补位', () => {
  const data = {
    currency: 'cny', requestCount: 0, is_available: false, available_balance: '0.0',
    cashBalance: '  ', gift_balance: null, vouchers: [], daily_cost: '0',
  }
  assert.deepEqual(discoverMetrics({ data }), [
    row('available', 0, 'CNY'), row('todayCost', 0, 'CNY'), row('requests', 0, 'calls'), row('availableFlag', false),
  ])
  for (const value of [null, 0, true, 123, undefined, '100', [], {}, { data: [] }, { balance: false }, { cash: 'N/A' }]) {
    assert.deepEqual(discoverMetrics(value), [])
  }
})

test('先展示主金额，货币和配额的组成按原值保留，不重算或合并', () => {
  assert.deepEqual(discoverMetrics({
    is_available: true,
    balance_infos: [{ currency: 'CNY', granted_balance: '8.26', total_balance: '38.26', topped_up_balance: '30.00' }],
  }), [
    row('balance', 38.26, 'CNY'), row('topped', 30, 'CNY'), row('gift', 8.26, 'CNY'), row('availableFlag', true),
  ])
  assert.deepEqual(discoverMetrics({ result: { wallet: {
    currencyCode: 'USD', cash_balance: -3.25, availableBalance: 1.25, voucher_balance: '4.5',
    total_available: 56, frozenBalance: 12, credit_available: 52,
  } } }), [
    row('available', 1.25, 'USD'), row('cash', -3.25, 'USD'), row('voucher', 4.5, 'USD'),
    row('frozen', 12, 'USD'), row('credit', 52, 'USD'),
  ])
})

test('字段名支持常见包装、大小写、下划线、连字符、中文以及独立的金额对象', () => {
  assert.deepEqual(discoverMetrics({ payload: { billing: {
    accountBalance: { value: '125.2', currency: 'eur' },
    'monthly-cost': { amount: 0.003, currency_code: 'GBP' },
    input_tokens: '1337', outputTokens: 0, total_tokens: 1337,
  } } }), [
    row('balance', 125.2, 'EUR'), row('monthCost', 0.003, 'GBP'),
    row('tokens', 1337, 'tokens'), row('inputTokens', 1337, 'tokens'), row('outputTokens', 0, 'tokens'),
  ])
  assert.deepEqual(discoverMetrics({ 数据: { 账户余额: '2.50', 现金余额: '1', 赠送余额: 1.5, 币种: '人民币' } }),
    [row('balance', 2.5, 'CNY'), row('cash', 1, 'CNY'), row('gift', 1.5, 'CNY')])
})

test('多币种和多应用不合并，不把账号名或应用名放入分组', () => {
  const payload = { currency: 'USD', balance_infos: [
    { currency: 'CNY', balance: '0.003', name: 'private' },
    { currency: 'USD', balance: '1.5', secret: 'redacted' },
  ] }
  assert.deepEqual(discoverMetrics(payload), [row('balance', 0.003, 'CNY', 'item1'), row('balance', 1.5, 'USD', 'item2')])
  assert.deepEqual(discoverMetrics({ currency: 'USD', items: [
    { service: { unit: 'credits', title: 'wrong' }, remaining_amount: 12, used_amount: '6.74' },
    { service: { unit: 'calls' }, remainingAmount: 5 },
    { service: { unit: 'NonStandardUnit' }, remainingAmount: 1.5 },
    { disabled: true, remaining_amount: 4 },
    { expired: true, remaining_amount: 4 },
  ] }), [
    row('remaining', 12, 'points', 'item1'), row('used', 6.74, 'points', 'item1'),
    row('remaining', 5, 'calls', 'item2'), row('remaining', 1.5, '', 'item3'),
  ])
})

test('单位独立决定，不按金额默认推断货币，不将 quota 当作货币值', () => {
  assert.deepEqual(discoverMetrics({ balance: 13.01 }), [row('balance', 13.01)])
  assert.deepEqual(discoverMetrics({ currency: 'USD', data: { currency: 'UNKNOWN', balance: '1.001' } }), [row('balance', 1.001)])
  assert.deepEqual(discoverMetrics({ data: {
    quota: 500000, used_quota: 200000, currency: 'CNY', request_count: 10, token_used: 6,
  } }), [
    row('quota', 500000, 'quota'), row('used', 200000, 'quota'), row('requests', 10, 'calls'), row('tokens', 6, 'tokens'),
  ])
  assert.deepEqual(discoverMetrics({ currency: 'JPY', points: 0.025, remaining_calls: 10 }), [row('points', 0.025, 'points'), row('calls', 10, 'calls')])
  assert.deepEqual(discoverMetrics({ data: { currency: 'HKD', remaining_balance: -1.43 } }), [row('balance', -1.43, 'HKD')])
  assert.deepEqual(discoverMetrics({ currency: 'USD', quota: { remaining: 7, used: 3, total: 10 } }),
    [row('remaining', 7, 'quota'), row('used', 3, 'quota'), row('total', 10, 'quota')])
  assert.deepEqual(discoverMetrics({ currency: 'USD', quota: { unit: 'tokens', remaining: 7 }, used_quota: { value: 13 } }),
    [row('remaining', 7, 'tokens'), row('used', 13, 'quota')])
  assert.deepEqual(discoverMetrics({ currency: 'CNY', unit: 'USD', balance: 1 }), [])
})

test('货币字典限余额容器，同一单位的多个别名冲突时保留其它明确值', () => {
  const amounts = { USD: 12, CNY: { amount: 5 }, exchange_rate: 6.5, id: 2048 }
  assert.deepEqual(discoverMetrics({ balances: amounts }), [row('balance', 12, 'USD'), row('balance', 5, 'CNY')])
  assert.deepEqual(discoverMetrics({ data: amounts, rates: amounts }), [])
  assert.deepEqual(discoverMetrics({ currency: 'USD', balance: 5, total_balance: 9, gift_balance: 0 }), [row('gift', 0, 'USD')])
  assert.deepEqual(discoverMetrics({ currency: 'USD', balance: 9, total_balance: 9 }), [row('balance', 9, 'USD')])
  assert.deepEqual(discoverMetrics({ balances: { USD: { currency: 'CNY', amount: 5 } } }), [])
})

test('只接受明确的 ISO 币种后缀，冲突和缩放单位不展示为基础货币，保留无关用量', () => {
  assert.deepEqual(discoverMetrics({ data: { balance_usd: '4.00', balanceCNY: 3, monthlyCostEur: '2', authUSD: 5 } }),
    [row('balance', 4, 'USD'), row('balance', 3, 'CNY'), row('monthCost', 2, 'EUR')])
  for (const fields of [
    { currency: 'CNY', balance_usd: 1234 },
    { currency: 'USD', unit: 'cents', balance: 1234 },
    { currency: 'USD', currencyUnit: 'micros', balance: 1234 },
    { currency: 'CNY', balance_unit: '分', balance: 1234 },
    { currency: 'USD', balance_micros: 1234, balance_usd_cents: 1234 },
    { unit: 'USD_MICROS', balance: 1234 },
    { currency: 'USD', service: { unit: 'calls' }, remaining_amount: 1234 },
  ]) {
    assert.deepEqual(discoverMetrics({ ...fields, requests: 4 }), [row('requests', 4, 'calls')])
  }
  assert.deepEqual(discoverMetrics({ unit: '积分', remaining_amount: 3 }), [row('remaining', 3, 'points')])
  assert.deepEqual(discoverMetrics({ quota_used: 0, quota_total: 20 }), [row('used', 0, 'quota'), row('total', 20, 'quota')])
})

test('费用对象和用量计数要求有明确上下文，不把任意 amount 或 percent 当花费或已用', () => {
  const amount = { value: '1.002', currency: 'usd' }
  assert.deepEqual(discoverMetrics({ data: [{ results: [{ object: 'organization.costs.result', amount }] }] }),
    [row('cost', 1.002, 'USD')])
  assert.deepEqual(discoverMetrics({ data: [{ results: [{ amount }] }] }), [])
  assert.deepEqual(discoverMetrics({ usage: { calls: 4, tokens: 661, weekly: { percent: 56 } } }),
    [row('requests', 4, 'calls'), row('tokens', 661, 'tokens')])
  assert.deepEqual(discoverMetrics({ metrics: { last_7d_cost: 12, last_7_days_calls: 0, currency: 'CNY' } }),
    [row('cost', 12, 'CNY', '7d'), row('requests', 0, 'calls', '7d')])
  assert.deepEqual(discoverMetrics({ calls: 3, tokens: 13, percent: 1 }), [])
  assert.deepEqual(discoverMetrics({ requests: [{ body: { balance: 500 } }], auth: { balance: 301 } }), [])
  assert.deepEqual(discoverMetrics({ requests: { body: { balance: 500 }, balance: 4, value: 9 } }), [row('requests', 9, 'calls')])
})

test('分页参数不会显示为余额，Key 限额与账户分开，null 不解释为无限制', () => {
  assert.deepEqual(discoverMetrics({ currency: 'USD', page: 1, limit: 100, offset: 0, count: 99, total: 190, items: [] }), [])
  assert.deepEqual(discoverMetrics({ data: { limit: null, limit_remaining: null, usage_monthly: 0 } }), [row('monthCost', 0)])
  assert.deepEqual(discoverMetrics({ data: {
    limit: 10, limit_remaining: 4.20, limit_reset: 'weekly', usage_daily: 0.80, usage_monthly: 5.80, usage: 7.5, currency: 'USD',
  } }), [
    row('keyLimitRemaining', 4.2, 'USD'), row('monthCost', 5.8, 'USD'), row('todayCost', 0.8, 'USD'),
    row('cost', 7.5, 'USD'), row('limit', 10, 'USD'),
  ])
})

test('订阅窗口按周期保留已用和剩余，未知窗口不猜固定时长', () => {
  assert.deepEqual(discoverMetrics({ rate_limit: {
    primary_window: { limit_window_seconds: 18000, remaining_percent: 0, reset_after_seconds: 0 },
    secondary_window: { limitWindowSeconds: 604800, usedPercent: 42.125, reset_at: '2026-11-24T00:00:00Z' },
  } }), [
    row('leftPct', 0, '%', '5h'), row('resetAfter', 0, '', '5h'),
    row('usedPct', 42.125, '%', '7d'), row('resetAt', 1795478400, '', '7d'),
  ])
  assert.deepEqual(discoverMetrics({ rateLimit: {
    primaryWindow: { used_percent: 0 }, secondaryWindow: { resetAt: 1795478400123 },
  } }), [row('usedPct', 0, '%', 'primary'), row('resetAt', 1795478400, '', 'secondary')])
  assert.deepEqual(discoverMetrics({ daily: { percent: 20 }, weekly: { used_percentage: 2 }, monthly: { remaining_percentage: 88 } }),
    [row('usedPct', 2, '%', 'week'), row('leftPct', 88, '%', 'month')])
  assert.deepEqual(discoverMetrics({ usage: { leftPct: 0, usedPct: 100 }, availableFlag: false }),
    [row('leftPct', 0, '%'), row('usedPct', 100, '%'), row('availableFlag', false)])
  assert.deepEqual(discoverMetrics({ credits: { monthlyCredits: 40, monthlyCreditsGranted: 55, windowLimits: { fiveHour: { used: 1.5, cap: 3 } } } }), [
    row('remaining', 40), row('total', 55), row('used', 1.5, '', '5h'), row('limit', 3, '', '5h'),
  ])
})

test('业务错误不能把旧数值伪装为成功，普通的 false 可用性和 disabled 状态不当成接口错误', () => {
  for (const status of [
    { success: false }, { ok: false }, { ok: 'false' }, { success: 0 }, { error: 'denied' },
    { error: { code: 401, message: 'secret' } }, { errors: ['sensitive'] },
    { status: 'failure' }, { status: 'FAILED' }, { status: 'error' }, { status: 429 }, { status: 'HTTP 401 Unauthorized' },
    { code: 403 }, { code: '401' }, { code: 'INVALID_TOKEN' }, { code: '-1' }, { code: 1001 },
    { status_code: 500 }, { statusCode: '403' }, { errorCode: 1, success: true },
    { Code: 401 }, { Success: false }, { Error: { text: 'secret' } }, { ErrorCode: 1 },
  ]) {
    const body = { ...status, balance: 42, data: { cash_balance: 11 } }
    assert.equal(isBusinessFailure(body), true, JSON.stringify(status))
    assert.deepEqual(discoverMetrics(body), [])
    assert.deepEqual(discoverMetrics({ data: body }), [])
  }
  for (const v of [null, { error: null }, { error: {} }, { error: '' }, { errors: [] }, { error: 0 },
    { code: 0 }, { code: '200' }, { code: 'ok' }, { code: 1, ok: true }, { status: 'active' },
    { status: 201 }, { is_available: false }, { disabled: true }]) assert.equal(isBusinessFailure(v), false)
  for (const key of ['data', 'payload', 'result', 'response']) {
    assert.equal(isBusinessFailure({ [key]: { ok: false, balance: 42 } }), true)
    assert.equal(isBusinessFailure({ [key]: { error: { message: 'private' } } }), true)
    assert.equal(isBusinessFailure({ [key]: { status: 2, code: 'user', balance: 0 } }), false)
  }
})

test('包装层状态与钱包代号不吞掉零余额，错误码仍不能携带旧金额', () => {
  for (const key of ['data', 'payload', 'result', 'response']) {
    const ok = { [key]: { status: 2, code: 'user', balance: 0 } }
    assert.deepEqual(discoverMetrics(ok), [row('balance', 0)])
    for (const bad of [{ status: 401 }, { code: 'AUTH_FAILED' }, { code: 1001 }, { errorCode: 1 }, { statusCode: 500 }]) {
      const body = { [key]: { ...bad, balance: 11 } }
      assert.equal(isBusinessFailure(body), true)
      assert.deepEqual(discoverMetrics(body), [])
    }
  }
  assert.deepEqual(discoverMetrics({ currency: 'USD', wallets: [
    { code: 'wallet', total_balance: 5 }, { code: 'TOKEN_EXPIRED', total_balance: 42 },
  ] }), [row('balance', 5, 'USD', 'item1')])
})

test('只检查固定财务分支，响应和缓存内的凭证、原始文本、恶意标签不会出现在结果中', () => {
  const privateFields = { balance: 124, token: 'private', password: 'private', id: 12345 }
  const envelope = {
    headers: privateFields, credentials: privateFields, user: privateFields, logs: privateFields,
    auth: privateFields, api_key: privateFields, profile: privateFields, 'data.balance': 50, toString: privateFields,
    extra_keys: { currency: 'private', cost: 123 }, label: 'private', unknownNumber: 4521, phone: 133333,
    data: { secret: 'private', token: '12345', email: 'private', uid: 8, balance: 5, currency: 'private' },
  }
  assert.deepEqual(discoverMetrics(envelope), [row('balance', 5)])
  assert.deepEqual(discoverMetrics({ access_token: 'private', expires_at: 1795478400 }), [])
  const pollution = JSON.parse('{"__proto__":{"balance":5},"constructor":{"balance":7},"prototype":{"balance":3}}')
  assert.deepEqual(discoverMetrics(pollution), [])
  const inherited = Object.create({ balance: 3, availableBalance: 2 })
  Object.defineProperty(inherited, 'cash_balance', { enumerable: true, get () { throw new Error('unsafe getter') } })
  assert.deepEqual(discoverMetrics(inherited), [])
  assert.deepEqual(normalizeMetrics([{ ...row('balance', 5, 'USD'), label: 'private', secret: 'private', name: '<script>' }]),
    [row('balance', 5, 'USD')])
})

test('标准化缓存严格限制类型、标签、单位、分组和数量', () => {
  const inputs = [
    row('unknown', 42), row('constructor', 42), row('availableFlag', 1),
    row('balance', '1'), row('calls', 1, 'USD'), row('usedPct', 0, 'USD'), row('balance', 1, '%'),
    row('expiresAt', 1795478400, 'USD'), row('balance', 5, 'PRIVATE'), row('quota', 2, 'quota', 'item25'),
    row('cash', 1, 'USD', 'user_id_3345'), row('balance', NaN), row('balance', { leaked: 999 }),
    { key: 'availableFlag', value: false }, { key: 'requests', value: 0 }, { key: 'requests', value: 0 },
  ]
  assert.deepEqual(normalizeMetrics(inputs), [row('availableFlag', false), row('requests', 0, 'calls')])
  assert.deepEqual(normalizeMetrics({}), [])
  assert.deepEqual(normalizeMetrics(undefined), [])
  assert.equal(normalizeMetrics(Array.from({ length: 100 }, (_, i) => row('balance', 12, 'USD', 'item' + (i + 1)))).length, 24)
})

test('数值仅接受有限的十进制，区分空值、过小下溢和真实零，次数与 Token 要求非负整数', () => {
  for (const [raw, expected] of [[-0, 0], ['-0.00', 0], ['  -1.025 ', -1.025], ['.25', 0.25], ['1.5e-3', 0.0015], ['0E-900', 0]]) {
    assert.equal(decimal(raw), expected)
  }
  for (const raw of [true, false, null, [], {}, '  ', '0x10', '0b111', '1,000', '0.1 USD', 'Infinity', 1 / 0,
    '1e900', '1e-900', '9'.repeat(100), NaN, 1.0e17]) assert.equal(decimal(raw), null)
  assert.deepEqual(discoverMetrics({ request_count: 0.1, input_tokens: -1, remaining_percent: NaN, used_percent: 202, reset_after_seconds: -3 }), [])
  assert.deepEqual(discoverMetrics({ balance: '-0.002', gift_balance: false, remaining_percent: 0.0001 }),
    [row('balance', -0.002), row('leftPct', 0.0001, '%')])
})

test('绝对时间按秒返回，毫秒和带时区的 ISO 时间规范化，拒绝无效日历值', () => {
  for (const input of [1795478400, 1795478400123, '1795478400', '2026-11-24T00:00:00Z', '2026-11-24T08:00:00+08:00',
    '2026-11-24T00:00:00.998Z']) assert.equal(timestamp(input), 1795478400)
  for (const input of [0, -1, 42, '', true, '2026-11-24', '2026-11-24T00:00:00', '2026-02-29T00:00:00Z', '2026-02-31T12:00:00Z',
    '2026-01-01T25:00:00Z', 'not a date', 9000000000000000]) assert.equal(timestamp(input), null)
  assert.deepEqual(discoverMetrics({ subscriptions: [{ subscription: { end_time: '2026-11-24T00:00:00Z', amount_used: 1, amount_total: 10 } }] }),
    [row('used', 1), row('total', 10), row('expiresAt', 1795478400)])
})

test('组、深度、键数、输出数量与恶意循环受限，不修改输入', () => {
  const source = Object.freeze({ data: Object.freeze({ balance: '1.50', currency: 'CNY' }) })
  assert.deepEqual(discoverMetrics(source), [row('balance', 1.50, 'CNY')])
  const cyclic = { balance: 5, data: null }
  cyclic.data = cyclic
  assert.deepEqual(discoverMetrics(cyclic), [row('balance', 5)])
  const nested = Array.from({ length: 1000 }).reduce(data => ({ data }), { balance: 99 })
  assert.deepEqual(discoverMetrics(nested), [])
  const many = { items: Array.from({ length: 3000 }, (_, i) => ({ balance: i })) }
  const found = discoverMetrics(many)
  assert.equal(found.length, 24)
  assert.deepEqual(found[23], row('balance', 23, '', 'item24'))
  assert.deepEqual(normalizeMetrics(found), found)
  assert.deepEqual(discoverMetrics({ data: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['field_' + i, i])) }), [])
  assert.deepEqual(discoverMetrics({ cashBalance: 1, cash_balance: 2 }), [])
  assert.deepEqual(discoverMetrics({ cashBalance: 1, cash_balance: 1 }), [row('cash', 1)])
})

test('标题来自固定字典且双语可用，未知键一律不透传', () => {
  for (const key of ['balance', 'available', 'cash', 'topped', 'gift', 'voucher', 'frozen', 'credit', 'quota', 'remaining',
    'keyLimitRemaining', 'limit', 'points', 'calls', 'used', 'total', 'todayCost', 'weekCost', 'monthCost', 'cost',
    'requests', 'tokens', 'inputTokens', 'outputTokens', 'leftPct', 'usedPct', 'resetAt', 'expiresAt', 'resetAfter', 'availableFlag']) {
    assert.ok(metricLabel(key))
    assert.notEqual(metricLabel(key, 'en-US'), metricLabel(key, 'zh-CN'))
    assert.equal(metricLabel(key, 'en_US'), metricLabel(key, 'EN'))
  }
  for (const key of ['constructor', '__proto__', 'unknown', null, {}, '<script>']) assert.equal(metricLabel(key), '')
})

test('自动识别使用和手工币种相同的代码表，遇到有歧义的单个符号不猜汇率', () => {
  for (const currency of ['TWD', 'SGD', 'KRW', 'INR', 'CAD', 'AUD', 'CHF', 'RUB', 'BRL']) {
    assert.deepEqual(discoverMetrics({ currency, spendable_balance: 0 }), [row('available', 0, currency)])
  }
  assert.deepEqual(discoverMetrics({ currency: 'JP¥', credit_balance: 12 }), [row('remaining', 12, 'JPY')])
  assert.deepEqual(discoverMetrics({ currency: '¥', balance: 12 }), [row('balance', 12)])
})
