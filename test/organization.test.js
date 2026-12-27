import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeMetrics } from '../lib/discovery.js'
import { organizationReport } from '../lib/organization.js'

const usd = (value) => ({ amount: { value, currency: 'usd' } })
const eur = (value) => ({ amount: { value, currency: 'EUR' } })
const page = (...groups) => ({ data: groups.map((results) => ({ results })), has_more: false, next_page: null })
const openaiCost = (...groups) => organizationReport(page(...groups), 'openai', 'cost')
const claudeCost = (...groups) => organizationReport(page(...groups), 'anthropic', 'cost')
const openaiUsage = (...groups) => organizationReport(page(...groups), 'openai', 'usage')
const claudeUsage = (...groups) => organizationReport(page(...groups), 'anthropic', 'usage')
const metric = (key, value, unit = 'tokens') => ({ key, value, unit, group: '' })
const result = (metrics, incomplete = false) => ({ metrics, incomplete })
const invalid = result([], true)
const completion = (input, output, calls) => ({ input_tokens: input, output_tokens: output, num_model_requests: calls })

test('OpenAI 费用跨桶和项目按币种分别求和，保留负向调整和真实零值，不重复计算标价', () => {
  const report = openaiCost(
    [{ ...usd(0.1), list_amount: { currency: 'usd', value: 999 }, project_id: 'private' }, eur('1.05')],
    [],
    [usd('0.2'), eur(-1.05), { amount: { currency: ' jpy ', value: -2 }, line_item: 'private' }],
  )
  assert.deepEqual(report, result([metric('cost', 0.3, 'USD'), metric('cost', 0, 'EUR'), metric('cost', -2, 'JPY')]))
  assert.deepEqual(normalizeMetrics(report.metrics), report.metrics)
  assert.ok(!JSON.stringify(report).includes('private'))
})

test('Claude 的金额为小数美分，先累加后除 100，兼容同一官方接口省略 USD 的历史响应', () => {
  const report = claudeCost([{ amount: '123.78912', currency: 'USD' }], [{ amount: '0.00088' }, { amount: 100 }])
  assert.deepEqual(report, result([metric('cost', 2.2379, 'USD')]))
  assert.deepEqual(claudeCost([{ amount: '0.000001', currency: 'usd' }]), result([metric('cost', 1e-8, 'USD')]))
  assert.deepEqual(claudeCost([{ amount: 0 }]), result([metric('cost', 0, 'USD')]))
  assert.deepEqual(claudeCost([{ amount: '1', currency: 'EUR' }]), invalid)
  assert.deepEqual(claudeCost([{ amount: { value: 1, currency: 'USD' } }]), invalid)
})

test('成本缺失或非数字时隐藏受影响币种，币种无法归属时不冒充任何完整合计', () => {
  for (const value of [null, true, false, '0x10', '1,000', '1e999', '1e-999', {}, [], '', undefined, Infinity]) {
    assert.deepEqual(openaiCost([usd(11), usd(value), eur(6)]), result([metric('cost', 6, 'EUR')], true))
    assert.deepEqual(claudeCost([{ amount: 10 }, { amount: value }]), invalid)
  }
  for (const missing of [{}, { amount: 12 }, { amount: { value: 12 } }, { amount: { currency: null, value: 12 } },
    { ...usd(1), currency: 'CNY' }, { amount: { currency: 'USD', unit: 'cents', value: 12 } }]) {
    assert.deepEqual(openaiCost([usd(5), missing]), invalid)
  }
  assert.deepEqual(openaiCost([usd(5), { amount: { value: 100, currency: 'XYZ' } }]),
    result([metric('cost', 5, 'USD')], true))
})

test('精确合计能抵消大小相差悬殊的调整，拒绝不可表示的总额与美分下溢', () => {
  assert.deepEqual(openaiCost([usd(1e12), usd(1e-7), usd(-1e12)]), result([metric('cost', 1e-7, 'USD')]))
  assert.deepEqual(openaiCost([usd(Number.MAX_SAFE_INTEGER), usd(1)]), invalid)
  assert.deepEqual(claudeCost([{ amount: Number.MIN_VALUE }]), invalid)
})

test('没有时间桶或桶里没有记录时不补 0，只有实际返回零时保留该指标', () => {
  for (const parse of [openaiCost, openaiUsage, claudeCost, claudeUsage]) {
    assert.deepEqual(parse(), result([]))
    assert.deepEqual(parse([], []), result([]))
  }
  assert.deepEqual(openaiCost([], [usd(0)], []), result([metric('cost', 0, 'USD')]))
  assert.deepEqual(openaiUsage([completion(0, '0', 0)]), result([
    metric('inputTokens', 0), metric('outputTokens', 0), metric('requests', 0, 'calls'),
  ]))
})

test('has_more 和 next_page 任一提示分页，禁止显示当前页小计，错误包装也不透传', () => {
  for (const [vendor, type, entry] of [
    ['openai', 'cost', usd(1)], ['openai', 'usage', completion(100, 20, 5)],
    ['anthropic', 'cost', { amount: '100' }], ['anthropic', 'usage', { uncached_input_tokens: 10 }],
  ]) {
    for (const bad of [{ has_more: true }, { has_more: 'false' }, { has_more: 0 }, { next_page: 'private' },
      { next_page: {} }, { success: false }, { error: { message: 'private' } }]) {
      assert.deepEqual(organizationReport({ ...page([entry]), ...bad }, vendor, type), invalid)
    }
  }
})

