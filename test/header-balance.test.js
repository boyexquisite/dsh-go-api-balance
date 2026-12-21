// 响应头取余额（2026-12-06）：少数站点的余额只在响应头里，JSON 体拿不到。
// OpenKodo 是第一个遇到的：credits 只在 x-openkodo-credits-remaining-micros 上，
// 它的 dashboard 端点 /api/auth/me 只认浏览器 cookie，API key 打不进去。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRunner } from '../lib/query.js'
import { validateProvider } from '../lib/config.js'
import { headerNameOf } from '../lib/extract.js'
import exampleRequest from '../examples/openkodo-balance-request.json' with { type: 'json' }

const CREDITS = 'x-openkodo-credits-remaining-micros'

function makeProvider (overrides = {}) {
  return {
    id: 'p_openkodo1',
    name: 'OpenKodo',
    preset: 'custom',
    url: 'https://api.openkodo.dev/v1/chat/completions',
    method: 'POST',
    authType: 'bearer',
    secret: 'ok_live_test_key',
    secretHeader: 'X-API-Key',
    secretParam: 'key',
    username: '',
    loginUrl: '',
    tokenPath: 'data.token',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    headersText: '',
    bodyText: JSON.stringify(exampleRequest),
    balancePath: `@header:${CREDITS}`,
    currencyPath: '',
    detailPaths: [],
    usageFields: [],
    extraUrl: '',
    extraFields: [],
    divisor: 1000000,
    multiplier: 1,
    symbol: '$',
    decimals: 2,
    enabled: true,
    ...overrides,
  }
}

function responseOf (status, body, headers) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: headers === undefined ? undefined : new Headers(headers),
    text: async () => text,
  }
}

// ---------- 纯函数 ----------

test('headerNameOf 只认 @header: 开头的小写名字', () => {
  assert.equal(headerNameOf(`@header:${CREDITS}`), CREDITS)
  assert.equal(headerNameOf(`  @header:${CREDITS}  `), CREDITS)
  // 大小写收口：HTTP 头本来就不区分大小写
  assert.equal(headerNameOf('@header:X-OpenKodo-Credits-Remaining-Micros'), CREDITS)
  // 普通路径、表达式、空名字、非法字符都不算
  assert.equal(headerNameOf('data.balance'), null)
  assert.equal(headerNameOf('100 - used_percent'), null)
  assert.equal(headerNameOf('@header:'), null)
  assert.equal(headerNameOf('@header:   '), null)
  assert.equal(headerNameOf('@header:has space'), null)
  assert.equal(headerNameOf('@header:bad\nname'), null)
  assert.equal(headerNameOf('@Header:x'), null)
  assert.equal(headerNameOf(null), null)
  assert.equal(headerNameOf(123), null)
})

test('headerNameOf 拒绝超长名字', () => {
  assert.equal(headerNameOf('@header:' + 'a'.repeat(128)), 'a'.repeat(128))
  assert.equal(headerNameOf('@header:' + 'a'.repeat(129)), null)
})

// ---------- 取数 ----------

test('余额从响应头取，按 divisor 换算', async () => {
  const runner = createRunner({
    fetchImpl: async () => responseOf(200, { choices: [] }, { [CREDITS]: '246150186' }),
    now: () => 1700000000000,
  })
  const result = await runner.queryProvider(makeProvider())
  assert.equal(result.ok, true)
  assert.equal(result.error, null)
  assert.equal(result.balance, 246150186)
  assert.equal(result.symbol, '$')
  assert.equal(result.decimals, 2)
})

test('OpenKodo 旧模型返回 403，替换请求体后用原密钥取到余额头', async () => {
  const retired = 'deepseek-v4.1-flash-1017'
  assert.ok(exampleRequest.model && exampleRequest.model !== retired)
  assert.deepEqual(exampleRequest.messages, [{ role: 'user', content: '1' }])
  const provider = makeProvider({ bodyText: JSON.stringify({ ...exampleRequest, model: retired }) })
  const calls = []
  const runner = createRunner({ fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url: String(url), method: init.method, auth: new Headers(init.headers).get('authorization'), body })
    return body.model === exampleRequest.model
      ? responseOf(200, '', { [CREDITS]: '42350000' })
      : responseOf(403, {})
  } })

  const denied = await runner.queryProvider(provider)
  assert.equal(denied.balance, null)
  assert.equal(denied.error, '没有权限访问这个接口')

  const edit = validateProvider({ ...provider, secret: '', bodyText: JSON.stringify(exampleRequest) },
    { existing: provider, allowSecretReuse: true })
  assert.equal(edit.ok, true)
  const recovered = await runner.queryProvider(edit.provider)
  assert.equal(recovered.ok, true)
  assert.equal(recovered.error, null)
  assert.equal(recovered.balance, 42350000)
  assert.deepEqual(calls.map(call => call.body.model), [retired, exampleRequest.model])
  for (const { url, method, auth, body } of calls) {
    assert.equal(url, provider.url)
    assert.equal(method, 'POST')
    assert.equal(auth, `Bearer ${provider.secret}`)
    assert.equal(body.max_tokens, 1)
  }
})

