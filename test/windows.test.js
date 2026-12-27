import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeWindows, windowReport } from '../lib/windows.js'
import { normalizeMetrics } from '../lib/discovery.js'
import { presetDraft } from '../lib/presets.js'
import { createRunner } from '../lib/query.js'
import { createState, panelData, panelView, unitOf } from '../lib/view.js'
import { financialSummary } from '../lib/summary.js'

const now = 1796730000456
const mirror = 'https://fixture.invalid/usage'
const codexUrl = 'https://chatgpt.com/backend-api/wham/usage'
const goUrl = 'https://opencode.ai/inference/go/v1/usage'
const commandUrl = 'https://api.commandcode.ai/alpha/billing/credits'
const miniUrl = 'https://api.minimax.io/backend/account/token_plan/remains_percent'
const glmUrl = 'https://api.z.ai/api/monitor/usage/quota/limit'
const report = (json, url = mirror) => windowReport(json, 'auto', url, now)
const metric = (group, key, value, unit = 'points') => ({ key, unit, group, value })
const empty = { windows: [], metrics: [] }

test('Codex 的主、次和附加窗口都读真实时长，绝对重置优先，倒计时锚定抓取时刻', () => {
  // github.com/openai/codex/blob/main/codex-rs/app-server/tests/suite/v2/rate_limits.rs
  const input = {
    plan_type: 'not-a-plan-secret',
    rate_limit: {
      primary_window: { used_percent: 42, limit_window_seconds: 3600, reset_at: 1796730300, reset_after_seconds: 120 },
      secondary_window: { used_percent: '5', limit_window_seconds: 86400, reset_after_seconds: 43200 },
    },
    additional_rate_limits: [{
      limit_name: 'private', metered_feature: 'private',
      rate_limit: {
        primary_window: { used_percent: 88, limit_window_seconds: 1800, reset_after_seconds: 600 },
        secondary_window: { used_percent: 0, limit_window_seconds: 604800 },
      },
    }],
    credits: { has_credits: true, unlimited: false, balance: '6.75' },
  }
  const expected = {
    windows: [
      { scope: 'primary', seconds: 3600, value: 58, reset: 1796730300 },
      { scope: 'secondary', seconds: 86400, value: 95, reset: 1796773200 },
      { scope: 'extra', index: 1, seconds: 1800, value: 12, reset: 1796730600 },
      { scope: 'extra', index: 2, seconds: 604800, value: 100 },
    ],
    metrics: [metric('', 'points', 6.75)],
  }
  const before = structuredClone(input)
  assert.deepEqual(report(input), expected)
  assert.deepEqual(windowReport(input, 'openai-codex', '', now), expected)
  assert.deepEqual(input, before)
})

test('Codex 的单周、缺省时长和仅次窗口账户都不补造 5 小时窗口或可用积分', () => {
  assert.deepEqual(report({ rate_limit: { primary_window: { used_percent: 85, limit_window_seconds: 604800 } } }),
    { ...empty, windows: [{ scope: 'primary', value: 15, seconds: 604800 }] })
  assert.deepEqual(report({
    rate_limit: { primary_window: null, secondary_window: { used_percent: 100, reset_after_seconds: 0 } },
    credits: { has_credits: false, unlimited: false, balance: null },
  }, codexUrl), { ...empty, windows: [{ scope: 'secondary', value: 0, reset: 1796730000 }] })
  assert.deepEqual(report({ credits: { unlimited: true, balance: '0' } }, codexUrl),
    { ...empty, windows: [{ scope: 'credits', unlimited: true }] })
  assert.deepEqual(report({ credits: { has_credits: true, unlimited: false } }, codexUrl), empty)
  assert.deepEqual(report({ credits: { has_credits: false, balance: '10' } }, codexUrl), empty)
  assert.deepEqual(report({ credits: { has_credits: true, balance: '0' } }, codexUrl),
    { ...empty, metrics: [metric('', 'points', 0)] })
  assert.deepEqual(report({ plan_type: 'private', credits: { has_credits: true, unlimited: false, balance: 0.5 } }),
    { ...empty, metrics: [metric('', 'points', 0.5)] })
  assert.deepEqual(report({ rate_limit: null, additional_rate_limits: [
    { rate_limit: { secondary_window: { used_percent: 2, limit_window_seconds: 1200 } } },
  ] }), { ...empty, windows: [{ scope: 'extra', index: 1, seconds: 1200, value: 98 }] })
})

