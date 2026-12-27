import assert from 'node:assert/strict'
import test from 'node:test'
import { createRunner } from '../lib/query.js'
import { ACE_APPLICATIONS_URL, ACE_LEGACY_URL, presetDraft } from '../lib/presets.js'

// 固定为上海 12 月 28 日零点后，验证日界线不依赖测试机所在时区。
const NOW = Date.parse('2026-12-27T16:03:00Z')
const BASE = 'https://api.example.test'
const APPLICATION_ID = 'cafefeed-0011-2233-4455-66778899abcd'

async function query (preset, payload, overrides = {}) {
  const draft = presetDraft(preset, { base: BASE, token: 'mock' })
  const provider = { ...draft, id: 'p', url: draft.url || BASE + '/balance', authType: 'bearer', ...overrides }
  const calls = []
  const runner = createRunner({
    now: () => NOW,
    fetchImpl: async (url, init) => {
      calls.push(url)
      const json = typeof payload === 'function' ? await payload(url, init) : payload
      return json instanceof Response ? json : new Response(JSON.stringify(json))
    },
  })
  const result = await runner.queryProvider(provider)
  return { result, calls }
}

test('自动模板默认只请求填写的一个地址，无固定货币；保留零值与不可用状态', async () => {
  const draft = presetDraft('auto', { token: 'mock' })
  assert.equal(draft.preset, 'auto')
  for (const key of ['name', 'url', 'balancePath', 'symbol', 'usageUrl', 'extraUrl']) assert.equal(draft[key], '')
  assert.equal(draft.method, 'GET')
  assert.equal(draft.authType, 'bearer')
  assert.equal(draft.secret, 'mock')
  const { result, calls } = await query('auto', { data: {
    balance: '0', currency: 'USD', is_available: false, credit: null, secret: 'never-store-this',
  } })
  assert.deepEqual(calls, [BASE + '/balance'])
  assert.equal(result.ok, true)
  assert.deepEqual(result.metrics, [
    { key: 'balance', value: 0, unit: 'USD', group: '' },
    { key: 'availableFlag', value: false, unit: '', group: '' },
  ])
  assert.ok(!JSON.stringify(result).includes('never-store-this'))
})

test('自动模板空响应提示手工路径；手工字段可独立成功，普通模板仍只读配置的字段', async () => {
  const payload = { data: { custom_fee: 0, note: 'not-a-metric' } }
  const missing = await query('auto', payload)
  assert.equal(missing.result.ok, false)
  assert.match(missing.result.error, /未返回可识别.*取值路径/)
  for (const overrides of [
    { balancePath: 'data.custom_fee' },
    { detailPaths: [{ label: '自定义', path: 'data.custom_fee' }] },
    { usageFields: [{ label: '自定义', path: 'data.custom_fee' }] },
    { extraUrl: BASE + '/extra', extraFields: [{ label: '自定义', path: 'data.custom_fee' }] },
  ]) {
    const { result } = await query('auto', payload, overrides)
    assert.equal(result.ok, true)
    assert.deepEqual(result.metrics, [])
  }
  const manual = await query('custom', { balance: '1', total_balance: 100 }, { balancePath: 'balance' })
  assert.equal(manual.result.balance, 1)
  assert.equal(manual.result.metrics, undefined)
})

test('HTTP 200 的明确业务失败使主查询失败，不能带出金额、用量和上游文案', async () => {
  for (const bad of [{ success: false }, { ok: 'false' }, { status: 'failed' }, { code: 401 }, { error: { message: 'private' } }]) {
    const { result } = await query('custom', { ...bad, balance: 99, requests: 5, message: 'private' }, {
      balancePath: 'balance', usageFields: [{ label: '调用', path: 'requests' }],
    })
    assert.equal(result.ok, false)
    assert.match(result.error, /业务错误/)
    assert.equal(result.balance, null)
    assert.deepEqual(result.usage, [])
    assert.ok(!JSON.stringify(result).includes('private'))
  }
})

