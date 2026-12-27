// 属性回归：随机输入 × 不变量。固定种子的伪随机，跑几次都一样（失败可复现）。
// 这里守的都是「实现改了也不该破」的不变量，不是某次输出长什么样：
//   - 校验通过的东西一定安全（打码值、协议、上限、字段精度）；
//   - 纯函数不抛、只返回数字或 null；
//   - 展示层永远不出现 -0 / NaN / undefined 这类人工痕迹；
//   - 面板数据永远不带凭据，视图永远在 App 的节点/层数/字节预算内。
import test from 'node:test'
import assert from 'node:assert/strict'

import { validateProvider } from '../lib/config.js'
import { evalExpression, getByPath, validateExpression, validatePath } from '../lib/extract.js'
import { formatAmount, formatDetailValue, formatUsage } from '../lib/format.js'
import { isSafeUrl } from '../lib/url.js'
import { createState, emptyForm, panelData, panelView } from '../lib/view.js'

// ---------- 固定种子的随机源 ----------
function makeRandom (seed = 20261212) {
  let state = seed
  const next = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
  const pick = (list) => list[Math.floor(next() * list.length)]
  const int = (max) => Math.floor(next() * max)
  return { next, pick, int }
}

const WEIRD = [
  '', ' ', '\n', ' https://a.com ', 'https://a.com\n@evil.com', 'https://a.com\t/x',
  'http://127.0.0.1:8080/x', 'ftp://a.com', 'https://', 'https://a.com/?token=abc',
  'https://a.com/?token=***', '***', 'x'.repeat(300), '中文标签', 'a=b=c',
  '𠮷'.repeat(30), 'https://a.com/𠮷', '//a.com', 'HTTP://A.COM', 'https://[::1]:9/x',
]

function rows (rnd, count) {
  return Array.from({ length: count }, () => ({
    label: rnd.next() < 0.2 ? '' : rnd.pick(WEIRD),
    path: rnd.next() < 0.3 ? rnd.pick(WEIRD) : rnd.pick(['data.x', 'items[].v', 'a - b', '100 - a', 'data[].x']),
    kind: rnd.pick(['money', 'count', 'text', 'date', 'datetime', 'percent', 'amount', undefined, 'nope']),
    decimals: rnd.int(6),
    zeroIsUnlimited: rnd.next() < 0.3,
  }))
}

test('属性：validateProvider 通过的结果一定是安全的', () => {
  const rnd = makeRandom()
  for (let round = 0; round < 600; round++) {
    const draft = {
      name: rnd.pick(WEIRD),
      url: rnd.pick(WEIRD),
      method: rnd.pick(['GET', 'POST', 'get', '', rnd.pick(WEIRD)]),
      authType: rnd.pick(['bearer', 'header', 'query', 'cookie', 'basic', 'login', '', rnd.pick(WEIRD)]),
      secret: rnd.pick(['', 'sk-x', 'a\nb', '中文secret', 'x'.repeat(3000)]),
      secretHeader: rnd.pick(WEIRD),
      secretParam: rnd.pick(WEIRD),
      username: rnd.pick(WEIRD),
      loginUrl: rnd.pick(WEIRD),
      tokenPath: rnd.pick(WEIRD),
      tokenHeader: rnd.pick(WEIRD),
      tokenPrefix: rnd.pick(['Bearer ', '', 'x\ny', rnd.pick(WEIRD)]),
      headersText: rnd.pick(['', '{}', '[]', 'nope', '{"X-A":"b"}', '{"X-A":"中"}', '{"host":"a"}']),
      bodyText: rnd.pick(['', '{}', '[]', 'nope']),
      balancePath: rnd.pick(WEIRD),
      currencyPath: rnd.pick(WEIRD),
      detailPaths: rows(rnd, rnd.int(9)),
      usageUrl: rnd.pick(WEIRD),
      usageArrayPath: rnd.pick(WEIRD),
      usageFields: rows(rnd, rnd.int(6)),
      extraUrl: rnd.pick(WEIRD),
      extraFields: rows(rnd, rnd.int(6)),
      divisor: rnd.pick([1, 0, -1, 'x', 1e20, 0.0000001]),
      multiplier: rnd.pick([1, 0, '2', 1e13]),
      symbol: rnd.pick(['¥', '$', '%', '', '𠮷𠮷𠮷𠮷𠮷𠮷𠮷𠮷𠮷𠮷']),
      decimals: rnd.pick([0, 2, 4, 9, -1, 'x']),
      enabled: rnd.pick([true, false, 'on', 0]),
      autoUnit: rnd.pick([true, false, '1']),
      preset: rnd.pick(['custom', 'newapi', 'deepseek', 'openai-codex', 'nope']),
    }
    const out = validateProvider(draft, { existing: null, allowSecretReuse: true })
    assert.equal(typeof out.ok, 'boolean')
    if (!out.ok) {
      assert.ok(Object.keys(out.errors).length > 0, 'ok=false 时必须给出 errors')
      continue
    }
    const provider = out.provider
    // 打码值绝不能落盘（2026-11-28 第三轮复审 R3-2 的兜底）
    assert.equal(JSON.stringify(provider).includes('***'), false, `打码值写进了配置：${JSON.stringify(provider.url)}`)
    if (provider.preset !== 'openai-codex' && provider.url !== '') {
      assert.equal(isSafeUrl(provider.url), true, `校验通过但地址不安全：${provider.url}`)
    }
    for (const [key, limit] of [['detailPaths', 6], ['usageFields', 4], ['extraFields', 4]]) {
      assert.ok(provider[key].length <= limit, `${key} 超过上限`)
      for (const row of provider[key]) {
        assert.ok([...row.label].length <= 20, `${key} 标签超 20 字：${row.label}`)
        assert.equal(/[=\r\n]/.test(row.label), false, `${key} 标签含 = 或换行`)
        assert.equal(validateExpression(row.path), true, `${key} 路径不合法却通过了：${row.path}`)
      }
    }
    assert.ok(provider.decimals >= 0 && provider.decimals <= 4, `decimals 越界：${provider.decimals}`)
    assert.ok(provider.divisor > 0 && provider.multiplier > 0, '换算系数必须为正')
    if (provider.generation !== undefined) assert.equal(typeof provider.generation, 'string')
  }
})

