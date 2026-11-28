// 2026-11-28 第三轮修 P1/P2 的回归测试：每条都能在「不修」时失败（见修复报告 r1）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { configDir, configPath, loadConfig, saveConfig, updateConfig, validateProvider } from '../lib/config.js'
import { evalExpression } from '../lib/extract.js'
import { formatAmount, formatUsage, formatDetailValue } from '../lib/format.js'
import { presetDraft } from '../lib/presets.js'
import { createRunner } from '../lib/query.js'
import { URL_CHARS_MESSAGE, urlInputError } from '../lib/url.js'
import { createStore } from '../lib/index.js'
import {
  createState,
  emptyForm,
  normalizeSiteBase,
  panelData,
  panelView,
  providerForm,
} from '../lib/view.js'

async function homeFor (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-r1-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return home
}

const FULL_COMPONENTS = [
  'stack', 'row', 'text', 'metric', 'callout', 'list', 'keyValue', 'actions', 'emptyState',
  'textField', 'number', 'stepper', 'toggle', 'select', 'form', 'tabs',
]
const FULL_CAPS = { protocol: 1, locale: 'zh-CN', components: FULL_COMPONENTS }

const event = (values, locale = 'zh-CN') => ({ locale, value: { values } })

// 等一个 Promise，但超过 ms 就**断言失败**（不是让 runner 挂死）。
async function withDeadline (promise, ms, message) {
  let timer = null
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}
const scope = (sessionId) => (sessionId === undefined ? {} : { sessionId })

function providerOf (overrides = {}) {
  return {
    ...presetDraft('custom'),
    id: 'p_abc12345',
    name: 'DeepSeek',
    preset: 'custom',
    url: 'https://api.example.test/balance',
    authType: 'bearer',
    secret: 'sk-secret-123456',
    balancePath: 'data.balance',
    enriched: true,
    generation: 'g1',
    ...overrides,
  }
}

function seedConfig (providers) {
  return { v: 1, providers, settings: { refreshOnOpen: false, timeoutMs: 12000 } }
}

// ---------- P1-1 多面板共享编辑目标 ----------