test('Codex 无限个人预算与无限积分互不混用，兼容的 100% 与不足 1% 的 0 不冒充实值', () => {
  // github.com/openai/codex/blob/main/codex-rs/tui/src/status/rate_limits.rs
  const input = {
    credits: { unlimited: true, has_credits: false, balance: '10' },
    spend_control: { reached: false, individual_limit: {
      unit: 'usd', limit: 'unlimited', used: '8.50', remaining: '0', remaining_percent: 100, reset_after_seconds: 5,
    } },
  }
  assert.deepEqual(report(input, codexUrl), {
    windows: [{ scope: 'credits', unlimited: true }, { scope: 'individual', unlimited: true, reset: 1796730005 }],
    metrics: [metric('individual', 'used', 8.5, 'USD')],
  })
  input.spend_control.individual_limit = { remaining: 0, remaining_percent: 0 }
  assert.deepEqual(report(input, codexUrl).metrics, [])
  input.spend_control.individual_limit.remaining = 0.001
  assert.deepEqual(report(input, codexUrl).metrics, [metric('individual', 'remaining', 0.001)])
  input.spend_control.reached = true
  input.spend_control.individual_limit.remaining = 0
  assert.deepEqual(report(input, codexUrl).metrics, [metric('individual', 'remaining', 0)])
})

test('Codex 个人限额与可用积分分组，credit / usd 单位只在本组生效', () => {
  const input = {
    credits: { balance: '15' },
    spend_control: { individual_limit: {
      source: 'private', limit: '25000', used: '8000', remaining: '17000',
      remaining_percent: 68, used_percent: 32, reset_at: 1796773200,
    } },
  }
  for (const [unit, expected] of [[undefined, 'points'], ['credit', 'points'], ['usd', 'USD']]) {
    input.spend_control.individual_limit.unit = unit
    const data = report(input, codexUrl)
    assert.deepEqual(data, {
      ...empty, metrics: [
        metric('', 'points', 15),
        metric('individual', 'remaining', 17000, expected), metric('individual', 'used', 8000, expected),
        metric('individual', 'total', 25000, expected), metric('individual', 'resetAt', 1796773200, ''),
      ],
    })
    assert.deepEqual(normalizeMetrics(data.metrics), data.metrics)
  }
  input.spend_control.individual_limit.unit = 'unknown'
  assert.deepEqual(report(input, codexUrl), { ...empty, metrics: [metric('', 'points', 15)], incomplete: true })
  input.spend_control.individual_limit = { remaining_percent: 0, reset_after_seconds: 42 }
  assert.deepEqual(report(input, codexUrl).metrics.slice(1),
    [metric('individual', 'leftPct', 0, '%'), metric('individual', 'resetAt', 1796730042, '')])
})

test('OpenCode Go 新旧路径及官方结构都可用，耗尽是 0%，月度重置不猜固定天数', () => {
  // opencode.ai/docs/console/go/#usage-endpoint
  const input = { usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
    weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-23T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' },
  } }
  const expected = {
    windows: [
      { scope: 'rolling', seconds: 18000, value: 70, reset: Date.parse(input.usage.rolling.resetsAt) / 1000 },
      { scope: 'week', seconds: 604800, value: 0, reset: Date.parse(input.usage.weekly.resetsAt) / 1000 },
      { scope: 'month', value: 50, reset: Date.parse(input.usage.monthly.resetsAt) / 1000 },
    ], metrics: [],
  }
  assert.deepEqual(report(input), expected)
  assert.deepEqual(windowReport(input, 'opencode-go', mirror, now), expected)
  for (const url of [goUrl + '/?k=private', 'https://opencode.ai/zen/go/v1/usage']) {
    assert.deepEqual(report({ usage: { weekly: { percent: 0 } } }, url),
      { ...empty, windows: [{ scope: 'week', seconds: 604800, value: 100 }] })
  }
})