test('属性：已保存的 provider 再走一次校验仍然等价（不漂移）', () => {
  const rnd = makeRandom(7)
  for (let round = 0; round < 200; round++) {
    const first = validateProvider({
      name: rnd.pick(['服务', 'relay', '𠮷𠮷']),
      url: rnd.pick(['https://a.example.com/x', 'http://127.0.0.1:8/x', 'https://b.example.com/?k=1']),
      authType: 'bearer',
      secret: 'sk-' + round,
      balancePath: rnd.pick(['data.x', 'a - b', '', 'items[].v']),
      usageFields: rnd.int(3) === 0 ? [] : [{ label: '用量', path: 'v', kind: 'count' }],
      detailPaths: rows(rnd, rnd.int(4)),
      extraFields: rows(rnd, rnd.int(4)),
      divisor: rnd.pick([1, 2, 500000]),
      multiplier: rnd.pick([1, 7.2]),
      symbol: rnd.pick(['¥', '$', '%', '']),
      decimals: rnd.pick([0, 1, 2, 4]),
      preset: rnd.pick(['custom', 'newapi', 'deepseek']),
    }, { existing: null, allowSecretReuse: true })
    if (!first.ok) continue
    const second = validateProvider(first.provider, { existing: first.provider, allowSecretReuse: true })
    assert.equal(second.ok, true, '已保存的配置必须继续合法')
    assert.deepEqual(second.provider, first.provider, '二次校验不该改动字段')
  }
})

test('属性：evalExpression 不抛错，只返回有限数字或 null', () => {
  const rnd = makeRandom(99)
  const paths = ['a', 'a.b', 'a[].b', 'a[0].b', 'a - b', '100 - a', 'a[].b + c[].d', '$.a.b', 'a[]', '[]', 'a..b', 'a[', 'a b', '', '__proto__.x', 'constructor.y']
  const randJson = (depth) => {
    const roll = rnd.next()
    if (depth > 3 || roll < 0.35) return rnd.pick([0, 1, -2.5, '3', 'x', null, undefined, true, {}, [], NaN, Infinity])
    if (roll < 0.6) return Array.from({ length: rnd.int(4) }, () => randJson(depth + 1))
    return Object.fromEntries(Array.from({ length: rnd.int(4) }, () => [rnd.pick(['a', 'b', 'c', '0']), randJson(depth + 1)]))
  }
  for (let round = 0; round < 2000; round++) {
    const json = randJson(0)
    const path = rnd.pick(paths)
    const value = evalExpression(json, path)
    if (value !== null) {
      assert.equal(typeof value, 'number', `${path} 返回了非数字`)
      assert.ok(Number.isFinite(value), `${path} 返回了非有限数`)
    }
    assert.doesNotThrow(() => getByPath(json, path))
  }
})

test('属性：普通路径与 $. 前缀等价；原型链上的键不算命中', () => {
  const sample = { a: { b: [1, { c: 'x' }] } }
  assert.deepEqual(getByPath(sample, 'a.b[1].c'), getByPath(sample, '$.a.b[1].c'))
  assert.equal(validatePath('$.a.b'), true)
  // Object.hasOwn：原型上的东西取不到（防 __proto__ / constructor 走光）
  assert.equal(getByPath(sample, '__proto__'), undefined)
  assert.equal(getByPath(sample, 'constructor'), undefined)
  assert.equal(getByPath(sample, 'a.constructor.name'), undefined)
})

