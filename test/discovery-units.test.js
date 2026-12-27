import test from 'node:test'
import assert from 'node:assert/strict'
import { decimal, discoverMetrics, isBusinessFailure, metricLabel, normalizeMetrics, unitOf } from '../lib/discovery.js'

const row = (key, value, unit = '', group = '') => ({ key, value, unit, group })

test('十进制数忽略无意义的零，拒绝舍入后才像有效整数或另一笔金额的输入', () => {
  for (const [raw, number] of [
    ['-000.000', 0], ['+007.12000', 7.12], ['-0.000000000000000001', -1e-18],
    ['9007199254740991.00', Number.MAX_SAFE_INTEGER], ['-.0012500E+3', -1.25], ['1e-27', 1e-27],
  ]) assert.equal(decimal(raw), number)
  for (const raw of ['9007199254740991.1', '999999999999999.99', '1.0000000000000001', '0.1000000000000000000002',
    '1e-999', '01.02 GBP', '0x002', '1_000', {}, true, 9007199254740992]) assert.equal(decimal(raw), null)
  assert.deepEqual(discoverMetrics({ balance: '-1e-13', requests: '1.0000000000000001', tokens_used: -1 }),
    [row('balance', -1e-13)])
})

test('单位表不从裸符号猜币种，明确单位与缩放单位分开', () => {
  for (const [raw, unit] of [
    [' CN¥ ', 'CNY'], ['JP¥', 'JPY'], ['us$', 'USD'], ['HK$', 'HKD'], ['NT$', 'TWD'], ['RMB', 'CNY'],
    ['港币', 'HKD'], ['美元', 'USD'], ['人民币元', 'CNY'], ['积分', 'points'], ['Credits', 'points'],
    ['pts', 'points'], ['调用次数', 'calls'], ['Requests', 'calls'], ['Token', 'tokens'], ['百分比', '%'],
  ]) assert.equal(unitOf(raw), unit)
  for (const raw of ['$', '¥', '￥', 'unknown', 'private', null, [], {}]) assert.equal(unitOf(raw), '')
  for (const raw of ['分', '美分', 'cents', 'usd_cents', 'micros', 'milliUSD', 'µUSD', 'minor units', '¢']) {
    assert.equal(unitOf(raw), null, raw)
  }
})

test('credits_balance 是额度，只有明确声明积分时才显示积分，授信总额单列', () => {
  assert.deepEqual(discoverMetrics({ credits_balance: 0 }), [row('remaining', 0)])
  assert.deepEqual(discoverMetrics({ currency: 'usd', creditsBalance: '30.005', available_credit: 14, credit_limit: 60 }),
    [row('remaining', 30.005, 'USD'), row('credit', 14, 'USD'), row('creditLimit', 60, 'USD')])
  assert.deepEqual(discoverMetrics({ service: { unit: 'credits' }, credits_balance: -1.25, credit_limit: 100 }),
    [row('remaining', -1.25, 'points')])
  assert.deepEqual(discoverMetrics({ quota: { unit: 'tokens', value: 23 }, remaining_tokens: 0, points_used: 12.125 }),
    [row('remaining', 23, 'tokens'), row('tokensLeft', 0, 'tokens'), row('used', 12.125, 'points')])
})

test('明确的发放、使用和剩余额度逐项保留，缺少的值不相减补算', () => {
  assert.deepEqual(discoverMetrics({ total_available: '0', total_used: '23.4', total_granted: '23.4', currency: 'USD' }),
    [row('remaining', 0, 'USD'), row('used', 23.4, 'USD'), row('granted', 23.4, 'USD')])
  assert.deepEqual(discoverMetrics({ total_granted: 2000, total_used: 120 }), [row('used', 120), row('granted', 2000)])
  assert.deepEqual(discoverMetrics({ object: 'credit_summary', total_available: -0.2 }), [row('remaining', -0.2)])
  assert.deepEqual(discoverMetrics({ total_available: 56, credit_available: 52 }), [row('credit', 52)])
  assert.deepEqual(discoverMetrics({ total: 6, cap: 50, count: 21, limit: 100, currency: 'GBP' }), [])
})