test('MiniMax 5 小时和每周窗口独立，毫秒重置不与秒混算', () => {
  // platform.minimax.io/docs/m-plan/usage-rules#query-via-api
  const input = { base_resp: { status_code: 0 }, model_remains: [{
    model_name: 'private',
    current_interval_used_percent: '8%', current_interval_total_percent: '100%', current_interval_status: 1,
    end_time: 1796731215319, remains_time: 1553506,
    current_weekly_used_percent: '19%', current_weekly_total_percent: '100%', current_weekly_status: 1,
    weekly_end_time: 1797274352477, weekly_remains_time: 544690664,
  }] }
  assert.deepEqual(report(input), {
    windows: [
      { scope: 'rolling', seconds: 18000, value: 92, reset: 1796731215 },
      { scope: 'week', seconds: 604800, value: 81, reset: 1797274352 },
    ], metrics: [],
  })
  delete input.model_remains[0].end_time
  delete input.model_remains[0].weekly_end_time
  assert.equal(report(input, miniUrl).windows[0].reset, 1796731553)
  assert.equal(report(input, miniUrl).windows[1].reset, 1797274691)
})

test('MiniMax 只返回周窗口、明确无限及多模型时不跨模型拼接，不保存模型名', () => {
  assert.deepEqual(report({ base_resp: { status_code: 0 }, model_remains: [
    { model_name: 'private', current_weekly_status: 1, current_weekly_used_percent: '0.25%' },
    { model_name: 'private-2', current_interval_status: 3, current_interval_used_percent: '0%', current_weekly_status: 2 },
  ] }), {
    windows: [
      { scope: 'week', seconds: 604800, index: 1, value: 99.75 },
      { scope: 'rolling', seconds: 18000, index: 2, unlimited: true },
      { scope: 'week', seconds: 604800, index: 2, value: 0 },
    ], metrics: [],
  })
  for (const status_code of [1003, 1016, null, false, 'no']) {
    const data = report({
      base_resp: { status_code, status_msg: 'private' }, model_remains: [{ current_interval_used_percent: '8%' }],
    }, miniUrl)
    assert.ok(data.error)
    assert.deepEqual(data.windows, [])
    assert.doesNotMatch(JSON.stringify(data), /private/)
  }
})

test('GLM 只匹配明确的 5 小时、周、MCP 类型，不把百分比换成 Token 数', () => {
  // github.com/zai-org/ZCode/blob/main/docs/coding-plan-quota-remaining-api.md
  const limits = [
    { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 1, nextResetTime: 1778753640304 },
    { type: 'TOKENS_LIMIT', unit: 6, percentage: 20 },
    { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 0, nextResetTime: 1781345721976, usageDetails: ['private'] },
    { type: 'TOKENS_LIMIT', unit: 3, number: 24, percentage: 12 },
    { type: 'TIME_LIMIT', unit: 5, number: 2, percentage: 18 },
    { type: 'UNKNOWN', unit: 6, percentage: 90 },
  ]
  const expected = {
    windows: [
      { scope: 'rolling', seconds: 18000, value: 99, reset: 1778753640 },
      { scope: 'week', seconds: 604800, value: 80 },
      { scope: 'mcp', value: 100, reset: 1781345721 },
    ], metrics: [],
  }
  assert.deepEqual(report({ success: true, code: 200, data: { limits } }), expected)
  assert.deepEqual(report({ limits }, glmUrl), expected)
  assert.deepEqual(report({ data: { limits: limits.slice(3) } }, glmUrl), empty)
  assert.equal(report({ data: { limits: limits.slice(3) } }), null)
})

