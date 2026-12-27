import test from 'node:test'
import assert from 'node:assert/strict'
import { automaticBilling } from '../lib/billing.js'
import { BILLING_UNITS, CURRENCY_CODES, currencyDecimals, formatMeasured } from '../lib/format.js'
import { normalizeMetrics } from '../lib/discovery.js'
import { financialSummary } from '../lib/summary.js'
import { normalizeWindows, windowReport } from '../lib/windows.js'
import { unitFromStatus } from '../lib/relay-unit.js'
import { rateMetrics } from '../lib/rate-headers.js'

const address = 'https://ledger.example.test/summary'
const at = 1798000000000
const metric = (value, unit) => ({ key: 'balance', unit, value, group: '' })
const seen = obj => automaticBilling(obj, address, [], at).metrics

test('全币种交叉回放：明示单位、数值盒、零值、微单位与小数位规则一致', () => {
  assert.ok(CURRENCY_CODES.length >= 100)
  for (const code of BILLING_UNITS) {
    const cases = [
      [{ currency: code, balance: '0.00' }, 0],
      [{ currency: code.toLowerCase(), balance: -0.125 }, -0.125],
      [{ data: { balance: { amount: '5.92', unit: code } } }, 5.92],
      [{ wallet: { currency_code: code, balance_micros: 123456 } }, 0.123456],
      [{ balance: { currency: code, unit: 'micros', value: -1000000 } }, -1],
    ]
    for (const [body, value] of cases) {
      const rows = seen(body)
      assert.deepEqual(rows, [metric(value, code)], code + ' ' + JSON.stringify(body))
      assert.deepEqual(normalizeMetrics(JSON.parse(JSON.stringify(rows))), rows)
      const amount = formatMeasured(value, code)
      assert.doesNotMatch(amount, /NaN|Infinity|undefined|—/)
      if (value < 0) assert.match(amount, /^-/)
      if (value !== 0) assert.ok(/[1-9]/.test(amount))
    }
    const cents = seen({ currency: code, balance_cents: 345 })
    assert.deepEqual(cents, currencyDecimals(code) === 2 ? [metric(3.45, code)] : [], code)
  }
})

test('同样的 250000 原始配额，按站点声明组合换算，次数与 Token 始终原样', () => {
  const used = { key: 'requests', unit: 'calls', group: '', value: 321 }
  const tokens = { key: 'tokens', unit: 'tokens', group: '', value: 454321 }
  for (const divisor of [1, 1000, 125000, 500000, 1000000, 100000000]) {
    for (const multiplier of [0.5, 1, 5, 7.2, 100]) {
      for (const display of ['CNY', 'USD', 'CUSTOM', 'TOKENS']) {
        const body = { quota_per_unit: divisor, usd_exchange_rate: multiplier, quota_display_type: display,
          custom_currency_symbol: '积分', custom_currency_exchange_rate: multiplier }
        const quotaUnit = unitFromStatus(body)
        assert.ok(quotaUnit)
        const report = automaticBilling({ data: { quota: 250000, used_quota: 0, request_count: 321, token_used: 454321, ...body } }, address)
        assert.deepEqual(report.quotaUnit, quotaUnit)
        assert.deepEqual(report.metrics.slice(-2), [used, tokens])
        assert.equal(report.lookup, false)
        const summary = financialSummary({ preset: 'auto' }, { ok: true, ...report }, {}, 'zh')
        const raw = Number(summary.main.value.replaceAll(',', '').replace(/[^\d.]/g, ''))
        const amount = display === 'TOKENS' ? 250000 : 250000 / divisor * (display === 'USD' ? 1 : multiplier)
        assert.ok(Math.abs(amount - raw) <= 0.00501)
        assert.deepEqual(summary.fields.slice(-2).map(x => x.value), ['321 次', '454,321 Token'])
      }
    }
  }
})

test('固定随机序列混合异常对象、重复字段、嵌套数组和越界值，缓存再读保持一致', () => {
  let seed = 89
  function choose (items) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return items[seed % items.length]
  }
  const privateText = 'private-fixture-never-expose'
  const values = [null, NaN, undefined, 1e22, true, false, '', 'USD', -1, '0', '9.9e-9', 0.01, privateText,
    100, 101, {}, [], '1e-999', { value: 2, unit: 'usd_cents' }, { value: privateText }, { currency: 'JPY', value: 1 }]
  const keys = ['balance', 'used_quota', 'balance_micros', 'currency', 'amount', 'total_balance', 'request_count',
    'remaining_tokens', 'quotaUnit', 'used_percent', 'reasoning_tokens', 'credit_available', 'status', 'error', 'unit',
    'wallet', 'reset_at', 'limit_window_seconds', 'balanceUnit', 'total_available', 'token_used', 'success', 'scale',
    'expires_at', 'email', 'limit', 'cached_tokens', 'amount_used', 'balance_usd_cents', 'total_credits', 'total_usage']
  for (let i = 0; i < 2048; i++) {
    const obj = Object.fromEntries(Array.from({ length: 8 }, () => [choose(keys), choose(values)]))
    obj.authorization = privateText
    const body = choose([obj, { data: obj }, { balance_infos: [obj, { currency: 'USD', balance: i }] },
      { rate_limits: [obj] }, { usage: obj }, { data: { wallets: [obj], name: privateText } }])
    const report = automaticBilling(body, address, [], at)
    const rate = rateMetrics({ 'x-ratelimit-remaining-tokens': choose(values), 'set-cookie': privateText }, at)
    const windows = windowReport({ rate_limit: { primary_window: obj }, plan_type: privateText }, 'openai-codex', address, at)
    const result = { ok: true, ...report, metrics: normalizeMetrics([...report.metrics, ...rate.metrics]),
      windows: windows.windows, fetchedAt: at }
    const saved = JSON.parse(JSON.stringify(result))
    assert.deepEqual(normalizeMetrics(saved.metrics), result.metrics)
    assert.deepEqual(normalizeWindows(saved.windows), result.windows)
    assert.ok(result.metrics.length <= 24 && result.windows.length <= 24)
    const summary = financialSummary({ preset: 'auto' }, saved, {}, i % 2 ? 'zh' : 'en')
    assert.doesNotMatch(JSON.stringify([result, summary]), /private-fixture|NaN|Infinity|undefined/)
  }
})
