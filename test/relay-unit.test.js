import assert from 'node:assert/strict'
import test from 'node:test'
import { scaledAmount } from '../lib/format.js'
import { unitFromStatus } from '../lib/relay-unit.js'

const raw = { divisor: 1, multiplier: 1, symbol: '', decimals: 0 }
const usd = { divisor: 250000, multiplier: 1, symbol: '$', decimals: 2 }
const legacy = { display_in_currency: true, quota_per_unit: 250000 }
const current = {
  ...legacy, quota_display_type: 'USD', usd_exchange_rate: 7.25,
  custom_currency_exchange_rate: 5, custom_currency_symbol: '🍪',
}

test('New API 的裸状态和 data 包装使用站点真实除数，按声明选取对应的汇率', () => {
  for (const [type, multiplier, symbol] of [['USD', 1, '$'], ['CNY', 7.25, '¥'], ['CUSTOM', 5, '🍪']]) {
    const data = Object.freeze({ ...current, quota_display_type: type })
    for (const input of [data, { data }, { success: true, message: '', data }]) {
      const unit = unitFromStatus(input)
      assert.deepEqual(unit, { divisor: 250000, multiplier, symbol, decimals: 2 })
      assert.equal(scaledAmount(unit, 250000), multiplier)
      assert.equal(scaledAmount(unit, -500000), -2 * multiplier)
      assert.equal(scaledAmount(unit, 0), 0)
    }
  }
})

test('New API 明确给出单位时允许省略旧版开关，数值可为严格十进制字符串', () => {
  assert.deepEqual(unitFromStatus({ quota_display_type: ' usd ', quota_per_unit: '2.5e5' }), usd)
  assert.deepEqual(unitFromStatus({ data: {
    quota_display_type: ' cny ', quota_per_unit: ' 1234.5 ', usd_exchange_rate: '7.13',
  } }), { divisor: 1234.5, multiplier: 7.13, symbol: '¥', decimals: 2 })
  assert.deepEqual(unitFromStatus({ ...current, display_type: 'usd' }), usd)
})

test('TOKENS 直接返回无符号原始配额，不按美元、人民币或自定义比例折算', () => {
  for (const data of [
    { quota_display_type: 'TOKENS' },
    { ...current, quota_display_type: 'TOKENS', display_in_currency: false },
    { quota_display_type: 'tokens', display_in_currency: false, quota_per_unit: 0 },
  ]) {
    const unit = unitFromStatus({ data })
    assert.deepEqual(unit, raw)
    assert.equal(scaledAmount(unit, 250000), 250000)
  }
})

test('可信旧版 One API 和 One Hub 的显示开关与除数共同决定折算，付费价格不是汇率', () => {
  assert.deepEqual(unitFromStatus({ success: true, data: legacy }), usd)
  assert.deepEqual(unitFromStatus({ ...legacy, PaymentUSDRate: 7, top_up_link: 'never-expose' }), usd)
  assert.deepEqual(unitFromStatus({ ...legacy, display_in_currency: false }), raw)
  for (const data of [{ quota_per_unit: 250000 }, { display_in_currency: true }, { display_in_currency: false }]) {
    assert.equal(unitFromStatus(data), null)
  }
})

test('New API v0.9.0 的旧版开关不因同时存在 usd_exchange_rate 而改为人民币', () => {
  const data = { ...legacy, usd_exchange_rate: 7.1, price: 5 }
  assert.deepEqual(unitFromStatus({ success: true, data }), usd)
  assert.deepEqual(unitFromStatus({ ...data, display_in_currency: false }), raw)
  assert.equal(unitFromStatus({ quota_per_unit: 250000, usd_exchange_rate: 7.1 }), null)
})

test('冲突、未知或损坏的单位字段一律不换算，不回落到美元、原始数字或固定 500000', () => {
  for (const override of [
    { quota_display_type: 'TOKENS' }, { display_in_currency: false },
    { quota_display_type: 'CNY', display_in_currency: false },
    { quota_display_type: 'CUSTOM', display_in_currency: false },
    { quota_display_type: 'EUR' }, { quota_display_type: 'CREDIT', display_in_currency: false },
    { quota_display_type: '' }, { quota_display_type: null }, { quota_display_type: 1 },
    { display_type: 'CNY' }, { display_type: null },
    { display_in_currency: null }, { display_in_currency: 0 }, { display_in_currency: 'false' },
    { display_in_currency: 'true' }, { display_in_currency: 1 },
  ]) {
    assert.equal(unitFromStatus({ data: { ...current, ...override } }), null)
  }
  for (const type of ['USD', 'CNY', 'CUSTOM']) {
    assert.equal(unitFromStatus({ quota_display_type: type, display_in_currency: true,
      usd_exchange_rate: 7, custom_currency_exchange_rate: 10 }), null)
  }
  for (const other of [{ currency: 'CNY' }, { display_type: 'USD' }, { quotaDisplayType: 'CNY' }, { unit: 'tokens' },
    { custom_currency_symbol: '€' }, { custom_currency_exchange_rate: 5 }]) {
    assert.equal(unitFromStatus({ ...legacy, ...other }), null)
  }
})

