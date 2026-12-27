// 2026-11-28 第二轮复审（r2-ab / ab-test）的回归测试。
// 每条都对应一个具体失败模式；「不修时失败」的证据见修复报告 fix1「第 2 轮补修」。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

import {
  configDir,
  configPath,
  loadConfig,
  loadConfigStrict,
  saveConfig,
  updateConfig,
  validateProvider,
} from '../lib/config.js'
import { resultsPath, saveResults } from '../lib/config.js'
import { createRunner } from '../lib/query.js'
import { presetDraft } from '../lib/presets.js'
import { createStore } from '../lib/index.js'
import { formatAmount, formatUsage } from '../lib/format.js'

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname))

const FULL_CAPS = {
  protocol: 1,
  locale: 'zh-CN',
  components: ['stack', 'row', 'text', 'metric', 'callout', 'list', 'keyValue', 'actions', 'textField', 'number', 'stepper', 'toggle', 'select', 'form', 'tabs'],
}

async function homeFor (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-r2-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return home
}

const event = (values, locale = 'zh-CN') => ({ locale, value: { values } })
const scope = (sessionId) => ({ sessionId })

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

const seedConfig = (providers) => ({ v: 1, providers, settings: { refreshOnOpen: false, timeoutMs: 12000 } })
const lockPath = (home) => path.join(configDir(home), '.config.json.lock')

async function writeLock (home, content) {
  await fs.mkdir(configDir(home), { recursive: true })
  await fs.writeFile(lockPath(home), content)
}

// ---------- N1：读不到/读坏必须 fail closed ----------