test('报表类型错误、缺失结果集、异常分组、超量和稀疏数组都不能充当完整响应', () => {
  for (const bad of [null, {}, { data: null }, { data: {} }, { data: [null] }, { data: [{}] },
    page([usd(1)], undefined), page([usd(1), null]), page([usd(1), { success: false }]),
    page(Array(2)), page(Array(5001).fill(usd(1))), { data: Array(5001).fill({ results: [] }) }]) {
    assert.deepEqual(organizationReport(bad, 'openai', 'cost'), invalid)
  }
  assert.deepEqual(organizationReport(page([usd(1)]), 'other', 'cost'), invalid)
  assert.deepEqual(organizationReport(page([usd(1)]), 'openai', 'status'), invalid)
})

test('明示桶时间时可乱序，重复、相交、倒置或截断的时间边界不参与汇总', () => {
  const bucket = (a, b) => ({ start_time: 1700000000 + a, end_time: 1700000000 + b, results: [usd(1)] })
  const initial = bucket(60, 120)
  const parse = (second) => organizationReport({ data: [initial, second] }, 'openai', 'cost')
  assert.deepEqual(parse(bucket(0, 60)), result([metric('cost', 2, 'USD')]))
  for (const other of [bucket(60, 120), bucket(119, 181), bucket(180, 150), bucket(1, 1),
    { results: [usd(1)] }, { ...initial, start_time: null }]) assert.deepEqual(parse(other), invalid)
  const day = {
    starting_at: '2026-12-01T00:00:00Z', ending_at: '2026-12-02T00:00:00Z',
    results: [{ amount: '123', currency: 'USD' }],
  }
  assert.deepEqual(organizationReport({ data: [day] }, 'anthropic', 'cost'), result([metric('cost', 1.23, 'USD')]))
})

test('OpenAI 输入总量保留缓存读写，独立展示子项，不再累加总输入和子项', () => {
  const report = openaiUsage([
    { ...completion(100, 20, 2), input_cached_tokens: 20, input_cache_write_tokens: 9,
      input_cache_write_30m_tokens: 4, input_cache_write_12h_tokens: 5, model: 'private' },
  ], [
    { ...completion(50, 10, 1), input_cached_tokens: 10, input_cache_write_30m_tokens: 0, input_cache_write_12h_tokens: 1 },
  ])
  assert.deepEqual(report, result([
    metric('inputTokens', 150), metric('outputTokens', 30), metric('cachedTokens', 30),
    metric('cacheWriteTokens', 10), metric('requests', 3, 'calls'),
  ]))
  assert.deepEqual(normalizeMetrics(report.metrics), report.metrics)
})

test('Claude 输入只取 uncached_input_tokens，缓存读取和 5 分钟与 1 小时写入独立核算', () => {
  const record = {
    uncached_input_tokens: 5, input_tokens: 999, output_tokens: 8, cache_read_input_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 3 },
    server_tool_use: { web_search_requests: 500 }, workspace_id: 'private',
  }
  assert.deepEqual(claudeUsage([record, record]), result([
    metric('inputTokens', 10), metric('outputTokens', 16), metric('cachedTokens', 200), metric('cacheWriteTokens', 30),
  ]))
  for (const creation of [{}, { ephemeral_5m_input_tokens: 11 }, { ephemeral_1h_input_tokens: 12 }]) {
    assert.deepEqual(claudeUsage([{ ...record, cache_creation: creation }]), result([
      metric('inputTokens', 5), metric('outputTokens', 8), metric('cachedTokens', 100),
    ], true))
  }
})

test('每一列必须覆盖全部有效记录，漏项只隐藏受影响的合计，违规统计列独立标为不完整', () => {
  const first = { ...completion(10, 5, 3), input_cached_tokens: 2 }
  for (const raw of [null, undefined, -2, false, '0x10', 0.5, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(openaiUsage([first], [completion(raw, 7, 1)]),
      result([metric('outputTokens', 12), metric('requests', 4, 'calls')], true))
  }
  assert.deepEqual(openaiUsage([{ ...first, input_cached_tokens: 11, input_cache_write_tokens: 0 }]), result([
    metric('inputTokens', 10), metric('outputTokens', 5), metric('cacheWriteTokens', 0), metric('requests', 3, 'calls'),
  ], true))
  assert.deepEqual(openaiUsage([{ ...first, input_cached_tokens: 8, input_cache_write_tokens: 3 }]), result([
    metric('inputTokens', 10), metric('outputTokens', 5), metric('requests', 3, 'calls'),
  ], true))
  assert.deepEqual(openaiUsage([{ ...first, input_cache_write_tokens: 5,
    input_cache_write_30m_tokens: 1, input_cache_write_12h_tokens: 1 }]), result([
    metric('inputTokens', 10), metric('outputTokens', 5), metric('cachedTokens', 2), metric('requests', 3, 'calls'),
  ], true))
})

test('不跟随原型或远端访问器，不写入原始数据，不输出身份、项目或分页标识', () => {
  const inherited = Object.create({ amount: { currency: 'usd', value: 1 } })
  assert.deepEqual(openaiCost([inherited]), invalid)
  Object.defineProperty(inherited, 'amount', { get () { throw new Error('do not invoke') } })
  assert.deepEqual(openaiCost([inherited]), invalid)
  const amount = Object.freeze({ value: 1, currency: 'usd' })
  const record = Object.freeze({ amount, project_id: 'private', user_id: 'private', name: 'private' })
  assert.deepEqual(openaiCost([record]), result([metric('cost', 1, 'USD')]))
})