test('缺失、负数、布尔值、非十进制以及算术溢出都不能充当除数或汇率', () => {
  for (const value of [null, undefined, true, false, 0, -1, Infinity, NaN, '', '   ', '0x10', '1,000',
    '1.5x', '1e999', '1e-999', Number.MAX_SAFE_INTEGER + 1, {}, []]) {
    assert.equal(unitFromStatus({ ...current, quota_per_unit: value }), null)
    assert.equal(unitFromStatus({ ...legacy, quota_per_unit: value }), null)
    assert.equal(unitFromStatus({ ...current, quota_display_type: 'CNY', usd_exchange_rate: value }), null)
    assert.equal(unitFromStatus({ ...current, quota_display_type: 'CUSTOM', custom_currency_exchange_rate: value }), null)
  }
  assert.equal(unitFromStatus({ ...legacy, quota_per_unit: Number.MIN_VALUE }), null)
  assert.equal(unitFromStatus({ ...current, quota_display_type: 'CNY', usd_exchange_rate: Number.MIN_VALUE }), null)
})

test('CUSTOM 只输出安全短符号和换算字段，缺失或疑似凭据的符号使用通用货币符号', () => {
  const custom = { ...current, quota_display_type: 'CUSTOM', username: 'private', token: 'private' }
  for (const symbol of ['€', 'HK$', '🍪', '🪙', '积分', '站点币', 'Credits', 'CHF']) {
    const unit = unitFromStatus({ ...custom, custom_currency_symbol: symbol })
    assert.deepEqual(unit, { divisor: 250000, multiplier: 5, symbol, decimals: 2 })
  }
  for (const symbol of [undefined, null, '', [], {}, 'x'.repeat(500), 'sk-mock', 'private', 'uid123',
    'a@b.c', '¥\n$', '\u202eUSD', '$<b>', '%', 'https://example.test/']) {
    const unit = unitFromStatus({ ...custom, custom_currency_symbol: symbol })
    assert.deepEqual(unit, { divisor: 250000, multiplier: 5, symbol: '¤', decimals: 2 })
  }
})

test('HTTP 200 业务失败、反代空壳、跨层拼接和其他余额协议都不是有效状态', () => {
  for (const payload of [
    undefined, null, false, [], 0, '<html>login</html>', {}, { data: [] }, { data: null },
    { data: true }, { ...current, data: {} }, { quota_per_unit: 100, data: current },
    { quota_display_type: 'USD', data: legacy }, { data: { display_in_currency: true }, quota_per_unit: 1 },
    { data: { object: 'token_usage', total_granted: 30, total_available: 20, total_used: 10 } },
    { data: { quota: 500000, used_quota: 1200, request_count: 10 } },
    { object: 'list', total_usage: 517 }, { mode: 'unrestricted', balance: 51.7, unit: 'USD' },
  ]) assert.equal(unitFromStatus(payload), null)
  for (const bad of [{ success: false }, { success: 'failure' }, { ok: null }, { ok: 'false' }, { code: 401 }, { code: false },
    { status: 'failed' }, { error: { message: 'private' } }, { errors: ['private'] }]) {
    assert.equal(unitFromStatus({ ...bad, data: current }), null)
    assert.equal(unitFromStatus({ data: { ...current, ...bad } }), null)
  }
})

test('只接收同层自身字段，不能从原型链和取值器补出缺失除数，也不修改源对象', () => {
  const data = Object.create({ quota_per_unit: 250000 })
  data.quota_display_type = 'USD'
  assert.equal(unitFromStatus({ data }), null)
  Object.defineProperty(data, 'quota_per_unit', { get () { throw new Error('getter should not be called') } })
  assert.equal(unitFromStatus({ data }), null)
  assert.deepEqual(unitFromStatus(Object.assign(Object.create(null), current)), usd)
  const first = unitFromStatus(Object.freeze({ ...current }))
  first.multiplier = 100
  assert.deepEqual(unitFromStatus(current), usd)
})