test('N1: 配置在本进程启动后被改坏，保存拒绝写入而不是拿空配置覆盖', async (t) => {
  const home = await homeFor(t)
  const providers = [
    providerOf({ id: 'p_aaaa1111', name: 'A' }),
    providerOf({ id: 'p_bbbb2222', name: 'B', url: 'https://b.example.test/balance' }),
    providerOf({ id: 'p_cccc3333', name: 'C', url: 'https://c.example.test/balance' }),
  ]
  await saveConfig(seedConfig(providers), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()

  const broken = '{"v":1,"providers":['
  await fs.writeFile(configPath(home), broken)
  await store.actions.add({}, {})
  await store.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  const effects = await store.actions.save({}, event({ 'data.form.name': '新服务', 'data.form.secret': 'sk-new' }))
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  // 2026-12-01：save 失败现在会带出真实原因（锁被占 / 配置被改坏 / 运行期消失），
  // 以前统一成「保存失败，检查主机存储」，处理方式完全不同却给同一句话。
  assert.match(String(toast.text), /不是合法 JSON|另一个实例|消失了|保存失败/)
  assert.equal(await fs.readFile(configPath(home), 'utf8'), broken, '读坏的配置不能被空配置覆盖')
})

test('N1: 配置读坏时删除同样拒绝，不会把别的服务一起冲掉', async (t) => {
  const home = await homeFor(t)
  const a = providerOf({ id: 'p_aaaa1111', name: 'A' })
  const b = providerOf({ id: 'p_bbbb2222', name: 'B', url: 'https://b.example.test/balance' })
  await saveConfig(seedConfig([a, b]), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()

  const broken = '{"v":1,"providers":[{"id":"p_aaaa1111"'
  await fs.writeFile(configPath(home), broken)
  await store.actions['card-delete']({}, { value: { id: a.id } })
  const effects = await store.actions['card-delete-confirm']({}, { value: { id: a.id } })
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  // 2026-12-01：save 失败现在会带出真实原因（锁被占 / 配置被改坏 / 运行期消失），
  // 以前统一成「保存失败，检查主机存储」，处理方式完全不同却给同一句话。
  assert.match(String(toast.text), /不是合法 JSON|另一个实例|消失了|保存失败/)
  assert.equal(await fs.readFile(configPath(home), 'utf8'), broken)
})

test('N1: loadConfigStrict —— 不存在才算首次创建，读不到/坏 JSON/版本不符都抛错', async (t) => {
  const home = await homeFor(t)
  // 不存在 → 空配置
  assert.deepEqual((await loadConfigStrict(configPath(home))).providers, [])
  // 坏 JSON → 抛错
  await saveConfig(seedConfig([]), configPath(home))
  await fs.writeFile(configPath(home), '{oops')
  await assert.rejects(() => loadConfigStrict(configPath(home)), /不是合法 JSON/)
  // 版本不符 → 抛错
  await fs.writeFile(configPath(home), JSON.stringify({ v: 99, providers: [] }))
  await assert.rejects(() => loadConfigStrict(configPath(home)), /版本不符/)
  // 非常规文件 → 抛错
  await fs.rm(configPath(home))
  await fs.mkdir(configPath(home))
  await assert.rejects(() => loadConfigStrict(configPath(home)), /不是普通文件/)
})

// ---------- 锁：跨进程 + 活锁 + 非普通文件 + fencing ----------

function childScript (home, index, sleepMs) {
  const configUrl = pathToFileURL(path.join(root, 'lib', 'config.js')).href
  return `
import { updateConfig, configPath } from ${JSON.stringify(configUrl)}
const file = ${JSON.stringify(configPath(home))}
await updateConfig(async (current) => {
  await new Promise((resolve) => setTimeout(resolve, ${sleepMs}))
  const providers = current.providers.slice()
  providers.push({
    id: 'p_child${index}0',
    name: 'child${index}',
    preset: 'custom',
    url: 'https://child${index}.example.test/balance',
    secret: 'sk-child-${index}',
    authType: 'bearer',
    balancePath: 'data.balance',
    generation: 'g${index}',
    enriched: true,
  })
  return { write: true, config: { ...current, providers } }
}, file)
`
}

function runChild (home, index, sleepMs = 300) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript(home, index, sleepMs)], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child ${index} exit ${code}: ${stderr}`))))
  })
}

test('锁: 三个进程同时在锁内读改写，谁也不丢（锁被禁用时这条必红）', { timeout: 20000 }, async (t) => {
  const home = await homeFor(t)
  await Promise.all([runChild(home, 1), runChild(home, 2), runChild(home, 3)])
  const saved = await loadConfig(configPath(home))
  assert.deepEqual(saved.providers.map((provider) => provider.name).sort(), ['child1', 'child2', 'child3'])
  const leftovers = (await fs.readdir(configDir(home))).filter((name) => name.endsWith('.lock') || name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('锁: 崩溃留下的陈旧锁能被接管（接管要原子，不能双接管）', { timeout: 20000 }, async (t) => {
  const home = await homeFor(t)
  await writeLock(home, '2147483646 0\n')
  const old = new Date(Date.now() - 60000)
  await fs.utimes(lockPath(home), old, old)
  await Promise.all([runChild(home, 1), runChild(home, 2), runChild(home, 3)])
  const saved = await loadConfig(configPath(home))
  assert.deepEqual(saved.providers.map((provider) => provider.name).sort(), ['child1', 'child2', 'child3'])
})

test('锁: 持有者是活进程时绝不接管，保存超时报错而不是丢更新', async (t) => {
  const home = await homeFor(t)
  const a = providerOf({ id: 'p_aaaa1111', name: 'A' })
  await saveConfig(seedConfig([a]), configPath(home))
  // 用本测试进程的 pid 造一把「活着但 mtime 很旧」的锁
  await writeLock(home, `${process.pid} ${Date.now()}\n`)
  const old = new Date(Date.now() - 60000)
  await fs.utimes(lockPath(home), old, old)

  const store = createStore({ home, fetchImpl: async () => new Response('{}'), lock: { waitMs: 300, staleMs: 100 } })
  await store.ensureReady()
  await store.actions.add({}, {})
  await store.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  const started = Date.now()
  const effects = await store.actions.save({}, event({ 'data.form.name': '不该写进去', 'data.form.secret': 'sk-x' }))
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  // 2026-12-01：save 失败现在会带出真实原因（锁被占 / 配置被改坏 / 运行期消失），
  // 以前统一成「保存失败，检查主机存储」，处理方式完全不同却给同一句话。
  assert.match(String(toast.text), /不是合法 JSON|另一个实例|消失了|保存失败/)
  assert.ok(Date.now() - started < 3000)
  const saved = await loadConfig(configPath(home))
  assert.deepEqual(saved.providers.map((provider) => provider.name), ['A'], '活锁期间不能写盘')
  await fs.rm(lockPath(home), { force: true })
})

test('锁: 锁路径被建成目录时立即报错，不忙等自旋', async (t) => {
  const home = await homeFor(t)
  await saveConfig(seedConfig([]), configPath(home))
  await fs.mkdir(lockPath(home))
  const started = Date.now()
  await assert.rejects(
    () => updateConfig((current) => ({ write: false, config: current }), configPath(home)),
    /配置锁路径不是普通文件/,
  )
  assert.ok(Date.now() - started < 1000, `不能自旋，实际 ${Date.now() - started}ms`)
})

test('锁: 事务中被接管（fencing）时放弃写入', async (t) => {
  const home = await homeFor(t)
  const a = providerOf({ id: 'p_aaaa1111', name: 'A' })
  await saveConfig(seedConfig([a]), configPath(home))
  await assert.rejects(
    () => updateConfig(async (current) => {
      // 模拟：事务跑到一半，锁被别人接管（删掉重建，inode 变了）
      await fs.rm(lockPath(home), { force: true })
      await fs.writeFile(lockPath(home), `${process.pid} ${Date.now()}\n`)
      return { write: true, config: { ...current, providers: [] } }
    }, configPath(home)),
    /已被其它实例接管/,
  )
  const saved = await loadConfig(configPath(home))
  assert.equal(saved.providers.length, 1, '被接管后不能写盘')
})

// ---------- N5：generation 校验要用「打开表单时」的版本 ----------

test('N5: 表单打开后别处改过这家服务，即使本实例又保存了别家，也报冲突', async (t) => {
  const home = await homeFor(t)
  const a = providerOf({ id: 'p_aaaa1111', name: 'A' })
  const b = providerOf({ id: 'p_bbbb2222', name: 'B', url: 'https://b.example.test/balance' })
  await saveConfig(seedConfig([a, b]), configPath(home))
  const storeA = createStore({ home, fetchImpl: async () => new Response('{}') })
  const storeB = createStore({ home, fetchImpl: async () => new Response('{}') })
  await Promise.all([storeA.ensureReady(), storeB.ensureReady()])

  const panelA = scope('panel-a')
  const panelB = scope('panel-b')
  // A 面板打开 A 的表单（此时 g1），之后一直开着
  await storeA.actions['card-edit'](panelA, { value: { id: a.id } })
  // 另一个实例改掉 A
  await storeB.actions['card-edit']({}, { value: { id: a.id } })
  await storeB.actions.save({}, event({ 'data.form.name': '别处改的' }))
  // 本实例在**另一个面板**保存 B：state.config 被刷成最新（旧实现因此骗过版本校验）
  await storeA.actions['card-edit'](panelB, { value: { id: b.id } })
  await storeA.actions.save(panelB, event({ 'data.form.name': 'B 改名' }))
  // 再用一直开着的 A 表单保存 A
  const effects = await storeA.actions.save(panelA, event({ 'data.form.name': 'A 面板旧表单' }))
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  assert.match(String(toast.text), /别处被修改/)
  const saved = await loadConfig(configPath(home))
  assert.equal(saved.providers.find((provider) => provider.id === a.id).name, '别处改的')
})

// ---------- ab-test P1-2：内存结果必须跟 generation 对齐 ----------

test('ab-test P1-2: 别的实例改过服务后，本实例保存别家不能把旧余额挂在新配置上', async (t) => {
  const home = await homeFor(t)
  const a = providerOf({ id: 'p_aaaa1111', name: 'A' })
  const b = providerOf({ id: 'p_bbbb2222', name: 'B', url: 'https://b.example.test/balance' })
  await saveConfig(seedConfig([a, b]), configPath(home))
  await saveResults({
    v: 1,
    results: { [a.id]: { id: a.id, ok: true, balance: 777, symbol: '¥', decimals: 2, details: [], usage: [], extra: [], error: null, fetchedAt: Date.now(), generation: 'g1' } },
  }, resultsPath(home))

  const storeB = createStore({ home, fetchImpl: async () => new Response('{}') })
  await storeB.ensureReady()
  assert.match(JSON.stringify(storeB.panelData(FULL_CAPS)), /777/, '初始能看到旧缓存')

  const storeA = createStore({ home, fetchImpl: async () => new Response('{}') })
  await storeA.ensureReady()
  await storeA.actions['card-edit']({}, { value: { id: a.id } })
  await storeA.actions.save({}, event({ 'data.form.name': 'A 改名' })) // generation 变了

  // B 保存另一家：会合并进 A 的新配置
  await storeB.actions.add({}, {})
  await storeB.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  await storeB.actions.save({}, event({ 'data.form.name': 'C 家', 'data.form.secret': 'sk-c' }))

  const view = JSON.stringify(storeB.panelData(FULL_CAPS))
  assert.equal(view.includes('777'), false, '新 generation 下不能显示旧余额')
  const results = JSON.parse(await fs.readFile(resultsPath(home), 'utf8'))
  assert.equal(Object.hasOwn(results.results, a.id), false, '旧 generation 的缓存要从磁盘清掉')
})

// ---------- ab-test P2-5：翻页入口要有导航测试 ----------

test('ab-test P1-2 (unit): 结果 generation 和配置对不上时，卡片直接显示「—」', async () => {
  const { createState } = await import('../lib/view.js')
  const state = createState()
  state.now = () => Date.now()
  state.config.providers = [providerOf({ id: 'p_stale111', generation: 'g2' })]
  state.results = { p_stale111: { id: 'p_stale111', ok: true, balance: 777, symbol: '¥', decimals: 2, details: [], usage: [], extra: [], error: null, fetchedAt: Date.now(), generation: 'g1' } }
  const card = (await import('../lib/view.js')).panelData(state, FULL_CAPS).cards[0]
  assert.equal(card.balance, '—', '旧 generation 的结果不能显示')
})

test('ab-test P2-5: 翻页按钮真的能翻页（删掉 action 时这条必红）', async (t) => {
  const home = await homeFor(t)
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  store.state.config.providers = Array.from({ length: 17 }, (_, index) =>
    providerOf({ id: `p_page${String(index).padStart(4, '0')}`, name: `p${index}` }))
  const seen = () => JSON.stringify(store.panelView(FULL_CAPS))
  assert.match(seen(), /p0/)
  assert.equal(seen().includes('p8'), false)
  assert.match(seen(), /"page-next"/, '多页时必须有「下一页」入口')
  await store.actions['page-next']({}, { locale: 'zh-CN' })
  assert.match(seen(), /"page-prev"/, '第 2 页要有「上一页」入口')
  assert.equal(store.state.page, 1)
  assert.match(seen(), /p8/)
  assert.equal(seen().includes('"p0"'), false)
  await store.actions['page-next']({}, { locale: 'zh-CN' })
  assert.equal(store.state.page, 2)
  assert.match(seen(), /p16/)
  await store.actions['page-prev']({}, { locale: 'zh-CN' })
  assert.equal(store.state.page, 1)
})

// ---------- P2-6：混合订阅不能显示成无限制 ----------

test('P2-6: 一条 0 额度 + 一条有限订阅，不能显示「无限制」', async () => {
  const provider = {
    ...presetDraft('newapi', { base: 'https://relay.example.test' }),
    id: 'p_relay111',
    secret: 'sk-test',
  }
  const runner = createRunner({
    fetchImpl: async () => new Response(JSON.stringify({
      data: {
        quota: 1,
        subscriptions: [
          { subscription: { amount_total: 0, amount_used: 0, status: 'expired' } },
          { subscription: { amount_total: 100000, amount_used: 90000, status: 'active' } },
        ],
      },
    })),
  })
  const result = await runner.queryProvider(provider)
  const remaining = result.extra.find((row) => row.label === '订阅剩余')
  assert.notEqual(remaining.value, '无限制')

  const allZero = await createRunner({
    fetchImpl: async () => new Response(JSON.stringify({
      data: { quota: 1, subscriptions: [{ subscription: { amount_total: 0, amount_used: 0 } }] },
    })),
  }).queryProvider(provider)
  assert.equal(allZero.extra.find((row) => row.label === '订阅剩余').value, '无限制')
})

// ---------- N7 / N8 / P3-2：面板层真的用上了元数据 ----------

test('N7: 用量取不到数时隐藏空指标并保留查询状态', async (t) => {
  const home = await homeFor(t)
  const provider = providerOf({
    id: 'p_cost1111',
    preset: 'openai-cost',
    url: 'https://api.openai.com/v1/organization/costs',
    usageScale: true,
    usageFields: [{ label: '本月花费', path: 'data[].results[].amount.value' }],
  })
  await saveConfig(seedConfig([provider]), configPath(home))
  await saveResults({
    v: 1,
    results: {
      [provider.id]: {
        id: provider.id, ok: true, balance: null, symbol: '$', decimals: 2,
        details: [], usage: [{ label: '本月花费', value: null }], extra: [],
        error: null, fetchedAt: Date.now(), generation: 'g1',
      },
    },
  }, resultsPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const card = store.panelData(FULL_CAPS).cards[0]
  assert.equal(card.usage0, null)
  assert.equal(card.usage1, null)
  assert.equal(card.error, '')
  const view = JSON.stringify(store.panelView(FULL_CAPS))
  assert.doesNotMatch(view, /本月花费|data.cards\[0\].balance|—/)
})

test('N8: decimals=1 / 2 的百分比余额也按精度收口', () => {
  assert.equal(formatAmount({ symbol: '%', decimals: 1, divisor: 1, multiplier: 1 }, 99.96), '>99.9%')
  assert.equal(formatAmount({ symbol: '%', decimals: 1, divisor: 1, multiplier: 1 }, 0.04), '<0.1%')
  assert.equal(formatAmount({ symbol: '%', decimals: 2, divisor: 1, multiplier: 1 }, 99.996), '>99.99%')
  assert.equal(formatAmount({ symbol: '%', decimals: 2, divisor: 1, multiplier: 1 }, 0.004), '<0.01%')
  assert.equal(formatAmount({ symbol: '%', decimals: 1, divisor: 1, multiplier: 1 }, 48), '48%')
})

test('P3-2: 面板卡片真的按 kind/decimals 渲染（6.74 不变 7、datetime 带时分）', async (t) => {
  const home = await homeFor(t)
  const provider = providerOf({ id: 'p_panel111' })
  await saveConfig(seedConfig([provider]), configPath(home))
  await saveResults({
    v: 1,
    results: {
      [provider.id]: {
        id: provider.id, ok: true, balance: 1, symbol: '¥', decimals: 2,
        details: [{ label: '重置', value: '2026-11-24T03:05:00', kind: 'datetime' }],
        usage: [{ label: '积分', value: 6.74, kind: 'amount', decimals: 2 }, { label: '剩余%', value: 99.96, kind: 'percent' }],
        extra: [], error: null, fetchedAt: Date.now(), generation: 'g1',
      },
    },
  }, resultsPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const card = store.panelData(FULL_CAPS).cards[0]
  assert.equal(card.usage0.value, '6.74', '6.74 不能被面板层取整成 7')
  assert.equal(card.usage1.value, '>99.9')
  const view = JSON.stringify(store.panelView(FULL_CAPS))
  assert.match(view, /2026-11-24 03:05/, 'datetime 明细要带时分')
})

// ---------- P3-3：几个原来完全没测的分支 ----------

test('P3-3: 第 25 家服务不能「已保存但被静默丢掉」', async (t) => {
  const home = await homeFor(t)
  const providers = Array.from({ length: 24 }, (_, index) =>
    providerOf({ id: `p_full${String(index).padStart(4, '0')}`, name: `f${index}` }))
  await saveConfig(seedConfig(providers), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  await store.actions.add({}, {})
  await store.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  const effects = await store.actions.save({}, event({ 'data.form.name': '第 25 家', 'data.form.secret': 'sk-x' }))
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  assert.match(String(toast.text), /最多 24 家/)
  assert.equal((await loadConfig(configPath(home))).providers.length, 24)
})

test('P3-3: Codex 凭据含换行时给「凭据格式异常」，不误报请求头', async () => {
  const provider = validateProvider(presetDraft('openai-codex')).provider
  const runner = createRunner({
    fetchImpl: async () => new Response('{}'),
    resolveCodexCredential: async () => ({ access: 'bad\naccess', accountId: 'acc-1', expires: Date.now() + 1000 }),
  })
  const result = await runner.queryProvider(provider)
  assert.equal(result.ok, false)
  assert.match(result.error, /凭据格式异常/)
})

test('P3-3: ensureReady 的迁移真的写回磁盘（enriched 落盘）', async (t) => {
  const home = await homeFor(t)
  const legacy = { ...presetDraft('newapi', { base: 'https://relay.example.test' }), id: 'p_legacy11', enriched: false }
  delete legacy.extraUrl
  delete legacy.extraFields
  await saveConfig(seedConfig([legacy]), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const disk = await loadConfig(configPath(home))
  assert.equal(disk.providers[0].enriched, true)
  assert.ok(disk.providers[0].extraUrl.includes('/api/subscription/self'))
})

// ---------- ab-test P2-4：原子写本身要有测试 ----------

test('ab-test P2-4: writeFileAtomic 走「唯一临时文件 → fsync → rename」，失败时旧文件不动', async (t) => {
  const home = await homeFor(t)
  const file = configPath(home)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, 'old-content')
  const calls = []
  const io = {
    lstat: (...args) => { calls.push(['lstat', args[0]]); return fs.lstat(...args) },
    chmod: (...args) => fs.chmod(...args),
    open: (target, ...rest) => { calls.push(['open', target, ...rest]); return fs.open(target, ...rest) },
    rename: (from, to) => { calls.push(['rename', from, to]); return fs.rename(from, to) },
    rm: (target, options) => fs.rm(target, options),
  }
  const { writeFileAtomic } = await import('../lib/config.js')
  await writeFileAtomic(file, 'new-content', io)
  assert.equal(await fs.readFile(file, 'utf8'), 'new-content')
  const opened = calls.filter(([kind]) => kind === 'open')
  const tmpOpen = opened.find(([, target, flags]) => String(target).includes('.config.json.') && flags === 'wx')
  assert.ok(tmpOpen, '必须先独占创建唯一临时文件（wx）')
  assert.equal(tmpOpen[2], 'wx')
  assert.equal(tmpOpen[3], 0o600)
  const renamed = calls.find(([kind]) => kind === 'rename')
  assert.ok(renamed, '必须用 rename 替换目标（原子）')
  assert.equal(renamed[1], tmpOpen[1])
  assert.equal(renamed[2], file)
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp')), [])

  // rename 失败：旧文件保持原样，临时文件被清理
  const failing = {
    ...io,
    rename: async () => { throw new Error('rename boom') },
  }
  const before = await fs.readFile(file, 'utf8')
  await assert.rejects(() => writeFileAtomic(file, 'broken', failing), /rename boom/)
  assert.equal(await fs.readFile(file, 'utf8'), before)
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp')), [])
})

test('writeFileAtomic 不删除独占创建失败时已存在的同名文件', async (t) => {
  const file = configPath(await homeFor(t))
  const { writeFileAtomic } = await import('../lib/config.js')
  let other
  const io = { ...fs, open: async (target, flags, mode) => {
    if (flags === 'wx') {
      other = target
      await fs.writeFile(target, 'another writer')
    }
    return fs.open(target, flags, mode)
  } }
  await assert.rejects(writeFileAtomic(file, 'new data', io), { code: 'EEXIST' })
  assert.equal(await fs.readFile(other, 'utf8'), 'another writer')
})

test('writeFileAtomic 拒绝发布或删除已被替换的临时文件', async (t) => {
  const file = configPath(await homeFor(t))
  const { writeFileAtomic } = await import('../lib/config.js')
  await writeFileAtomic(file, 'old data')
  let other
  const io = { ...fs, open: async (target, flags, mode) => {
    const handle = await fs.open(target, flags, mode)
    if (flags === 'wx') {
      other = target
      await fs.rename(target, target + '.moved')
      await fs.writeFile(target, 'other data')
    }
    return handle
  } }
  await assert.rejects(writeFileAtomic(file, 'new data', io), /临时文件/)
  assert.equal(await fs.readFile(file, 'utf8'), 'old data')
  assert.equal(await fs.readFile(other, 'utf8'), 'other data')
})

// ---------- P3-4：会话表要有上限、面板关了要清理 ----------

test('P3-4: 会话表有上限，面板全部退了会清掉对应会话', async (t) => {
  const home = await homeFor(t)
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  let definition = null
  store.attach({ panel (id, spec) { definition = spec }, refresh () {} })
  await store.ensureReady()
  for (let index = 0; index < 40; index += 1) {
    store.panelData(FULL_CAPS, { sessionId: `s-${index}` })
  }
  assert.ok(store.state.sessions.size <= 32, `会话表要有上限，实际 ${store.state.sessions.size}`)

  const stop = definition.data({ sessionId: 's-live' }, () => {}, { locale: 'zh-CN' })
  assert.equal(store.state.sessions.has('s-live'), true)
  stop()
  assert.equal(store.state.sessions.has('s-live'), false, '面板关了要删会话')
})

// ---------- N10：保存时顺带迁移，别把上次没写回的迁移丢掉 ----------

test('N10: 保存别家时，磁盘上还没迁移的服务也会一起升级', async (t) => {
  const home = await homeFor(t)
  const legacy = { ...presetDraft('newapi', { base: 'https://relay.example.test' }), id: 'p_legacy22', enriched: false }
  delete legacy.extraUrl
  delete legacy.extraFields
  const other = providerOf({ id: 'p_other111', name: 'other' })
  await saveConfig(seedConfig([legacy, other]), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  // 模拟「启动迁移只留在内存」：把盘上那份再写回未迁移状态
  const disk = await loadConfig(configPath(home))
  await saveConfig(seedConfig([legacy, other]), configPath(home))
  assert.equal((await loadConfig(configPath(home))).providers[0].enriched, false)

  // 保存另一家服务：mutate 里对整份 providers 再跑一次 upgradeProvider
  await store.actions['card-edit']({}, { value: { id: other.id } })
  const effects = await store.actions.save({}, event({ 'data.form.name': 'other2' }))
  assert.equal((Array.isArray(effects) ? effects.at(-1) : effects).text, '已保存')
  const saved = await loadConfig(configPath(home))
  assert.equal(saved.providers.find((provider) => provider.id === legacy.id).enriched, true)
  assert.ok(saved.providers.find((provider) => provider.id === legacy.id).extraUrl.includes('/api/subscription/self'))
  assert.ok(disk.providers.length === 2)
})
