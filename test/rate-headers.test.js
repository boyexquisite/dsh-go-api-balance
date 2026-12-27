import test from 'node:test'
import assert from 'node:assert/strict'
import { rateMetrics } from '../lib/rate-headers.js'
import { normalizeMetrics } from '../lib/discovery.js'
import { presetDraft } from '../lib/presets.js'
import { createRunner } from '../lib/query.js'

const now = Date.parse('2026-12-01T11:00:00.750Z')
const epoch = Math.floor(now / 1000)
const row = (group, key, value) => ({ group, key, unit: key === 'resetAt' ? '' : group === 'rateRequests' ? 'calls' : 'tokens', value })

test('OpenAI 官方示例按请求、Token、项目 Token 分组，时长相对于采集时刻', () => {
  // developers.openai.com/api/docs/guides/rate-limits
  const headers = new Headers({
    'X-RateLimit-Limit-Requests': '60', 'x-ratelimit-limit-tokens': '150000',
    'X-Ratelimit-Remaining-Requests': '59', 'x-ratelimit-remaining-tokens': '149984',
    'x-ratelimit-reset-requests': '1s', 'x-ratelimit-reset-tokens': '6m0s',
    'x-ratelimit-limit-project-tokens': '60000', 'x-ratelimit-remaining-project-tokens': '57000',
    'x-ratelimit-reset-project-tokens': '3s',
  })
  const { metrics } = rateMetrics(headers, now)
  assert.deepEqual(metrics, [
    row('rateRequests', 'remaining', 59), row('rateRequests', 'total', 60), row('rateRequests', 'resetAt', epoch + 1),
    row('rateTokens', 'remaining', 149984), row('rateTokens', 'total', 150000), row('rateTokens', 'resetAt', epoch + 360),
    row('rateProject', 'remaining', 57000), row('rateProject', 'total', 60000), row('rateProject', 'resetAt', epoch + 3),
  ])
  assert.deepEqual(normalizeMetrics(metrics), metrics)
  assert.deepEqual(rateMetrics(headers, now), { metrics })
})

test('Claude 请求和三组 Token 依次独立，RFC3339 支持小数秒与时区偏移', () => {
  // platform.claude.com/docs/en/api/rate-limits
  const headers = new Headers({
    'Anthropic-Ratelimit-Requests-Remaining': '0', 'anthropic-ratelimit-requests-limit': '50',
    'anthropic-ratelimit-requests-reset': '2026-12-01T11:00:01Z',
    'anthropic-ratelimit-tokens-remaining': '8000', 'anthropic-ratelimit-tokens-limit': '40000',
    'anthropic-ratelimit-tokens-reset': '2026-12-01T19:00:02.333+08:00',
    'anthropic-ratelimit-input-tokens-remaining': '3000', 'anthropic-ratelimit-input-tokens-limit': '30000',
    'anthropic-ratelimit-input-tokens-reset': '2026-12-01T07:00:03-04:00',
    'anthropic-ratelimit-output-tokens-remaining': '0', 'anthropic-ratelimit-output-tokens-limit': '9000',
    'anthropic-ratelimit-output-tokens-reset': '2026-12-01t11:00:04.999999999z',
  })
  const expected = [
    row('rateRequests', 'remaining', 0), row('rateRequests', 'total', 50), row('rateRequests', 'resetAt', epoch + 1),
    row('rateClaudeTokens', 'remaining', 8000), row('rateClaudeTokens', 'total', 40000), row('rateClaudeTokens', 'resetAt', epoch + 2),
    row('rateInput', 'remaining', 3000), row('rateInput', 'total', 30000), row('rateInput', 'resetAt', epoch + 3),
    row('rateOutput', 'remaining', 0), row('rateOutput', 'total', 9000), row('rateOutput', 'resetAt', epoch + 4),
  ]
  assert.deepEqual(rateMetrics(headers, now), { metrics: expected })
  assert.deepEqual(normalizeMetrics(expected), expected)
})