test('属性：路径解析可重复（缓存不串味）', () => {
  const sample = { a: { b: 1 }, a0: { b: 2 }, list: [{ v: 3 }, { v: 4 }] }
  for (let round = 0; round < 5; round++) {
    assert.equal(getByPath(sample, 'a.b'), 1)
    assert.equal(getByPath(sample, 'list[1].v'), 4)
    assert.equal(getByPath(sample, 'a0.b'), 2)
    assert.equal(getByPath(sample, 'list[].v'), undefined, '普通路径不支持 []')
    assert.equal(evalExpression(sample, 'list[].v'), 7)
    assert.equal(evalExpression(sample, 'list[].v'), 7, '同一表达式两次求值必须一致')
    assert.equal(validatePath('a.b'), true)
    assert.equal(validatePath('a['), false)
    assert.equal(validatePath('x'.repeat(300)), false, '超长路径必须是无效的')
  }
})

test('属性：格式化不出现 -0 / NaN / Infinity / undefined', () => {
  const values = [0, -0, 1, -1, 0.001, -0.001, 0.04, -0.04, 99.96, -99.96, 100 - 100.04,
    1e-7, 1e21, -1e21, 1234567.891, Number.MAX_SAFE_INTEGER, 12.5, -12.5]
  const units = [
    { symbol: '¥', decimals: 2, divisor: 1, multiplier: 1 },
    { symbol: '%', decimals: 0, divisor: 1, multiplier: 1 },
    { symbol: '%', decimals: 2, divisor: 500000, multiplier: 7.2 },
    { symbol: '', decimals: 4, divisor: 1, multiplier: 1 },
  ]
  const renderers = [
    ['formatAmount', (unit, value) => formatAmount(unit, value)],
    ['usage percent', (unit, value) => formatUsage(unit, { value, kind: 'percent' }, 'zh-CN')],
    ['usage amount', (unit, value) => formatUsage(unit, { value, kind: 'amount', decimals: 2 }, 'zh-CN')],
    ['usage count', (unit, value) => formatUsage(unit, { value, kind: 'count' }, 'zh-CN')],
    ['detail money', (unit, value) => formatDetailValue(unit, value, 'money')],
    ['detail count', (unit, value) => formatDetailValue(unit, value, 'count')],
  ]
  for (const unit of units) {
    for (const value of values) {
      for (const [name, render] of renderers) {
        const out = render(unit, value)
        assert.equal(typeof out, 'string', `${name} 必须返回字符串`)
        assert.equal(/NaN|Infinity|undefined|null/.test(out), false, `${name}(${value}) 输出了非法词：${out}`)
        // 舍入到零时不能带负号：-0 / -0.00 会让人以为「欠着点什么」
        assert.equal(/^-0(?:\.0+)?%?$/.test(out), false, `${name}(${value}) 输出了负零：${out}`)
      }
    }
  }
})

test('回归：舍入到零的负值（超额一点点）不显示成 -0', () => {
  // 100 - used_percent 在超额 0.04% 时就是 -0.04：以前 decimals=0 显示 -0%
  assert.equal(formatAmount({ symbol: '%', decimals: 0 }, 100 - 100.04), '>-0.1%')
  assert.equal(formatAmount({ symbol: '%', decimals: 2 }, 100 - 100.04), '-0.04%')
  assert.equal(formatUsage({ symbol: '$' }, { value: -0.4, kind: 'amount', decimals: 0 }, 'zh-CN'), '-0.4')
  assert.equal(formatUsage({ symbol: '$' }, { value: -0.001, kind: 'amount', decimals: 2 }, 'zh-CN'), '-0.001')
  assert.equal(formatUsage({ symbol: '%' }, { value: -0.04, kind: 'percent' }, 'zh-CN'), '>-0.1')
  // 正负对称：正方向的 <0.1 在负方向要有对应的 >-0.1，不能一边哨兵一边 -0
  assert.equal(formatUsage({ symbol: '%' }, { value: 0.04, kind: 'percent' }, 'zh-CN'), '<0.1')
  // 真的负数照旧带负号
  assert.equal(formatUsage({ symbol: '%' }, { value: -0.6, kind: 'percent' }, 'zh-CN'), '-0.6')
  assert.equal(formatUsage({ symbol: '$' }, { value: -12.5, kind: 'amount', decimals: 2 }, 'zh-CN'), '-12.5')
})