test('Command Code 月额度和 5h / 7d 滚动窗口使用积分，不能对缺少项补零或跨组求和', () => {
  const input = { credits: {
    monthlyCredits: 63.03, monthlyCreditsGranted: 100,
    windowLimits: {
      fiveHour: { used: 0.59, cap: 14, resetAt: 1794000000000, exceeded: false },
      weekly: { used: '3', cap: '35', resetAt: 1794500000000, exceeded: false },
    },
  } }
  const expected = {
    windows: [],
    metrics: [
      metric('month', 'remaining', 63.03), metric('month', 'total', 100),
      metric('5h', 'remaining', 13.41), metric('5h', 'used', 0.59), metric('5h', 'total', 14),
      metric('5h', 'resetAt', 1794000000, ''),
      metric('7d', 'remaining', 32), metric('7d', 'used', 3), metric('7d', 'total', 35),
      metric('7d', 'resetAt', 1794500000, ''),
    ],
  }
  assert.deepEqual(report(input), expected)
  assert.deepEqual(windowReport(input, 'commandcode', '', now), expected)
  assert.deepEqual(report({ credits: { windowLimits: {
    fiveHour: { used: 0 }, weekly: { used: 40, cap: 35, exceeded: true },
  } } }, commandUrl).metrics, [
    metric('5h', 'used', 0), metric('7d', 'remaining', 0), metric('7d', 'used', 40), metric('7d', 'total', 35),
  ])
})

test('仅指定预设、官方精确地址或独特结构接管，普通 percent 未声明方向时不作剩余量解释', () => {
  const input = { usage: { rolling: { percent: 20 } } }
  for (const url of [
    'http://opencode.ai/inference/go/v1/usage', goUrl + '/extra',
    goUrl.replace('opencode.ai', 'opencode.ai.example'), goUrl.replace('opencode.ai', 'opencode.ai@fixture.invalid'),
    goUrl.replace('opencode.ai', 'opencode.ai:8443'), mirror, null,
  ]) assert.equal(report(input, url), null)
  for (const preset of ['openai-cost', 'custom', 'deepseek', undefined]) {
    assert.equal(windowReport(input, preset, goUrl, now), null)
  }
  for (const json of [null, [], false, { usage: { monthly: { percent: 10 } } }, { credits: { balance: '10' } },
    { base_resp: { status_code: 0 }, model_remains: [{ current_interval_usage_count: 50, current_interval_total_count: 100 }] },
    { credits: { monthlyCredits: 3 } }, { rate_limit: { primary_window: { used_percent: 0 } } }]) {
    assert.equal(report(json), null)
  }
  for (const url of [goUrl, codexUrl, commandUrl, glmUrl]) {
    assert.deepEqual(report(null, url), empty)
    assert.deepEqual(report({}, url), empty)
    assert.deepEqual(report({ balance: '0' }, url), empty)
  }
})

test('业务错误拒绝旧数值，局部异常只保留其他有效窗口，未知值不裁剪成 0 或 100', () => {
  const part = { used_percent: 54 }
  for (const extra of [{ success: false }, { code: 403 }, { error: { message: 'private' } }]) {
    const data = report({ ...extra, rate_limit: { primary_window: part } }, codexUrl)
    assert.ok(data.error)
    assert.deepEqual(data.windows, [])
    assert.doesNotMatch(JSON.stringify(data), /private/)
  }
  for (const used_percent of [null, false, -1, 101, Infinity, '100.00000000000000001', '', '8% unknown', {}, []]) {
    assert.deepEqual(report({ rate_limit: {
      primary_window: { used_percent }, secondary_window: { used_percent: 12.5, reset_at: 12, reset_after_seconds: -1 },
    } }, codexUrl), { ...empty, windows: [{ scope: 'secondary', value: 87.5 }], incomplete: true })
  }
  assert.deepEqual(report({ usage: { rolling: { status: 'denied', percent: 0 }, monthly: { percent: 90 } } }, goUrl),
    { ...empty, windows: [{ scope: 'month', value: 10 }], incomplete: true })
  assert.deepEqual(report({ usage: {
    rolling: { status: 'rate-limited', percent: 20 }, weekly: { status: 'rate-limited', percent: 100, ok: false },
    monthly: { percent: 10, errors: ['private'] },
  } }, goUrl), { ...empty, incomplete: true })
  assert.deepEqual(report({ base_resp: { status_code: 0 }, model_remains: [
    { current_interval_status: 99, current_interval_used_percent: '45%', current_weekly_used_percent: '1000%' },
  ] }), { ...empty, incomplete: true })
  assert.deepEqual(report({ credits: { monthlyCredits: '0', windowLimits: {
    fiveHour: { used: -1, cap: null }, weekly: { used: 1, cap: 10, exceeded: true },
  } } }, commandUrl), {
    ...empty, incomplete: true, metrics: [metric('month', 'remaining', 0), metric('7d', 'used', 1), metric('7d', 'total', 10)],
  })
})