test('只返回上限或余量时保留已有数字和同组重置，缺失项不补零，孤立重置不成组', () => {
  const headers = {
    'X-RATElimit-remaining-requests': '\t0 ', 'x-ratelimit-reset-requests': '0s',
    'x-ratelimit-limit-project-tokens': '9007199254740991', 'x-ratelimit-reset-project-tokens': '250ms',
    'x-ratelimit-reset-tokens': '1s', 'anthropic-ratelimit-output-tokens-reset': '2026-12-02T11:11:11Z',
  }
  assert.deepEqual(rateMetrics(headers, now), { metrics: [
    row('rateRequests', 'remaining', 0), row('rateRequests', 'resetAt', epoch),
    row('rateProject', 'total', Number.MAX_SAFE_INTEGER), row('rateProject', 'resetAt', epoch + 1),
  ] })
  assert.deepEqual(rateMetrics({ 'x-ratelimit-reset-requests': '10s' }, now), { metrics: [] })
  assert.deepEqual(rateMetrics(null, now), { metrics: [] })
  assert.deepEqual(rateMetrics(undefined, now), { metrics: [] })
})

test('请求、Token 数量只收严格的非负安全整数，绝不提取夹杂文本中的数值', () => {
  for (const value of [
    false, true, -1, 0.5, Infinity, NaN, [], {}, '9007199254740992', '1e4', '0x10', '1.0', '1,234',
    '+1', '-0', '-42', '50%', '3 requests', 'private-12345', '2\r\n', ' ', '1'.repeat(96),
  ]) {
    const result = rateMetrics({ 'x-ratelimit-remaining-requests': value, 'x-ratelimit-limit-tokens': '7' }, now)
    assert.deepEqual(result, { metrics: [row('rateTokens', 'total', 7)], incomplete: true })
  }
})

test('相对重置支持连写时长，拒绝无单位秒数、乱序、重复单位和越界时间', () => {
  const base = { 'x-ratelimit-remaining-requests': '1' }
  for (const [value, offset] of [['1m2.5s', 63], ['1h10m', 4200], ['1d2h3m4s500ms', 93785], ['100ms', 0]]) {
    const { metrics } = rateMetrics({ ...base, 'x-ratelimit-reset-requests': value }, now)
    assert.deepEqual(metrics.at(-1), row('rateRequests', 'resetAt', epoch + offset))
  }
  for (const value of ['', '10', epoch, String(epoch), '1s2m', '2s3s', '1.5s250ms', '1s left', '-1s',
    '1.0', '3m 5s', '1e10s', '99999999999999999999h', '1s, 1s', '2026-12-01T11:00:01Z']) {
    assert.deepEqual(rateMetrics({ ...base, 'x-ratelimit-reset-requests': value }, now),
      { metrics: [row('rateRequests', 'remaining', 1)], incomplete: true })
  }
  assert.deepEqual(rateMetrics({ ...base, 'x-ratelimit-reset-requests': '1s' }, undefined),
    { metrics: [row('rateRequests', 'remaining', 1)], incomplete: true })
})

test('Claude 重置要求 RFC3339 日期、时分秒和时区，拒绝猜测裸时间戳', () => {
  for (const value of [String(now), epoch, '1s', '2026-02-30T00:00:00Z', '2026-12-01T11:01Z',
    '2026-12-01 11:01:02', '2026-12-01T11:01:02', '2026-12-01T11:01:02+99:01', '2026-12-01T24:00:00Z']) {
    assert.deepEqual(rateMetrics({
      'anthropic-ratelimit-input-tokens-remaining': '0', 'anthropic-ratelimit-input-tokens-reset': value,
    }, now), { metrics: [row('rateInput', 'remaining', 0)], incomplete: true })
  }
})

test('同一请求限制的数据冲突或分属两个来源时不拼接，相同数字仅显示一次', () => {
  const headers = {
    'x-ratelimit-remaining-requests': '2', 'x-ratelimit-reset-requests': '1s',
    'anthropic-ratelimit-requests-remaining': '2', 'anthropic-ratelimit-requests-reset': '2026-12-01T11:00:01Z',
    'x-ratelimit-remaining-tokens': '6', 'anthropic-ratelimit-tokens-remaining': '5000',
  }
  const tokens = [row('rateTokens', 'remaining', 6), row('rateClaudeTokens', 'remaining', 5000)]
  assert.deepEqual(rateMetrics(headers, now), { metrics: [
    row('rateRequests', 'remaining', 2), row('rateRequests', 'resetAt', epoch + 1), ...tokens,
  ] })
  for (const change of [
    { 'anthropic-ratelimit-requests-remaining': '3' },
    { 'anthropic-ratelimit-requests-reset': '2026-12-01T11:00:03Z' },
    { 'anthropic-ratelimit-requests-remaining': null, 'anthropic-ratelimit-requests-limit': '8' },
    { 'x-ratelimit-limit-requests': '1' },
  ]) assert.deepEqual(rateMetrics({ ...headers, ...change }, now), { metrics: tokens, incomplete: true })
})