test('钱包金额盒与中文分项保留各自单位和零值，不重算或合并', () => {
  assert.deepEqual(discoverMetrics({ result: { wallet: {
    currency: { code: 'USD' }, balance: { amount: { value: '2.75' } }, available: { amount: '0.00' },
    bonus: { amount: 0.75 }, recharge: 2, frozen: 0,
  } } }), [
    row('available', 0, 'USD'), row('balance', 2.75, 'USD'), row('topped', 2, 'USD'),
    row('gift', 0.75, 'USD'), row('frozen', 0, 'USD'),
  ])
  assert.deepEqual(discoverMetrics({ 数据: { 钱包: {
    币种: '人民币', 总额: '28.8', 充值: 24, 赠送: 4, 代金券余额: 0.8,
    冻结金额: 0, 今日消费: -1.05, 调用次数: 21, 剩余积分: 5,
  } } }), [
    row('balance', 28.8, 'CNY'), row('points', 5, 'points'), row('topped', 24, 'CNY'),
    row('gift', 4, 'CNY'), row('voucher', 0.8, 'CNY'), row('todayCost', -1.05, 'CNY'),
    row('requests', 21, 'calls'), row('frozen', 0, 'CNY'),
  ])
  assert.deepEqual(discoverMetrics({ balance: { currency: 'CNY', amount: { value: 12, currency: 'USD' } } }), [])
})

test('余额与花费可分别声明单位，拒绝冲突单位、缩放和金额/次数错配', () => {
  assert.deepEqual(discoverMetrics({ balance: 1.05, balanceUnit: 'CNY', month_cost: 2, costUnit: 'USD' }),
    [row('balance', 1.05, 'CNY'), row('monthCost', 2, 'USD')])
  assert.deepEqual(discoverMetrics({ balance: 1.05, currency: 'CNY', cost: 215, costUnit: 'cents', request_count: 4 }),
    [row('balance', 1.05, 'CNY'), row('requests', 4, 'calls')])
  for (const payload of [
    { balance: 5, balance_scale: 100 }, { balance: 5, currency: 'USD', multiplier: 0.000001 },
    { balance: 5, currency: { code: 'USD', unit: 'cents' } }, { balance: 5, is_cents: true },
    { balance: 5, unit: 'USD', balance_currency: 'JPY' }, { cost: 5, unit: 'tokens' },
    { cash_balance: 5, unit: 'calls' }, { credit_limit: 5, unit: 'points' },
    { request_count: { value: 12, currency: 'CNY' } }, { remainingTokens: { value: 19, unit: 'calls' } },
  ]) assert.deepEqual(discoverMetrics(payload), [], JSON.stringify(payload))
})

test('输入输出 Token 细分只允许固定计数，拒绝隐藏在用量详情中的余额和凭据', () => {
  const usage = {
    input_tokens: 120, completion_tokens: 70, total_tokens: 190,
    prompt_tokens_details: { cached_tokens: 98, balance: 999999, body: { cost: 999999 } },
    completion_tokens_details: { reasoning_tokens: 55, amount: 999999, token: 'private' },
  }
  assert.deepEqual(discoverMetrics({ usage }), [
    row('tokens', 190, 'tokens'), row('inputTokens', 120, 'tokens'), row('outputTokens', 70, 'tokens'),
    row('cachedTokens', 98, 'tokens'), row('reasoningTokens', 55, 'tokens'),
  ])
  assert.deepEqual(discoverMetrics({ api_key: 'private', expiresAt: { value: 1795478400 }, total_tokens: 0 }),
    [row('tokens', 0, 'tokens')])
})

test('频率限制与账户币种、密钥消费限额分离，数组按明确窗口分组', () => {
  assert.deepEqual(discoverMetrics({ currency: 'CNY', balance: 7, rate_limits: [
    { type: 'requests', window: '5h', limit: 100, remaining: 0, reset_after_seconds: 0 },
    { resource: 'tokens', window_seconds: 604800, limit: 2030, limit_remaining: 20 },
  ] }), [
    row('balance', 7, 'CNY'), row('remaining', 0, 'calls', '5h'), row('total', 100, 'calls', '5h'),
    row('resetAfter', 0, '', '5h'), row('remaining', 20, 'tokens', '7d'), row('total', 2030, 'tokens', '7d'),
  ])
  assert.deepEqual(discoverMetrics({ currency: 'USD', rate_limit: { requests: { limit: 10, limit_remaining: 3 } } }),
    [row('remaining', 3, 'calls'), row('total', 10, 'calls')])
  assert.deepEqual(discoverMetrics({ unit: 'requests', limit: 10, limit_remaining: 2 }),
    [row('remaining', 2, 'calls'), row('total', 10, 'calls')])
  assert.deepEqual(discoverMetrics({ rate_limit: { remaining: 1, limit: 4, available: false } }),
    [row('remaining', 1), row('total', 4)])
})