test('小额积分和高消耗的剩余比例无二进制减法尾差，也不强制保留两位', () => {
  assert.deepEqual(report({ rate_limit: { primary_window: { used_percent: '99.9' } } }, codexUrl).windows,
    [{ scope: 'primary', value: 0.1 }])
  const input = { credits: { windowLimits: { fiveHour: { cap: '0.3', used: '0.2999' } } } }
  assert.deepEqual(report(input, commandUrl).metrics,
    [metric('5h', 'remaining', 0.0001), metric('5h', 'used', 0.2999), metric('5h', 'total', 0.3)])
})

test('缓存只保留白名单数字和枚举，重复窗口去重，冲突和伪造项不展示', () => {
  const row = { scope: 'week', value: 0, seconds: 604800, reset: 1796731215, index: 1 }
  const dirty = { ...row, model_name: 'private', name: 'private', percent: 90 }
  const poisoned = Object.create(row)
  const trap = Object.defineProperty({ scope: 'rolling' }, 'value', { get () { throw new Error('getter') } })
  const input = [
    dirty, row, null, poisoned, trap,
    { scope: 'other', value: 100 }, { scope: 'rolling', value: true }, { scope: 'month', value: '100' },
    { scope: 'mcp', value: 101 }, { scope: 'model', value: -1 }, { scope: 'credits', value: 0 },
    { scope: 'month', reset: 1796731215 }, { scope: 'month', value: 0, unlimited: true },
    { scope: 'extra', value: 1, index: -1 }, { scope: 'extra', value: 2, seconds: 1.5 },
    { scope: 'primary', value: 91 }, { scope: 'primary', value: 51 },
    { scope: 'secondary', value: 0, reset: 1796731215000 },
    { scope: 'credits', unlimited: true, note: 'private' },
  ]
  const clean = normalizeWindows(input)
  assert.deepEqual(clean, [row, { scope: 'secondary', value: 0 }, { scope: 'credits', unlimited: true }])
  assert.deepEqual(normalizeWindows(clean), clean)
  assert.deepEqual(normalizeWindows({ windows: [row] }), [])
  assert.deepEqual(normalizeWindows(null), [])
})

test('不跟随继承属性、访问器或超出预算的数组，过长响应只返回有界的部分数据', () => {
  const inherited = Object.create({ rate_limit: { primary_window: { used_percent: 2 } } })
  assert.deepEqual(report(inherited, codexUrl), empty)
  const trap = Object.defineProperty({}, 'rate_limit', { get () { throw new Error('getter') } })
  assert.deepEqual(report(trap, codexUrl), empty)
  const models = Array.from({ length: 25 }, () => ({ current_interval_status: 1, current_interval_used_percent: '8%' }))
  Object.defineProperty(models, '24', { get () { throw new Error('over budget') } })
  const result = report({ base_resp: { status_code: 0 }, model_remains: models }, miniUrl)
  assert.equal(result.incomplete, true)
  assert.equal(result.windows.length, 24)
  assert.equal(result.windows.at(-1).index, 24)
  assert.deepEqual(normalizeWindows(result.windows), result.windows)
  const extra = report({
    credits: { unlimited: true },
    spend_control: { individual_limit: { limit: 'unlimited' } },
    additional_rate_limits: Array.from({ length: 24 }, () => ({ rate_limit: { primary_window: { used_percent: 75 } } })),
  }, codexUrl)
  assert.equal(extra.windows.length, 24)
  assert.equal(extra.incomplete, true)
  assert.deepEqual(extra.windows.slice(0, 2), [{ scope: 'credits', unlimited: true }, { scope: 'individual', unlimited: true }])
})