test('同名重复头或多个值不取第一个，局部异常不吞掉有效字段', () => {
  const headers = new Headers({ 'x-ratelimit-remaining-tokens': '3', 'x-ratelimit-limit-tokens': '6' })
  headers.append('X-Ratelimit-Remaining-Tokens', '4')
  const expected = { metrics: [row('rateTokens', 'total', 6)], incomplete: true }
  assert.deepEqual(rateMetrics(headers, now), expected)
  assert.deepEqual(rateMetrics({
    'x-ratelimit-remaining-tokens': '3', 'X-Ratelimit-Remaining-Tokens': '4', 'x-ratelimit-limit-tokens': '6',
  }, now), expected)
  assert.deepEqual(rateMetrics({ 'x-ratelimit-remaining-tokens': ['3', '4'], 'x-ratelimit-limit-tokens': '6' }, now), expected)
})

test('只调用白名单名称，响应头中的凭据、错误内容、继承值与访问器不进入指标', () => {
  const seen = []
  const result = rateMetrics({ get (name) {
    seen.push(name)
    if (name === 'x-ratelimit-limit-requests') throw new Error('private-value')
    return name === 'x-ratelimit-remaining-project-tokens' ? '100' : null
  } }, now)
  assert.deepEqual(result, { metrics: [row('rateProject', 'remaining', 100)], incomplete: true })
  assert.equal(new Set(seen).size, seen.length)
  for (const name of seen) {
    assert.match(name, /^(?:x-ratelimit-(?:remaining|limit|reset)-(?:requests|tokens|project-tokens)|anthropic-ratelimit-(?:requests|tokens|input-tokens|output-tokens)-(?:remaining|limit|reset))$/)
  }
  const unsafe = Object.create({ 'x-ratelimit-limit-requests': '60' })
  Object.defineProperty(unsafe, 'Authorization', { enumerable: true, get () { throw new Error('private-token') } })
  Object.defineProperty(unsafe, 'x-ratelimit-limit-tokens', { enumerable: true, get () { throw new Error('private-token') } })
  assert.deepEqual(rateMetrics(unsafe, now), { metrics: [], incomplete: true })
  assert.deepEqual(rateMetrics({
    'Retry-After': '60', 'X-RateLimit-Remaining': '60', 'anthropic-priority-input-tokens-remaining': '1000',
    'x-ratelimit-remaining-project-requests': '500', 'anthropic-ratelimit-credit-remaining': '100',
    'Authorization': 'private-token', 'set-cookie': 'private-value',
  }, now), { metrics: [] })
})

test('成功响应可以只有限流数据，业务错误与 HTTP 错误不接收旧数值也不额外重试', async () => {
  const provider = { ...presetDraft('auto', { token: 'private-key' }), id: 'p_fixture1', url: 'https://fixture.invalid/usage' }
  const headers = {
    'x-ratelimit-remaining-tokens': '1250', 'x-ratelimit-reset-tokens': '60s',
    'Retry-After': '2', 'set-cookie': 'private-value',
  }
  for (const [status, data, ok] of [
    [200, {}, true], [200, { success: false }, false], [200, { error: 'private-value' }, false],
    [400, {}, false], [401, {}, false], [429, {}, false], [503, {}, false],
  ]) {
    const calls = []
    const runner = createRunner({ now: () => now, fetchImpl: async address => {
      calls.push(String(address))
      return Response.json(data, { status, headers })
    } })
    const result = await runner.queryProvider(provider)
    assert.deepEqual(calls, [provider.url])
    assert.equal(result.ok, ok)
    assert.deepEqual(result.metrics ?? [], ok
      ? [row('rateTokens', 'remaining', 1250), row('rateTokens', 'resetAt', epoch + 60)]
      : [])
    assert.doesNotMatch(JSON.stringify(result), /private-key|private-value/)
  }
})