test('重复周期保留各自序号，未知周期不猜，拒绝把其他项的重置时间挪过来', () => {
  const windows = [
    { period: 'weekly', used_pct: 20, resets_at: 1795478400 },
    { period: 'weekly', remaining_percentage: 77, reset_after_seconds: 1024 },
    { period: 'private-service', used_percent: 65 },
    { window_seconds: 2592000, remaining_pct: 0 },
  ]
  assert.deepEqual(discoverMetrics({ windows }), [
    row('usedPct', 20, '%', 'item1'), row('resetAt', 1795478400, '', 'item1'),
    row('leftPct', 77, '%', 'item2'), row('resetAfter', 1024, '', 'item2'),
    row('usedPct', 65, '%', 'item3'), row('leftPct', 0, '%', '30d'),
  ])
})

test('优先显示真实账户余额，统计字段再多也不会挤掉后面的余额', () => {
  const data = {
    key_limit_remaining: 10,
    windows: Array.from({ length: 12 }, (_, i) => ({ remaining: i, used_pct: 0, reset_after_seconds: 20 })),
    wallets: [{ balance: 2.3, currency: 'USD' }, { balance: 7, currency: 'EUR' }],
  }
  const found = discoverMetrics(data)
  assert.equal(found.length, 24)
  assert.deepEqual(found.slice(0, 2), [row('balance', 2.3, 'USD', 'item13'), row('balance', 7, 'EUR', 'item14')])
  assert.deepEqual(normalizeMetrics(found), found)
})

test('状态 false 与五位业务码不按成功处理，普通可用性为 false 仍显示', () => {
  for (const status of [{ code: false }, { status: false }, { Code: false }, { Status: 'false' }, { code: 20000, status: true }]) {
    const json = { ...status, data: { balance: 100 } }
    assert.equal(isBusinessFailure(json), true)
    assert.deepEqual(discoverMetrics(json), [])
  }
  assert.deepEqual(discoverMetrics({ is_available: false, balance: 0 }), [row('balance', 0), row('availableFlag', false)])
})

test('按源字段去重，手工映射与数组路径不触发访问器', () => {
  const data = { wallets: [{ balance: 5, gift_balance: 5 }, { balance: 5 }] }
  Object.defineProperty(data, 'account', { enumerable: true, get () { throw new Error('unexpected getter') } })
  assert.deepEqual(discoverMetrics({ data }, ['$.data.wallets[0].balance', 'data.account.balance']),
    [row('balance', 5, '', 'item2'), row('gift', 5, '', 'item1')])
})

test('协议专用键只允许已登记的值、单位和分组，缓存冲突行不择一显示', () => {
  const valid = [
    row('spent', 0.25, 'USD', 'today'), row('keyLimit', 3, 'quota', 'key'), row('walletTotal', 1.25, 'USD', 'account'),
    row('budget', 20, 'CNY', 'total'), row('estimatedCost', 2.5, 'CNY', '1d'), row('tokensLeft', 200, 'tokens', '30d'),
    row('used', 1.5, 'points', 'plan'), row('used', 2, 'USD', 'paygo'), row('remaining', 4.2, 'USD', 'effective'),
    row('used', 0, 'USD', 'byok'), row('cacheWriteTokens', 308, 'tokens'), row('includingCredit', 26, 'CNY'), row('otherBalance', 0.5, 'CNY'),
  ]
  assert.deepEqual(normalizeMetrics(valid), valid)
  for (const key of [...valid.map(value => value.key), 'cachedTokens', 'reasoningTokens', 'creditLimit', 'granted']) {
    assert.ok(metricLabel(key, 'zh'))
    assert.ok(metricLabel(key, 'en'))
    assert.notEqual(metricLabel(key, 'zh'), metricLabel(key, 'en'))
  }
  assert.deepEqual(normalizeMetrics([
    row('balance', 2, 'CNY'), row('balance', 3, 'CNY'), row('cacheWriteTokens', 3, 'USD'),
    row('creditLimit', 1, 'tokens'), row('includingCredit', 1, 'calls'), row('otherBalance', 1, 'tokens'),
    row('tokensLeft', -1, 'tokens'), row('budget', 5, 'USD', 'billing-id-private'),
  ]), [])
  assert.deepEqual(discoverMetrics({ spent: 35, keyLimitUnrecognized: 9, walletTotal: 8, budget: 8, otherBalance: 5 }), [])
})