// 真实查询与渲染逻辑，HTTP 仅由内存中的 fixture 提供。新协议不能触发额外探测。
async function render (payload, url = mirror) {
  const provider = { ...presetDraft('auto', { token: 'private-key' }), id: 'p_fixture1', name: '订阅', url }
  const calls = []
  const runner = createRunner({
    now: () => now,
    fetchImpl: async (address, init) => {
      calls.push({ url: String(address), headers: init.headers })
      return Response.json(payload)
    },
  })
  const result = await runner.queryProvider(provider)
  assert.deepEqual(calls.map(call => call.url), [url])
  const state = createState({ config: { providers: [provider] }, results: { [provider.id]: result }, now, menuId: provider.id })
  const caps = { components: ['form', 'textField', 'tabs', 'metric', 'progress', 'list'], locale: 'zh-CN' }
  const data = panelData(state, caps, { rows: true })
  const wire = JSON.stringify([data, panelView(state, caps)])
  const english = financialSummary(provider, result, unitOf(provider, result), 'en-US')
  assert.doesNotMatch(JSON.stringify([wire, result, english]), /private-|model_name|limit_name/)
  state.privateMode = true
  const masked = JSON.stringify([panelData(state, caps, { rows: true }), panelView(state, caps)])
  return { result, data, wire, masked, english, auth: calls[0].headers.Authorization }
}

test('自动 GLM 查询只在精确官方端点使用原始 Key，镜像识别与鉴权互不影响', async () => {
  const payload = { code: 200, success: true, data: { limits: [
    { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 73 },
    { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 2 },
  ] } }
  for (const url of [glmUrl, glmUrl.replace('api.z.ai', 'open.bigmodel.cn'), glmUrl.replace('api.z.ai', 'api.z.ai.example')]) {
    const { auth, result, wire, masked, english } = await render(payload, url)
    assert.equal(auth, url.includes('.example') ? 'Bearer private-key' : 'private-key')
    assert.equal(result.ok, true)
    assert.deepEqual(english.windows.map(item => item.progress), [27, 98])
    assert.match(wire, /MCP/)
    assert.match(wire, /27%/)
    assert.doesNotMatch(masked, /27%|98%/)
  }
})

test('自动 MiniMax 多模型第四个窗口展开后可见，失败时不回退旧余额', async () => {
  const input = { base_resp: { status_code: 0 }, model_remains: [
    { model_name: 'private-model', current_interval_status: 3, current_weekly_status: 2 },
    { model_name: 'private-model-2', current_interval_used_percent: '54%', current_weekly_used_percent: '14%' },
  ] }
  const { auth, result, wire, masked, english } = await render(input, miniUrl)
  assert.equal(auth, 'Bearer private-key')
  assert.deepEqual(result.windows, report(input).windows)
  assert.deepEqual(english.windows.map(item => item.progress), [null, 0, 46, 86])
  assert.match(wire, /不限额/)
  assert.match(wire, /86%/)
  assert.doesNotMatch(masked, /不限额|46%|86%/)
  const rejected = await render({ ...input, balance: 127.58, base_resp: { status_code: 1016, status_msg: 'private-error' } }, miniUrl)
  assert.equal(rejected.result.ok, false)
  assert.doesNotMatch(rejected.wire, /127\.58|86%/)
})

test('自动镜像的单周 Codex 在旧版列表和新版卡片均展示真实周期，Command Code 维持积分', async () => {
  const codex = await render({
    plan_type: 'private-plan',
    rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 85 } },
    additional_rate_limits: [{ limit_name: 'private-limit', rate_limit: { primary_window: { used_percent: 6 } } }],
  })
  assert.equal(codex.data.rows[0].trailing, '15%')
  assert.match(codex.data.rows[0].subtitle, /7\s*天/)
  assert.match(codex.wire, /94%/)
  assert.doesNotMatch(codex.wire, /5\s*小时/)
  assert.doesNotMatch(codex.masked, /15%|94%/)
  const command = await render({ credits: {
    monthlyCredits: 23.5, monthlyCreditsGranted: 35,
    windowLimits: { fiveHour: { cap: 14, used: 7 }, weekly: { cap: 28, used: 7 } },
  } })
  assert.equal(command.english.main.unit, 'points')
  assert.deepEqual(command.english.windows.map(item => item.progress), [50, 75])
  assert.match(command.data.rows[0].trailing, /23\.5\s*积分/)
  assert.doesNotMatch(command.wire, /[$¥]\s*23\.5/)
})
