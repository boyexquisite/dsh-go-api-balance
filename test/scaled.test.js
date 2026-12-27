import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeMetrics } from '../lib/discovery.js'
import { scaledMetrics } from '../lib/scaled.js'

const row = (key, value, unit, group = '') => ({ key, value, unit, group })
const rejected = { metrics: [], incomplete: true }

test('缩放金额能从字段名、单位或币种组合确认，支持大小写和常见包装', () => {
  for (const payload of [
    { balance_usd_cents: '123' }, { balanceCentsUSD: 123 }, { balance_cents: 123, currency_code: 'USD' },
    { balance: 123, unit: 'cents', currency: '美元' }, { balance: 123, unit: 'USD_CENTS' },
    { balance: 123, balance_unit: 'cents', balance_currency: 'USD' }, { balance: 123, currency: 'USD', is_cents: true },
    { currency: 'USD', balanceInCents: 123 }, { balance: 123, unit: '美分' },
  ]) {
    assert.deepEqual(scaledMetrics({ data: { wallet: payload } }), { metrics: [row('balance', 1.23, 'USD')] }, JSON.stringify(payload))
  }
})

test('微单位、千分之一和科学计数法保持账务精度，保留零和负数', () => {
  assert.deepEqual(scaledMetrics({
    balanceMicros: '1234567890', cash_balance_micros: 0, gift_balance_micros: '-1', currency: 'EUR',
    daily_cost_micros: '9.7e-8',
  }), { metrics: [
    row('balance', 1234.56789, 'EUR'), row('cash', 0, 'EUR'), row('gift', -0.000001, 'EUR'),
    row('todayCost', 9.7e-14, 'EUR'),
  ] })
  for (const unit of ['USD_MICROS', 'microUSD', 'USD-micro', 'micros_usd', 'µUSD']) {
    assert.deepEqual(scaledMetrics({ balance: -25, unit }), { metrics: [row('balance', -0.000025, 'USD')] })
  }
  assert.deepEqual(scaledMetrics({ unit: 'milliusd', monthlyCost: '43210' }), { metrics: [row('monthCost', 43.21, 'USD')] })
  assert.deepEqual(scaledMetrics({ currency: 'USD', in_micros: true, balance: '-0.00' }), { metrics: [row('balance', 0, 'USD')] })
})

test('中文元、美分、人民币分与裸分分别处理，字段名不决定币种', () => {
  assert.deepEqual(scaledMetrics({ 数据: { 钱包: { '账户余额（元）': '18.5', '现金余额(人民币分)': 1550 } } }),
    { metrics: [row('balance', 18.5, 'CNY'), row('cash', 15.5, 'CNY')] })
  assert.deepEqual(scaledMetrics({ 余额: 0, 单位: '元' }), { metrics: [row('balance', 0, 'CNY')] })
  assert.deepEqual(scaledMetrics({ 币种: '人民币', '余额（分）': '1' }), { metrics: [row('balance', 0.01, 'CNY')] })
  assert.deepEqual(scaledMetrics({ 币种: 'CNY', 单位: '分', 余额: 8 }), { metrics: [row('balance', 0.08, 'CNY')] })
  for (const json of [{ '余额（分）': 120 }, { 余额: 120, 单位: '分' }, { 余额: 120, 单位: '分', 币种: 'USD' }]) {
    assert.deepEqual(scaledMetrics(json), rejected)
  }
})

test('金额盒的金额、币种和单位可以分层声明，不重复换算', () => {
  for (const json of [
    { balance: { value: 123, unit: 'cents', currency: 'USD' } },
    { currency: 'USD', balance: { amount: 123, unit: 'cents' } },
    { balance: { amount: { value: 123, unit: 'cents' }, currency: 'USD' } },
    { balance: { amountCents: 123, currency: 'USD' } },
    { balanceUnit: 'cents', balance: { currency: 'USD', value: 123 } },
    { balance_usd_cents: { value: 123, unit: 'USD_CENTS' } },
    { data: { currency: 'USD', unit: 'cents', balance_cents: 123 } },
  ]) assert.deepEqual(scaledMetrics(json), { metrics: [row('balance', 1.23, 'USD')] }, JSON.stringify(json))
})

test('钱包数组允许金额简写，币种对象只读取明确声明，普通分页总数不当作余额', () => {
  const wallets = [
    { amount: 123, unit: 'cents', currency: { code: 'USD' } },
    { value: 800, currency: { code: 'EUR', unit: 'micros' } },
    { unit: 'cents', currency: 'CNY', total: 1100, gift: 100, available: 700 },
  ]
  assert.deepEqual(scaledMetrics({ wallets }), { metrics: [
    row('available', 7, 'CNY', 'item3'), row('balance', 1.23, 'USD', 'item1'),
    row('balance', 0.0008, 'EUR', 'item2'), row('balance', 11, 'CNY', 'item3'), row('gift', 1, 'CNY', 'item3'),
  ] })
  assert.deepEqual(scaledMetrics({ unit: 'USD_CENTS', amount: 123, wallet: { page: 1, total: 15 } }), { metrics: [] })
  assert.deepEqual(scaledMetrics({ currency: 'USD', symbol: '€', balance_cents: 2 }), rejected)
  assert.deepEqual(scaledMetrics({ currency: { code: 'USD', multiplier: 0.01 }, balance_cents: 2 }), rejected)
})