test('响应头模式不解析 body：body 不是 JSON 也照样拿到余额', async () => {
  // 有的站回 SSE、空体或者 HTML，余额却在头上；按「返回的不是 JSON」挡掉就白瞎了
  const runner = createRunner({
    fetchImpl: async () => responseOf(200, 'data: {"partial":true', { [CREDITS]: '999000000' }),
  })
  const result = await runner.queryProvider(makeProvider())
  assert.equal(result.ok, true)
  assert.equal(result.balance, 999000000)
})

test('头里没有这个字段时报错，而不是静默显示 —', async () => {
  const runner = createRunner({
    fetchImpl: async () => responseOf(200, {}, { other: '1' }),
  })
  const result = await runner.queryProvider(makeProvider())
  assert.equal(result.ok, false)
  assert.equal(result.balance, null)
  assert.match(result.error, /返回头里没有这个字段/)
})

test('balanceOptional 时缺头不算错误', async () => {
  const runner = createRunner({
    fetchImpl: async () => responseOf(200, {}, {}),
  })
  const result = await runner.queryProvider(makeProvider({ balanceOptional: true }))
  assert.equal(result.ok, true)
  assert.equal(result.balance, null)
})

test('响应对象没有 headers 时说人话，不抛 TypeError', async () => {
  const runner = createRunner({
    fetchImpl: async () => responseOf(200, {}),
  })
  const result = await runner.queryProvider(makeProvider())
  assert.equal(result.ok, false)
  assert.match(result.error, /没有返回响应头/)
})

test('头里的值不是数字时报错', async () => {
  const runner = createRunner({
    fetchImpl: async () => responseOf(200, {}, { [CREDITS]: 'n/a' }),
  })
  const result = await runner.queryProvider(makeProvider())
  assert.equal(result.ok, false)
  assert.match(result.error, /返回头里没有这个字段/)
})

test('响应头模式失败时不会把 Headers 带进结果缓存', async () => {
  const runner = createRunner({
    fetchImpl: async () => responseOf(200, {}, { [CREDITS]: '5', 'set-cookie': 'session=secret' }),
  })
  const result = await runner.queryProvider(makeProvider())
  const seen = new Set()
  JSON.stringify(result, (key, value) => {
    if (typeof value === 'string') seen.add(value)
    return value
  })
  assert.equal(seen.has('session=secret'), false)
  assert.equal(Object.hasOwn(result, 'headers'), false)
})

// ---------- 配置校验 ----------

test('validateProvider 接受 @header: 形式的余额路径', () => {
  const outcome = validateProvider({
    name: 'OpenKodo',
    url: 'https://api.openkodo.dev/v1/chat/completions',
    method: 'POST',
    authType: 'bearer',
    secret: 'ok_live_test_key',
    bodyText: JSON.stringify(exampleRequest),
    balancePath: `@header:${CREDITS}`,
  })
  assert.deepEqual(outcome.errors, undefined)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.provider.balancePath, `@header:${CREDITS}`)
})

test('validateProvider 仍然拒绝写坏的余额路径', () => {
  const bad = ['@header:', '@header:has space', '@header:bad\nname', 'data..balance', 'balance_infos[0].']
  for (const balancePath of bad) {
    const outcome = validateProvider({
      name: 'OpenKodo',
      url: 'https://api.openkodo.dev/v1/chat/completions',
      method: 'POST',
      authType: 'bearer',
      secret: 'ok_live_test_key',
      balancePath,
    })
    assert.equal(outcome.ok, false, `${balancePath} 应该被拒绝`)
    assert.ok(outcome.errors.balancePath, `${balancePath} 应该报 balancePath`)
  }
})

test('明细还是 JSON 路径：@header: 写进明细不给过', () => {
  const outcome = validateProvider({
    name: 'OpenKodo',
    url: 'https://api.openkodo.dev/v1/chat/completions',
    method: 'POST',
    authType: 'bearer',
    secret: 'ok_live_test_key',
    balancePath: `@header:${CREDITS}`,
    detailPaths: [{ label: '已用', path: `@header:${CREDITS}` }],
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.errors.balancePath, undefined)
  assert.ok(outcome.errors.detailPaths, '明细里写 @header: 应该报错')
})