// ---------- 视图/数据预算 ----------
const CAPS_V2 = { components: ['form', 'textField', 'tabs', 'emptyState', 'list'] }
const countNodes = (value) => {
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countNodes(item), 0)
  if (!value || typeof value !== 'object') return 0
  const self = typeof value.type === 'string' ? 1 : 0
  let total = self
  for (const item of Object.values(value)) total += countNodes(item)
  return total
}
const depthOf = (value) => {
  if (Array.isArray(value)) return value.reduce((max, item) => Math.max(max, depthOf(item)), 0)
  if (!value || typeof value !== 'object') return 0
  if (typeof value.type !== 'string') {
    let max = 0
    for (const item of Object.values(value)) max = Math.max(max, depthOf(item))
    return max
  }
  let inner = 0
  for (const item of Object.values(value)) inner = Math.max(inner, depthOf(item))
  return inner + 1
}

function randomState (rnd) {
  const state = createState({ now: () => 1_767_000_000_000 })
  const count = rnd.int(30)
  state.config.providers = Array.from({ length: count }, (_, index) => ({
    id: `p_${String(index).padStart(8, '0')}`,
    name: rnd.pick(['', '名字', 'x'.repeat(40), '𠮷'.repeat(30)]),
    preset: rnd.pick(['custom', 'newapi', 'openai-codex']),
    url: rnd.pick(['https://a.example.com/x', 'https://b.example.com/api/user/self', '']),
    usageFields: rows(rnd, rnd.int(3)),
    detailPaths: rows(rnd, rnd.int(3)),
    symbol: rnd.pick(['¥', '%', '']),
    decimals: rnd.pick([0, 2, 4]),
    enabled: rnd.next() < 0.5,
    // 凭据：任何一份下发数据里都不许出现
    secret: 'sk-secret-must-not-leak',
    headersText: '{"X-K":"leak-header"}',
    bodyText: '{"p":"leak-body"}',
    generation: 'g1',
  }))
  state.results = Object.fromEntries(state.config.providers.map((provider) => [provider.id, {
    id: provider.id,
    ok: rnd.next() < 0.7,
    balance: rnd.next() < 0.2 ? null : (rnd.next() - 0.5) * 1e6,
    symbol: provider.symbol,
    decimals: provider.decimals,
    details: rows(rnd, rnd.int(3)),
    usage: rows(rnd, rnd.int(3)),
    extra: rows(rnd, rnd.int(3)),
    unit: null,
    error: rnd.next() < 0.3 ? '失败' : null,
    fetchedAt: 1_766_999_000_000,
    generation: 'g1',
  }]))
  state.formOpen = rnd.next() < 0.5
  state.form = {
    ...emptyForm(),
    name: rnd.pick(WEIRD),
    secret: 'sk-form-secret-must-not-leak',
    headersText: '{"X":"leak-form"}',
    detailText: rnd.pick(WEIRD),
    clipped: rnd.next() < 0.5,
  }
  state.page = rnd.int(5)
  return state
}

test('属性：任意状态下的视图/数据都在 App 预算内，且不带凭据', () => {
  const rnd = makeRandom(4242)
  for (let round = 0; round < 150; round++) {
    const state = randomState(rnd)
    const view = panelView(state, CAPS_V2)
    const data = panelData(state, CAPS_V2, { rows: rnd.next() < 0.5 })
    const viewJson = JSON.stringify(view)
    const dataJson = JSON.stringify(data)
    assert.ok(countNodes(view) <= 120, `视图节点超 120：${countNodes(view)}`)
    assert.ok(depthOf(view) <= 8, `视图层数超 8：${depthOf(view)}`)
    assert.ok(viewJson.length <= 32 * 1024, `视图超 32 KiB：${viewJson.length}`)
    assert.ok(dataJson.length <= 32 * 1024, `数据超 32 KiB：${dataJson.length}`)
    for (const secret of ['sk-secret-must-not-leak', 'sk-form-secret-must-not-leak', 'leak-header', 'leak-body', 'leak-form']) {
      assert.equal(viewJson.includes(secret), false, `视图泄漏了 ${secret}`)
      assert.equal(dataJson.includes(secret), false, `数据泄漏了 ${secret}`)
    }
    assert.equal(viewJson.includes('undefined'), false, '视图里出现了 undefined')
    assert.equal(viewJson.includes('[object Object]'), false, '视图里出现了 [object Object]')
  }
})

test('属性：卡片与 providers 同序，条数按 MAX_ROWS 收口', () => {
  const rnd = makeRandom(31337)
  // 视图层只认前 24 家（MAX_ROWS）：再多也不画，翻页与预算都按这份算。
  const MAX_ROWS = 24
  for (let round = 0; round < 60; round++) {
    const state = randomState(rnd)
    const data = panelData(state, CAPS_V2, { rows: false })
    assert.equal(data.cards.length, Math.min(state.config.providers.length, MAX_ROWS))
    data.cards.forEach((card, index) => {
      assert.equal(typeof card.name, 'string')
      assert.equal(typeof card.balance, 'string')
    })
  }
})