test('P1-1: 两个面板各编各的服务，排队保存不会写到对方身上', async (t) => {
  const home = await homeFor(t)
  const a = providerOf({ id: 'p_aaaa1111', name: 'A 站', url: 'https://a.example.test/balance', secret: 'sk-a' })
  const b = providerOf({ id: 'p_bbbb2222', name: 'B 站', url: 'https://b.example.test/balance', secret: 'sk-b' })
  await saveConfig(seedConfig([a, b]), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()

  const sa = scope('session-a')
  const sb = scope('session-b')
  await store.actions['card-edit'](sa, { value: { id: a.id } })
  // A 面板提交后立刻在 B 面板打开另一家服务（排队期间共享状态会被改掉）
  const saving = store.actions.save(sa, event({ 'data.form.name': 'A 站改名' }))
  await store.actions['card-edit'](sb, { value: { id: b.id } })
  const savingB = store.actions.save(sb, event({ 'data.form.name': 'B 站改名' }))
  const [effectsA, effectsB] = await Promise.all([saving, savingB])
  assert.equal(effectsA.at(-1).text, '已保存')
  assert.equal(effectsB.at(-1).text, '已保存')

  const saved = await loadConfig(configPath(home))
  const byId = Object.fromEntries(saved.providers.map((provider) => [provider.id, provider]))
  assert.equal(byId[a.id].name, 'A 站改名', 'A 的保存不能用 B 的表单')
  assert.equal(byId[a.id].url, a.url)
  assert.equal(byId[b.id].name, 'B 站改名')
  assert.equal(byId[b.id].url, b.url)
})

test('P1-1: 编辑态按面板会话隔离，A 打开表单不会顶掉 B 的表单', async (t) => {
  const home = await homeFor(t)
  const a = providerOf({ id: 'p_aaaa1111', name: 'A 站' })
  await saveConfig(seedConfig([a]), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const sa = scope('session-a')
  const sb = scope('session-b')

  await store.actions['card-edit'](sa, { value: { id: a.id } })
  const dataA = store.panelData(FULL_CAPS, sa)
  const dataB = store.panelData(FULL_CAPS, sb)
  assert.equal(dataA.formOpen, true)
  assert.equal(dataA.form.name, 'A 站')
  assert.equal(dataB.formOpen, false, '另一个会话不该看到 A 的表单')
  assert.equal(JSON.stringify(store.panelView(FULL_CAPS, sb)).includes('textField'), false)
  assert.equal(JSON.stringify(store.panelView(FULL_CAPS, sa)).includes('textField'), true)
})

// 2026-11-28 复审 ab-test P2-1：不能用「保存 vs updateConfig 抢锁」制造时序，
// 那样 save 先拿到锁就变成正常保存。改成先持一把**新鲜锁**把保存挡在门外，
// 再用 saveConfig 直接改盘（绕过锁 = 另一个实例已经写完），最后放锁。
async function withHeldLock (home, mutateDisk, action) {
  const lockFile = path.join(configDir(home), '.config.json.lock')
  await fs.mkdir(path.dirname(lockFile), { recursive: true })
  await fs.writeFile(lockFile, `${process.pid} ${Date.now()}\n`)
  try {
    await mutateDisk()
  } finally {
    await fs.rm(lockFile, { force: true })
  }
  return action()
}

test('P1-1: 排队期间目标被别处改过，保存报冲突、不覆盖', async (t) => {
  const home = await homeFor(t)
  const a = providerOf({ id: 'p_aaaa1111', name: 'A 站' })
  await saveConfig(seedConfig([a]), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const sa = scope('session-a')
  await store.actions['card-edit'](sa, { value: { id: a.id } })
  const saving = store.actions.save(sa, event({ 'data.form.name': '改个名' }))
  const effects = await withHeldLock(home, async () => {
    const disk = await loadConfig(configPath(home))
    await saveConfig({
      ...disk,
      providers: disk.providers.map((provider) => (provider.id === a.id ? { ...provider, name: '别处改的', generation: 'g2' } : provider)),
    }, configPath(home))
  }, () => saving)
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  assert.match(String(toast.text), /别处被修改/)
  assert.equal((await loadConfig(configPath(home))).providers[0].name, '别处改的')
})

test('P1-1: 排队期间目标被别处删掉，保存拒绝且不复活成新增', async (t) => {
  const home = await homeFor(t)
  const a = providerOf({ id: 'p_aaaa1111', name: 'A 站' })
  await saveConfig(seedConfig([a]), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const sa = scope('session-a')
  await store.actions['card-edit'](sa, { value: { id: a.id } })
  const saving = store.actions.save(sa, event({ 'data.form.name': '复活?' }))
  const effects = await withHeldLock(home, async () => {
    const disk = await loadConfig(configPath(home))
    await saveConfig({ ...disk, providers: [] }, configPath(home))
  }, () => saving)
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  assert.match(String(toast.text), /先选一个服务/)
  assert.equal(store.panelData({ locale: 'zh-CN' }, sa).formOpen, false, '表单要收起来')
  assert.equal((await loadConfig(configPath(home))).providers.length, 0, '不能把它复活成新增')
})

// ---------- P1-2 草稿跨会话广播 ----------

test('P1-2: 请求头/请求体/URL 凭据对任何订阅者都不下发（含自己的会话）', async (t) => {
  const home = await homeFor(t)
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const sa = scope('session-a')
  const sb = scope('session-b')

  // 模拟宿主 onChange 把整份表单值带回来（审查实测的路径）
  await store.actions.add(sa, {})
  await store.actions['choose-template'](sa, { value: { preset: 'custom' } })
  await store.actions['auto-unit'](sa, {
    locale: 'zh-CN',
    value: {
      values: {
        'data.form.headersText': '{"Authorization":"Bearer LEAK-TOKEN"}',
        'data.form.bodyText': '{"password":"LEAK-PASS"}',
        'data.form.url': 'https://a.example.test/balance?token=LEAK-QS',
        'data.form.secret': 'LEAK-SECRET',
      },
    },
  })

  const own = store.panelData({ locale: 'zh-CN' }, sa)
  assert.equal(own.formOpen, true)
  assert.equal(own.form.secret, '', '密钥永不进 panelData')
  // 2026-11-28 复审 P1-2：连产生草稿的会话也不回发明文（宿主 recon.md:719-725）。
  assert.equal(own.form.headersText, '', '请求头全文不下发')
  assert.equal(own.form.bodyText, '', '请求体全文不下发')
  assert.match(own.form.url, /token=\*\*\*/, 'URL 里的凭据参数打码')

  for (const [label, data] of [['own', own], ['other', store.panelData({ locale: 'zh-CN' }, sb)]]) {
    const text = JSON.stringify(data)
    for (const leak of ['LEAK-TOKEN', 'LEAK-PASS', 'LEAK-QS', 'LEAK-SECRET']) {
      assert.equal(text.includes(leak), false, `${label} 会话不该收到 ${leak}`)
    }
  }

  // 广播（attach 后的 data 流）同样不能带过去
  const feeds = new Map()
  const go = {
    panel (id, spec) { this.spec = spec },
    refresh () {},
  }
  store.attach(go)
  go.spec.data(sa, (data) => feeds.set('a', data), { locale: 'zh-CN' })
  go.spec.data(sb, (data) => feeds.set('b', data), { locale: 'zh-CN' })
  await store.actions['auto-unit'](sa, { locale: 'zh-CN', value: { values: { 'data.form.headersText': '{"Authorization":"Bearer LEAK-TOKEN"}' } } })
  const broadcastB = JSON.stringify(feeds.get('b'))
  assert.equal(broadcastB.includes('LEAK-TOKEN'), false)
})

test('P1-2: 面板里打码过的 URL，App 原样回传时还原成原文再落盘', async (t) => {
  const home = await homeFor(t)
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const sa = scope('session-a')
  await store.actions.add(sa, {})
  await store.actions['choose-template'](sa, { value: { preset: 'custom' } })
  const originalUrl = 'https://a.example.test/balance?token=SECRET-QS&x=1'
  await store.actions['auto-unit'](sa, {
    locale: 'zh-CN',
    value: { values: { 'data.form.url': originalUrl, 'data.form.name': '带 token' } },
  })
  // App 刷新后拿到的是打码值
  const shown = store.panelData({ locale: 'zh-CN' }, sa).form.url
  assert.match(shown, /token=\*\*\*/)
  assert.equal(shown.includes('SECRET-QS'), false)

  // 保存时 App 把打码值原样带回来：不能把 *** 写进配置，也不能把 token 丢掉
  const effects = await store.actions.save(sa, event({
    'data.form.name': '带 token',
    'data.form.url': shown,
    'data.form.secret': 'sk-test',
    'data.form.balancePath': 'data.balance',
  }))
  assert.equal(effects.at(-1).text, '已保存')
  const saved = (await loadConfig(configPath(home))).providers[0]
  assert.equal(saved.url, originalUrl)
})

// ---------- P1-3 跨实例读改写锁 ----------

test('P1-3: 两个实例基于旧快照保存，不丢对方的服务', async (t) => {
  const home = await homeFor(t)
  const storeA = createStore({ home, fetchImpl: async () => new Response('{}') })
  const storeB = createStore({ home, fetchImpl: async () => new Response('{}') })
  // 两个实例都先读到空配置（真实场景：两个进程各自启动）
  await Promise.all([storeA.ensureReady(), storeB.ensureReady()])

  await storeA.actions.add({}, {})
  await storeA.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  await storeA.actions.save({}, event({ 'data.form.name': 'A 家', 'data.form.secret': 'sk-a' }))

  // B 手里还是旧快照（没有 A 家）
  await storeB.actions.add({}, {})
  await storeB.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  const effects = await storeB.actions.save({}, event({ 'data.form.name': 'B 家', 'data.form.secret': 'sk-b' }))
  assert.equal(effects.at(-1).text, '已保存')

  const saved = await loadConfig(configPath(home))
  assert.deepEqual(saved.providers.map((provider) => provider.name).sort(), ['A 家', 'B 家'])
})

test('P1-3: 一个实例删除、另一个实例新增，两边都生效', async (t) => {
  const home = await homeFor(t)
  const keep = providerOf({ id: 'p_keep1111', name: '留着' })
  const gone = providerOf({ id: 'p_gone2222', name: '要删的' })
  await saveConfig(seedConfig([keep, gone]), configPath(home))
  const storeA = createStore({ home, fetchImpl: async () => new Response('{}') })
  const storeB = createStore({ home, fetchImpl: async () => new Response('{}') })
  await Promise.all([storeA.ensureReady(), storeB.ensureReady()])

  await storeA.actions['card-delete']({}, { value: { id: gone.id } })
  await storeA.actions['card-delete-confirm']({}, { value: { id: gone.id } })
  await storeB.actions.add({}, {})
  await storeB.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  await storeB.actions.save({}, event({ 'data.form.name': '新加的', 'data.form.secret': 'sk-new' }))

  const saved = await loadConfig(configPath(home))
  const names = saved.providers.map((provider) => provider.name).sort()
  assert.deepEqual(names, ['新加的', '留着'])
})

// ---------- P1-4 取消/超时挂起 ----------

// 2026-11-28 复审 ab-test P2-2：这两条必须带 per-test 超时——旧实现是**挂死**，
// 没有超时时整个文件会被 CI 一直挂着，而不是快速失败。
test('P1-4: 宿主 fetch 不理会 signal 时，超时仍按期返回', { timeout: 3000 }, async () => {
  const runner = createRunner({ fetchImpl: () => new Promise(() => {}) })
  const started = Date.now()
  const result = await withDeadline(
    runner.queryProvider(providerOf(), { timeoutMs: 25 }),
    1200,
    '查询没有在预算内返回（旧实现会永久挂起）',
  )
  assert.equal(result.ok, false)
  assert.match(result.error, /超时/)
  assert.ok(Date.now() - started < 600, `查询要在预算内收尾，实际 ${Date.now() - started}ms`)
})

test('P1-4: 响应体 cancel() 永不返回时，302 分支不能卡住', { timeout: 2000 }, async () => {
  let call = 0
  const impl = async () => {
    call += 1
    if (call === 1) {
      return {
        status: 302,
        ok: false,
        headers: { get: (name) => (String(name).toLowerCase() === 'location' ? '/next' : null) },
        // 审查实测：body.cancel() 返回永不完成的 Promise
        body: { cancel: () => new Promise(() => {}) },
        text: async () => '',
      }
    }
    return {
      status: 200,
      ok: true,
      headers: { get: () => null },
      text: async () => JSON.stringify({ data: { balance: 7 } }),
    }
  }
  const runner = createRunner({ fetchImpl: impl })
  const started = Date.now()
  const result = await withDeadline(
    runner.queryProvider(providerOf(), { timeoutMs: 1000 }),
    1500,
    '302 分支没有返回（旧实现会等 cancel() 永久挂起）',
  )
  assert.equal(result.ok, true)
  assert.equal(result.balance, 7)
  assert.ok(Date.now() - started < 600, `302 分支不能等 cancel()，实际 ${Date.now() - started}ms`)
})

// ---------- P1-5 聚合部分和 ----------

test('P1-5: 有效值 + 缺失/非法分支 → 未知，不返回部分和', () => {
  assert.equal(evalExpression({ data: [{ amount: 5 }, {}] }, 'data[].amount'), null)
  assert.equal(evalExpression({ data: [{ amount: 5 }, { amount: 'abc' }] }, 'data[].amount'), null)
  assert.equal(evalExpression({ data: [{ amount: 5 }, { amount: 1 }] }, 'data[].amount'), 6)
})

// ---------- P2-1 无限额度 ----------

test('P2-1: 保存校验保住 zeroIsUnlimited，空值不当成无限', async () => {
  const draft = presetDraft('newapi', { base: 'https://relay.example.test' })
  const checked = validateProvider({ ...draft, secret: 'sk-test' })
  assert.equal(checked.ok, true)
  const sub = checked.provider.extraFields.find((row) => row.label === '订阅剩余')
  assert.equal(sub.zeroIsUnlimited, true, '保存一次不能把这个标记丢掉')

  const provider = { ...checked.provider, extraFields: [{ label: '订阅剩余', path: 'data.subscriptions[].subscription.amount_total - data.subscriptions[].subscription.amount_used', zeroIsUnlimited: true }] }
  const runner = createRunner({
    fetchImpl: async () => new Response(JSON.stringify({ data: { subscriptions: [{ subscription: { amount_total: 0, amount_used: 0 } }] } })),
  })
  const unlimited = await runner.queryProvider(provider)
  assert.equal(unlimited.extra[0].value, '无限制')

  const nullable = await createRunner({
    fetchImpl: async () => new Response(JSON.stringify({ data: { subscriptions: [{ subscription: { amount_total: null, amount_used: 1 } }] } })),
  }).queryProvider(provider)
  assert.equal(nullable.extra.some((row) => row.value === '无限制'), false, 'null 不是「零额度 = 无限」')
})

// ---------- P2-2 用量精度 ----------

test('P2-2: 用量字段的 kind/decimals 穿过保存与查询，6.74 不再变 7', async () => {
  const checked = validateProvider({
    ...presetDraft('custom'),
    name: '积分站',
    url: 'https://credits.example.test/api',
    secret: 'sk-test',
    balancePath: 'data.balance',
    usageFields: [{ label: '近7天消耗', path: 'data.total', kind: 'amount', decimals: 2 }],
  })
  assert.equal(checked.ok, true)
  assert.deepEqual(checked.provider.usageFields, [{ label: '近7天消耗', path: 'data.total', kind: 'amount', decimals: 2 }])

  const runner = createRunner({
    fetchImpl: async () => new Response(JSON.stringify({ data: { balance: 1, total: 6.74 } })),
  })
  const result = await runner.queryProvider(checked.provider)
  assert.deepEqual(result.usage, [{ label: '近7天消耗', value: 6.74, kind: 'amount', decimals: 2 }])
  assert.equal(formatUsage(checked.provider, result.usage[0], 'zh'), '6.74')
})

test('P2-2: 编辑保存没改用量字段时保留精度元数据', async (t) => {
  const home = await homeFor(t)
  const provider = providerOf({
    id: 'p_cred1111',
    name: '积分站',
    url: 'https://credits.example.test/api',
    balancePath: 'data.balance',
    usageUrl: '',
    usageFields: [{ label: '近7天消耗', path: 'data.total', kind: 'amount', decimals: 2 }],
  })
  await saveConfig(seedConfig([provider]), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  await store.actions['card-edit']({}, { value: { id: provider.id } })
  const effects = await store.actions.save({}, event({}))
  assert.equal(effects.at(-1).text, '已保存')
  const saved = (await loadConfig(configPath(home))).providers[0]
  assert.deepEqual(saved.usageFields, [{ label: '近7天消耗', path: 'data.total', kind: 'amount', decimals: 2 }])
})

// ---------- P2-3 重置时间 ----------

test('P2-3: 预设重置时间是 datetime，附加字段里的 datetime 串也能解析', async () => {
  const codex = presetDraft('openai-codex')
  const reset = codex.detailPaths.find((row) => row.path === 'rate_limit.primary_window.reset_at')
  assert.equal(reset.kind, 'datetime')
  const provider = validateProvider({ ...presetDraft('custom'), name: 'x', url: 'https://a.example.test/x', secret: 'sk-test', balancePath: 'data.balance', extraUrl: 'https://a.example.test/extra', extraFields: [{ label: '5小时重置', path: 'data.reset_at', kind: 'datetime' }] }).provider
  const runner = createRunner({
    fetchImpl: async () => new Response(JSON.stringify({ data: { balance: 1, reset_at: '2026-11-24T03:05:00.000Z' } })),
  })
  const result = await runner.queryProvider(provider)
  assert.deepEqual(result.extra, [{ label: '5小时重置', value: '2026-11-24T03:05:00.000Z', kind: 'datetime' }])
  // 带时分的展示（本地时区，只断言形状与时分存在）
  assert.match(formatDetailValue(provider, result.extra[0].value, 'datetime'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
})

// ---------- P2-4 百分比边界 ----------

test('P2-4: 百分比接近边界时显示 <0.1 / >99.9，精确 0/100 保持原样', () => {
  const provider = { usageScale: false, symbol: '%', decimals: 0 }
  const at = (value) => formatUsage(provider, { value, kind: 'percent' }, 'zh')
  assert.equal(at(99.96), '>99.9')
  assert.equal(at(99.94), '99.9')
  assert.equal(at(0.04), '<0.1')
  assert.equal(at(0.05), '0.1')
  assert.equal(at(0), '0')
  assert.equal(at(100), '100')
})

// ---------- 原始输入先校验（上一轮第 1 条） ----------

test('URL 原始输入先校验：换行/制表符不能靠 trim 洗成合法地址', async () => {
  assert.equal(URL_CHARS_MESSAGE, urlInputError('https://a.example.test\n'))
  assert.equal(normalizeSiteBase('https://a.example.test\n'), '')
  assert.equal(normalizeSiteBase('https://a.example.test\t'), '')
  // 首尾普通空格仍然接受（它改不了主机名）
  assert.equal(normalizeSiteBase('  https://a.example.test/  '), 'https://a.example.test')
  const checked = validateProvider({ ...presetDraft('custom'), name: 'x', url: 'https://a.example.test\n@evil.test/x', secret: 'sk-test', balancePath: 'data.balance' })
  assert.equal(checked.ok, false)
  assert.match(String(checked.errors.url), /空白|空格/)
})

// ---------- 会话默认值（回归保护） ----------

test('没有 sessionId 时仍用共享默认会话（旧宿主/单测行为不变）', () => {
  const state = createState()
  state.form = { ...emptyForm(), name: '旧路径' }
  state.formOpen = true
  const data = panelData(state, FULL_CAPS)
  assert.equal(data.formOpen, true)
  assert.equal(data.form.name, '旧路径')
  assert.equal(providerForm(providerOf()).name, 'DeepSeek')
})

// ---------- 老配置迁移（P2-1 / P2-3） ----------

test('迁移：老的 date 重置时间与丢掉的 zeroIsUnlimited 在加载时补回', async (t) => {
  const home = await homeFor(t)
  const codex = {
    ...presetDraft('openai-codex'),
    id: 'p_codex111',
    enriched: true,
    generation: 'g1',
    detailPaths: [
      { label: '5小时重置', path: 'rate_limit.primary_window.reset_at', kind: 'date' },
      { label: '周重置', path: 'rate_limit.secondary_window.reset_at', kind: 'date' },
    ],
  }
  const relay = {
    ...presetDraft('newapi', { base: 'https://relay.example.test' }),
    id: 'p_relay111',
    enriched: true,
    generation: 'g1',
    extraFields: [
      // 保存校验曾经丢掉标记的老配置
      { label: '订阅剩余', path: 'data.subscriptions[].subscription.amount_total - data.subscriptions[].subscription.amount_used' },
    ],
  }
  await saveConfig(seedConfig([codex, relay]), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const saved = await loadConfig(configPath(home))
  const savedCodex = saved.providers.find((provider) => provider.id === codex.id)
  assert.deepEqual(savedCodex.detailPaths.map((row) => row.kind), ['datetime', 'datetime'])
  const savedRelay = saved.providers.find((provider) => provider.id === relay.id)
  assert.equal(savedRelay.extraFields[0].zeroIsUnlimited, true)
})

test('P2-4: 百分比余额（decimals=0）同样不在边界上四舍五入成整 0 / 整 100', () => {
  const provider = { symbol: '%', decimals: 0, divisor: 1, multiplier: 1 }
  assert.equal(formatAmount(provider, 48), '48%')
  assert.equal(formatAmount(provider, 100), '100%')
  assert.equal(formatAmount(provider, 0), '0%')
  assert.equal(formatAmount(provider, 99.96), '>99.9%')
  assert.equal(formatAmount(provider, 0.04), '<0.1%')
})

test('P1-3: 崩溃留下的旧锁会被接管，保存不会永久卡住', async (t) => {
  const home = await homeFor(t)
  const dir = configDir(home)
  await fs.mkdir(dir, { recursive: true })
  const lockFile = path.join(dir, '.config.json.lock')
  await fs.writeFile(lockFile, '2147483646 0\n')
  const old = new Date(Date.now() - 60000)
  await fs.utimes(lockFile, old, old)
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  await store.actions.add({}, {})
  await store.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  const started = Date.now()
  const effects = await store.actions.save({}, event({ 'data.form.name': '接管的', 'data.form.secret': 'sk-x' }))
  assert.equal(effects.at(-1).text, '已保存')
  assert.ok(Date.now() - started < 3000)
  assert.equal((await loadConfig(configPath(home))).providers.length, 1)
  assert.equal(await fs.access(lockFile).then(() => true, () => false), false, '保存后锁要释放')
})