test('登录接口明确失败时不复用响应中残留的 token', async () => {
  const { calls, result } = await query('custom', { success: false, data: { token: 'stale' } }, {
    authType: 'login', username: 'mock', loginUrl: BASE + '/login', balancePath: 'balance',
    usageUrl: BASE + '/usage', usageFields: [{ label: '用量', path: 'count' }],
    extraUrl: BASE + '/extra', extraFields: [{ label: '附加', path: 'count' }],
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /登录失败/)
  assert.deepEqual(calls, [BASE + '/login'])
})

test('响应头余额直接取消无限正文，不受大 content-length 或挂起 cancel 影响，附加接口仍读 JSON', async () => {
  let canceled = 0
  const { result } = await query('custom', (url) => {
    if (url.endsWith('/usage')) return { count: 2 }
    const body = new ReadableStream({ cancel () { canceled++; return new Promise(() => {}) } })
    return new Response(body, { headers: {
      'content-length': '500000000', 'content-type': 'text/event-stream', 'x-balance': '0', 'set-cookie': 'private',
    } })
  }, { balancePath: '@header:x-balance', usageUrl: BASE + '/usage', usageFields: [{ label: '用量', path: 'count' }] })
  assert.equal(result.ok, true)
  assert.equal(canceled, 1)
  assert.equal(result.balance, 0)
  assert.deepEqual(result.usage, [{ label: '用量', value: 2 }])
  assert.ok(!JSON.stringify(result).includes('private'))
})

test('可选接口分别标记 HTTP、业务、网络和解析错误，主余额和其他成功字段不丢', async () => {
  for (const fail of ['usage', 'extra']) {
    for (const error of [
      () => ({ success: false, count: 99, error: 'private' }),
      () => new Response('oops', { status: 500 }),
      () => new Response('not json'),
      () => { throw new Error('private') },
    ]) {
      const { result } = await query('custom', (url) => {
        if (url.endsWith(fail)) return error()
        return { balance: 12, count: 0 }
      }, {
        balancePath: 'balance', usageUrl: BASE + '/usage', usageFields: [{ label: '用量', path: 'count' }],
        extraUrl: BASE + '/extra', extraFields: [{ label: '附加', path: 'count' }],
      })
      assert.equal(result.ok, true)
      assert.equal(result.balance, 12)
      assert.equal(result.error, null)
      assert.deepEqual(result.partial, [fail])
      assert.deepEqual(result[fail], [])
      assert.equal(result[fail === 'usage' ? 'extra' : 'usage'][0].value, 0)
      assert.ok(!JSON.stringify(result).includes('private'))
    }
  }
})

test('DeepSeek 多币种独立保留，不可用不等于报错，空钱包不补 0', async () => {
  const { result } = await query('deepseek', {
    is_available: false,
    balance_infos: [
      { currency: 'CNY', total_balance: 0, topped_up_balance: '0', granted_balance: null },
      { currency: 'USD', total_balance: '12.5', topped_up_balance: '10', granted_balance: 2.5 },
    ],
  })
  assert.equal(result.ok, true)
  assert.equal(result.availableFlag, false)
  assert.equal(result.balance, 0)
  assert.equal(result.currency, 'CNY')
  assert.equal(result.partial, undefined)
  assert.deepEqual(result.wallets, [
    { currency: 'CNY', balance: 0, topped: 0 },
    { currency: 'USD', balance: 12.5, topped: 10, gift: 2.5 },
  ])
  const empty = await query('deepseek', { is_available: false, balance_infos: [] })
  assert.equal(empty.result.ok, true)
  assert.equal(empty.result.availableFlag, false)
  assert.equal(empty.result.balance, null)
  assert.deepEqual(empty.result.wallets, [])
})

test('MiMo 只合并同一钱包的现金和赠金，保留不完整的分项，旧字段同步到第一笔完整余额', async () => {
  const { result } = await query('mimo', { is_available: true, balance_infos: [
    { currency: 'CNY', cash_balance: 100, gift_balance: null },
    { currency: 'USD', cash_balance: '1.25', gift_balance: 3, total_available: 54.25, credit_available: '50', frozen_balance: 0 },
    { currency: 'CNY', cash_balance: 20, gift_balance: 4 },
  ] })
  assert.equal(result.ok, true)
  assert.equal(result.availableFlag, true)
  assert.equal(result.balance, 4.25)
  assert.equal(result.currency, 'USD')
  assert.equal(result.details[0].value, 1.25)
  assert.deepEqual(result.wallets, [
    { currency: 'CNY', balance: null, cash: 100 },
    { currency: 'USD', balance: 4.25, cash: 1.25, gift: 3, credit: 50, frozen: 0, includingCredit: 54.25 },
    { currency: 'CNY', balance: 24, cash: 20, gift: 4 },
  ])
  assert.deepEqual(result.partial, ['wallets'])
})

function application (unit = 'Credit', remaining = 10, attributes = {}) {
  return { id: APPLICATION_ID, type: 'Usage', disabled: false, service: { unit }, remaining_amount: remaining, ...attributes }
}

function ace (items, report, overrides = {}, count = items.length) {
  return query('acedata', (url) => url.includes('/applications/') ? { count, items } : report, overrides)
}

function sevenDays () {
  const items = Array.from({ length: 7 }, (_, i) => ({
    date: '2026-12-' + (22 + i), amount: i, api_id: 'a',
  }))
  items.push({ date: '2026-12-24', amount: 0.25, api_id: 'b' })
  return { total: 21.25, requests: 35, items: items.reverse() }
}

test('Ace 新旧默认地址均只查本人；有效应用过滤后按 ID 限定，并按上海自然日对齐七天明细', async () => {
  for (const url of [ACE_LEGACY_URL, ACE_APPLICATIONS_URL]) {
    const { result, calls } = await ace([
      application('Token', 500, { expired_at: '2026-12-27T16:03:00Z' }),
      application('Call', 12, { disabled: true }),
      application('Credit', '0.75', { id: APPLICATION_ID, used_amount: 0, access_token: 'private' }),
    ], sevenDays(), { url })
    assert.equal(calls.length, 2)
    assert.equal(calls[0], ACE_APPLICATIONS_URL)
    const params = new URL(calls[1]).searchParams
    assert.equal(params.get('application_id'), APPLICATION_ID)
    assert.equal(params.get('created_at_from'), '2026-12-21T16:00:00Z')
    assert.equal(params.get('created_at_to'), '2026-12-27T16:03:00Z')
    assert.equal(params.get('timezone'), 'Asia/Shanghai')
    assert.equal(result.ok, true)
    assert.equal(result.balance, 0.75)
    assert.equal(result.partial, undefined)
    assert.deepEqual(result.applications, [{ unit: 'points', remaining: 0.75, used: 0 }])
    assert.deepEqual(result.details, [{ label: '累计消耗', value: 0 }, { label: '应用数', kind: 'count', value: 1 }])
    assert.deepEqual(result.usage.map((row) => row.value), [35, 21.25])
    assert.deepEqual(result.dailySpend, [0, 1, 2.25, 3, 4, 5, 6])
    assert.ok(!JSON.stringify(result).includes('private'))
    assert.ok(!JSON.stringify(result).includes(APPLICATION_ID))
  }
})

test('Ace 多应用不推算共享池或跨单位合计，保留调用次数及各自的余额和已用', async () => {
  const second = 'cafefeed-0011-2233-4455-667788990000'
  for (const [unit, code] of [['Calls', 'calls'], ['Tokens', 'tokens'], ['Credit', 'points']]) {
    const { result, calls } = await ace([
      application('Credit', 1, { used_amount: 2, id: APPLICATION_ID }),
      application(unit, 100, { id: second, used_amount: 99 }),
    ], sevenDays())
    assert.equal(result.balance, null)
    assert.equal(result.dailySpend, undefined)
    assert.deepEqual(result.applications, [
      { unit: 'points', remaining: 1, used: 2 }, { unit: code, remaining: 100, used: 99 },
    ])
    assert.deepEqual(result.details, [{ label: '应用数', value: 2, kind: 'count' }])
    assert.deepEqual(result.usage.map((row) => row.value), [35])
    assert.deepEqual(new URL(calls[1]).searchParams.getAll('application_id'), [APPLICATION_ID, second])
  }
})

test('Ace 未取全、异常行、未知单位、全停用时不冒充合计，不把缺失当成零', async () => {
  const app = application('Credit', -0.5)
  for (const [items, count] of [
    [[app], 101],
    [[app, application('Call', null)], 2],
    [[app, application('Credit', 5, { expired_at: '???' })], 2],
    [[app, application('Credit', 5, { type: 'Unknown' })], 2],
  ]) {
    const { result, calls } = await ace(items, sevenDays(), {}, count)
    assert.deepEqual(result.partial, ['applications', 'usage'])
    assert.deepEqual(result.applications, [{ unit: 'points', remaining: -0.5 }])
    assert.deepEqual(result.details, [])
    assert.equal(result.balance, null)
    assert.equal(result.dailySpend, undefined)
    assert.deepEqual(result.usage, [])
    assert.deepEqual(calls, [ACE_APPLICATIONS_URL])
  }
  const unknown = await ace([application('unknown', 4)], sevenDays())
  assert.deepEqual(unknown.result.partial, ['unit'])
  assert.deepEqual(unknown.result.applications, [{ unit: '', remaining: 4 }])
  assert.equal(unknown.result.dailySpend, undefined)
  const inactive = await ace([application('Credit', 4, { disabled: true })], sevenDays())
  assert.equal(inactive.result.balance, null)
  assert.deepEqual(inactive.result.applications, [])
  assert.deepEqual(inactive.calls, [ACE_APPLICATIONS_URL])
})

test('Ace 通用应用没有服务对象时保留余额与原始消耗，不伪造积分或每日明细', async () => {
  const global = application('Credit', 12.5, { service: null, scope: 'Global', used_amount: 45 })
  for (const total of [0, 1.235, null]) {
    const { result } = await ace([global], { total, requests: 0, items: [] })
    assert.equal(result.partial, undefined)
    assert.deepEqual(result.applications, [{ global: true, unit: '', remaining: 12.5, used: 45 }])
    assert.equal(result.dailySpend, undefined)
    // 与其它用量接口保持同一缓存格式。null 交给视图隐藏，绝不改写成零。
    assert.deepEqual(result.usage.map(row => row.value), [0, total])
  }
  const mixed = await ace([global, application('Credit', 2, { id: 'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff' })], sevenDays())
  assert.equal(mixed.result.balance, null)
  assert.deepEqual(mixed.result.usage.map(row => row.value), [35])
})

test('Ace 管理员也不能无范围地查询全站统计，账号冲突、无 UUID 或重复应用都不发聚合请求', async () => {
  for (const id of [undefined, 'not-an-id', APPLICATION_ID + '&user_id=other']) {
    const { calls, result } = await ace([application('Credit', 1, { id })], sevenDays())
    assert.deepEqual(calls, [ACE_APPLICATIONS_URL])
    assert.equal(result.balance, 1)
    assert.deepEqual(result.partial, ['usage'])
    assert.deepEqual(result.usage, [])
  }
  const repeated = await ace([application(), application()], sevenDays())
  assert.deepEqual(repeated.calls, [ACE_APPLICATIONS_URL])
  assert.deepEqual(repeated.result.partial, ['applications', 'usage'])
  const users = await ace([
    application('Credit', 1, { user_id: '11111111-1111-1111-1111-111111111111' }),
    application('Credit', 1, { user_id: '22222222-2222-2222-2222-222222222222' }),
  ], sevenDays())
  assert.deepEqual(users.calls, [ACE_APPLICATIONS_URL])
  assert.equal(users.result.ok, false)
  assert.equal(users.result.balance, null)
  assert.ok(!JSON.stringify(users.result).includes('11111111'))
})

test('Ace 日期、重复分组、单日数值或合计无法核验就只展示接口汇总', async () => {
  for (const change of [
    (report) => { report.items.pop() },
    (report) => { report.items[0].api_id = 'a' },
    (report) => { report.items[1].date = '2026-12-21' },
    (report) => { report.items[1].amount = -1 },
    (report) => { report.items[1].amount = false },
    (report) => { report.total = 123 },
    (report) => { report.items = [] },
  ]) {
    const report = sevenDays()
    change(report)
    const { result } = await ace([application()], report)
    assert.equal(result.ok, true)
    assert.equal(result.balance, 10)
    assert.equal(result.dailySpend, undefined)
    assert.deepEqual(result.usage.map((row) => row.value), [35, report.total])
  }
})

test('Ace 自定义地址、参数均不重写，不向自定义地址附加应用 ID', async () => {
  const main = ACE_LEGACY_URL + '&order=id'
  const report = BASE + '/usage?custom=1'
  const { result, calls } = await ace([application('Credit', 1, { id: APPLICATION_ID })], sevenDays(),
    { url: main, usageUrl: report })
  assert.deepEqual(calls, [main, report])
  assert.equal(result.dailySpend, undefined)
  assert.equal(result.balance, 1)
  assert.deepEqual(result.usage.map((row) => row.value), [35])
  const canonicalUsage = await ace([application()], sevenDays(), { url: main })
  assert.deepEqual(canonicalUsage.calls, [main])
  assert.deepEqual(canonicalUsage.result.partial, ['usage'])
})

test('Ace 默认接口认证失败和无权时不发用量请求，不把应用标识发给其它站点', async () => {
  const failed = await query('acedata', { error: 'private', access_token: 'private' }, { authType: 'login' })
  assert.equal(failed.result.ok, false)
  assert.deepEqual(failed.calls, [presetDraft('acedata').loginUrl])
  const denied = await query('acedata', () => new Response('', { status: 403 }))
  assert.deepEqual(denied.calls, [ACE_APPLICATIONS_URL])
  assert.equal(denied.result.ok, false)
  const blocked = await ace([application()], sevenDays(), { authType: 'query', secretParam: 'application_id' })
  assert.equal(blocked.calls.length, 1)
  assert.deepEqual(blocked.result.partial, ['usage'])
  assert.equal(blocked.result.dailySpend, undefined)
  const conflict = await ace([application()], sevenDays(), { authType: 'query', secretParam: 'user_id' })
  assert.deepEqual(conflict.calls, [])
  assert.equal(conflict.result.ok, false)
})

test('Ace 官方接口同源跳转丢掉账户或应用过滤条件，也不能继续无范围查询', async () => {
  for (const main of [true, false]) {
    const { calls, result } = await query('acedata', (url) => {
      if (!main && url.includes('/applications/')) return { count: 1, items: [application()] }
      return new Response('', { status: 302, headers: { location: new URL(url).pathname } })
    })
    assert.equal(calls.length, main ? 1 : 2)
    if (main) {
      assert.equal(result.ok, false)
      assert.match(result.error, /查询范围/)
    } else {
      assert.equal(result.balance, 10)
      assert.deepEqual(result.partial, ['usage'])
    }
  }
})

test('new-api 未知币种、错误状态和非法换算率，保留原始额度，显式关闭自动单位时不调用状态接口', async () => {
  for (const status of [
    { success: false, data: { quota_per_unit: 500000 } },
    { data: { quota_display_type: 'EUR', display_in_currency: true, quota_per_unit: 500000 } },
    { data: { quota_display_type: 'USD', display_in_currency: true, quota_per_unit: false } },
    { data: { quota_display_type: 'CNY', display_in_currency: true, quota_per_unit: 100, usd_exchange_rate: true } },
  ]) {
    const { result } = await query('newapi', (url) => url.endsWith('/status') ? status : { data: { quota: 500 } },
      { usageUrl: '', extraUrl: '' })
    assert.equal(result.ok, true)
    assert.equal(result.balance, 500)
    assert.equal(result.unit, null)
    assert.deepEqual(result.partial, ['unit'])
  }
  const manual = await query('newapi', { data: { quota: 0 } }, { autoUnit: false, usageUrl: '', extraUrl: '' })
  assert.deepEqual(manual.calls, [BASE + '/api/user/self'])
  assert.equal(manual.result.partial, undefined)
})

function subscriptions (list) {
  return query('newapi', (url) => url.endsWith('/subscription/self')
    ? { data: { subscriptions: list.map((subscription) => ({ subscription })) } }
    : { data: { quota: 100 } }, { autoUnit: false, usageUrl: '' })
}

test('new-api 剔除过期、取消、尚未生效的套餐，并选择最早有效到期日', async () => {
  const now = NOW / 1000
  const { result } = await subscriptions([
    { amount_total: 0, amount_used: 10000, status: 'expired' },
    { amount_total: 500, amount_used: 300, status: 'cancelled' },
    { amount_total: 40, amount_used: 20, end_time: now },
    { amount_total: 60, amount_used: 60, start_time: now + 123 },
    { amount_total: 10, amount_used: 5, end_time: now + 10000 },
    { amount_total: 6, amount_used: 0, end_time: (now + 3600) * 1000 },
  ])
  assert.deepEqual(result.extra.map((row) => row.value), [11, now + 3600, 16, 5])
  assert.equal(result.partial, undefined)
})

test('new-api 无限与有限套餐共存时分别展示，不抵扣无限套餐的用量', async () => {
  const { result } = await subscriptions([
    { amount_total: 0, amount_used: 10000, status: 'active' },
    { amount_total: 100, amount_used: 20, status: 'active', end_time: 0 },
  ])
  assert.deepEqual(result.extra, [
    { label: '限额套餐剩余', value: 80, kind: 'money' },
    { label: '不限量套餐', value: 1, kind: 'count' },
    { label: '限额套餐总量', value: 100, kind: 'money' },
    { label: '限额套餐已用', value: 20, kind: 'money' },
  ])
  const unlimited = await subscriptions([{ amount_total: 0, amount_used: 1000 }])
  assert.deepEqual(unlimited.result.extra.map((row) => row.value), ['无限制', 1000])
})

test('new-api 订阅数据残缺时不伪造零用量、无限制或总额', async () => {
  const noUsed = await subscriptions([{ amount_total: 100 }])
  assert.deepEqual(noUsed.result.extra, [{ label: '订阅总量', value: 100, kind: 'money' }])
  for (const bad of [{ amount_total: null }, { amount_total: false }, { amount_total: '0x1' },
    { amount_total: 1, end_time: 'bad' }]) {
    const { result } = await subscriptions([bad, { amount_total: 0, amount_used: 30 }])
    assert.equal(result.ok, true)
    assert.deepEqual(result.extra, [])
    assert.deepEqual(result.partial, ['extra'])
  }
})

test('307 和 308 不重放余额 POST，GET 同源跳转仍正常，未泄露地址中的查询值', async () => {
  for (const code of [307, 308]) {
    const program = (url) => url.endsWith('/balance')
      ? new Response(null, { status: code, headers: { location: '/moved?key=redirect-credential' } })
      : { balance: 7 }
    const post = await query('custom', program, { method: 'POST', balancePath: 'balance', bodyText: '{"max_tokens":1}' })
    assert.equal(post.calls.length, 1)
    assert.equal(post.result.ok, false)
    assert.match(post.result.error, /停止 POST/)
    assert.doesNotMatch(JSON.stringify(post.result), /redirect-credential/)
    const get = await query('custom', program, { method: 'GET', balancePath: 'balance' })
    assert.equal(get.calls.length, 2)
    assert.equal(get.result.balance, 7)
  }
})

test('登录过期后 POST 不自动重发，下一次显式查询才重新取令牌', async () => {
  for (const status of [401, 403]) {
    const urls = []
    const runner = createRunner({
      fetchImpl: async (url) => {
        urls.push(url)
        return url.endsWith('/login') ? Response.json({ data: { token: 'local-only' } }) : new Response(null, { status })
      },
    })
    const provider = {
      ...presetDraft('custom'), method: 'POST', url: BASE + '/balance',
      authType: 'login', loginUrl: BASE + '/login', username: 'dummy', secret: 'dummy',
      tokenPath: 'data.token', balancePath: 'balance',
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      const result = await runner.queryProvider(provider)
      assert.equal(result.ok, false)
      assert.match(result.error, /未自动重发 POST/)
      assert.equal(urls.filter((url) => url.endsWith('/login')).length, attempt)
      assert.equal(urls.filter((url) => url.endsWith('/balance')).length, attempt)
    }
  }
})

test('自动模式手工补明细时只留数字和合法币种，不把上游原文放进缓存', async () => {
  const { result } = await query('auto', { balance: 10, profile: { name: 'private-name', text: 'private-key', value: '0' } }, {
    currencyPath: 'profile.name',
    detailPaths: [{ label: '原文', path: 'profile.text' }, { label: '数字', path: 'profile.value' }],
  })
  assert.equal(result.ok, true)
  assert.doesNotMatch(JSON.stringify(result), /private-name|private-key/)
  assert.deepEqual(result.details.map((field) => field.value), [null, 0])
})

test('手工映射优先，避免同一余额同时显示换算值和原始值，其他等额字段保留', async () => {
  const { result } = await query('auto', {
    data: { balance: 1000, daily_cost: 1000, frozen_balance: 1000, currency: 'USD' },
  }, {
    balancePath: '$.data.balance', divisor: 100,
    detailPaths: [{ label: '冻结', path: 'data.frozen_balance' }],
  })
  assert.equal(result.balance, 1000)
  assert.equal(result.details[0].value, 1000)
  assert.deepEqual(result.metrics, [{ key: 'todayCost', group: '', value: 1000, unit: 'USD' }])
  const limit = await query('auto', { data: { limit_remaining: 6, usage_daily: 5 } }, { balancePath: 'data.limit_remaining' })
  assert.equal(limit.result.metrics[0]?.key, 'todayCost')
})

test('缺总额时仍显示真实的零值分项，不反推钱包总额', async () => {
  for (const [preset, key] of [['deepseek', 'topped_up_balance'], ['mimo', 'cash_balance']]) {
    const { result } = await query(preset, { balance_infos: [{ currency: 'USD', [key]: 0 }] })
    assert.equal(result.ok, true)
    assert.equal(result.balance, null)
    assert.equal(result.details[0].value, 0)
    assert.deepEqual(result.partial, ['wallets'])
  }
})