test('积分只按明示比例转换，次数和 Token 永远不换算为货币', () => {
  assert.deepEqual(scaledMetrics({ remaining_points_micros: '1500', used_points_millis: 221 }),
    { metrics: [row('points', 0.0015, 'points'), row('used', 0.221, 'points')] })
  assert.deepEqual(scaledMetrics({ service: { unit: 'credits' }, remaining_amount_micros: 2250 }),
    { metrics: [row('remaining', 0.00225, 'points')] })
  assert.deepEqual(scaledMetrics({ unit: 'microcredits', credits_balance: 2100 }),
    { metrics: [row('remaining', 0.0021, 'points')] })
  assert.deepEqual(scaledMetrics({ currency: 'USD', total_tokens_micros: 12, calls_cents: 4, request_count_cents: 1 }),
    { metrics: [] })
  for (const json of [
    { balance_micros: 5, unit: 'tokens' }, { balance_micros: 5, unit: 'calls' },
    { points_cents: 5 }, { points_usd_micros: 5 }, { cash_balance_micros: 2, unit: 'points' },
  ]) assert.deepEqual(scaledMetrics(json), rejected, JSON.stringify(json))
})

test('无明确币种、零小数位货币和互相矛盾的声明拒绝缩放，不影响其他有效金额', () => {
  for (const json of [
    { balance_cents: 100 }, { unit: 'micros', balance: 100 }, { currency: '$', balance_cents: 100 },
    { currency: 'JPY', balance_cents: 100 }, { balance_krw_cents: 100 },
    { currency: 'CNY', balance_usd_cents: 100 }, { currency: 'USD', currencyCode: 'EUR', balance_cents: 100 },
    { unit: 'cents', balance_usd_micros: 100 }, { currency: 'USD', is_micros: true, balance_cents: 100 },
    { unit: 'USD_MICROS', balance: 100, multiplier: 0.000001 }, { balance_usd_cents: 100, balance_scale: 100 },
    { balance: { value: 99, currency: 'USD', unit: 'cents', divisor: 100 } },
    { currency: 'USD', balance_cents: 111, balanceCents: 123 },
    { balance_usd_cents: 111, totalBalanceUSDCents: 123 },
  ]) assert.deepEqual(scaledMetrics(json), rejected, JSON.stringify(json))
  assert.deepEqual(scaledMetrics({ balance_cents: 20, cash_balance_usd_cents: 4 }),
    { metrics: [row('cash', 0.04, 'USD')], incomplete: true })
})

test('输入、移位和缓存都拒绝不安全的数值与下溢', () => {
  for (const value of [NaN, Infinity, -Infinity, true, '0x10', '1,000', 'NaN', '1.00000000000000001',
    '9007199254740991.01', '9007199254740992', Number.MAX_SAFE_INTEGER + 1, '1e-322', Number.MIN_VALUE]) {
    assert.deepEqual(scaledMetrics({ balance_usd_micros: value }), rejected)
  }
  // 输入本身是安全整数，但移位后无法无损表示为 JS 数字。
  assert.deepEqual(scaledMetrics({ balance_usd_cents: Number.MAX_SAFE_INTEGER }), rejected)
  assert.deepEqual(scaledMetrics({ balance_usd_micros: '1000000000000' }), { metrics: [row('balance', 1000000, 'USD')] })
})

test('只提供缩放补充项，普通账务、个人资料和认证分支不产生指标', () => {
  const sensitive = { balance_usd_cents: 12345678, token: 'private', id: 67 }
  const json = {
    balance: 50, currency: 'USD', daily_cost: 1, amount: 50, unit_name: 'cents',
    api_key: sensitive, auth: sensitive, credentials: sensitive, profile: sensitive, user: sensitive,
    'data.balance_usd_cents': 12345678, account_number_usd_cents: 12345678, balance_id_cents: 12345678,
    requests: { body: sensitive }, headers: sensitive, items: [{ disabled: true, ...sensitive }],
  }
  Object.defineProperty(json, 'cash_balance_cents', { enumerable: true, get () { throw new Error('getter') } })
  assert.deepEqual(scaledMetrics(json), { metrics: [] })
  for (const failure of [{ success: false }, { code: 403 }, { error: { message: 'private' } }]) {
    assert.deepEqual(scaledMetrics({ ...failure, data: sensitive }), { metrics: [] })
  }
  assert.deepEqual(scaledMetrics(Object.create(sensitive)), { metrics: [] })
  assert.deepEqual(scaledMetrics(JSON.parse('{"__proto__":{"balance_usd_cents":1234}}')), { metrics: [] })
})

test('多钱包保留所属序号、币种及零值，过多条目安全截断，输出可通过缓存校验', () => {
  const result = scaledMetrics({ wallets: [
    { currency: 'USD', balance_cents: 0, name: 'private' },
    { currency: 'CNY', balanceMicros: 1230000, id: 'private' },
    { currency: 'JPY', balance_cents: 22 },
  ] })
  assert.deepEqual(result, {
    metrics: [row('balance', 0, 'USD', 'item1'), row('balance', 1.23, 'CNY', 'item2')],
    incomplete: true,
  })
  assert.deepEqual(normalizeMetrics(result.metrics), result.metrics)
  const many = scaledMetrics({ wallets: Array.from({ length: 3000 }, (_, i) => ({ balance_usd_cents: i })) })
  assert.equal(many.metrics.length, 24)
  assert.equal(many.incomplete, true)
  assert.deepEqual(many.metrics[23], row('balance', 0.23, 'USD', 'item24'))
  const loop = { data: null, balance_usd_cents: 130 }
  loop.data = loop
  assert.deepEqual(scaledMetrics(loop), { metrics: [row('balance', 1.3, 'USD')], incomplete: true })
})
