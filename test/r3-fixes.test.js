// 2026-11-28 第三轮复审（r3-ab）的回归测试：R3-1/R3-2/R3-3 + R3-5/R3-6。
// 每条都能在「旧写法」下变红（见修复报告「第 3 轮补修」的回滚对照表）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { configDir, configPath, loadConfig, saveConfig, updateConfig } from '../lib/config.js'
import { formatUsage, sanitizeLabel } from '../lib/format.js'
import { presetDraft } from '../lib/presets.js'
import { createStore } from '../lib/index.js'
import { maskUrlQuery, resolveMaskedUrl } from '../lib/view.js'

async function homeFor (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-r3-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return home
}

const event = (values, locale = 'zh-CN') => ({ locale, value: { values } })
const scope = (sessionId) => ({ sessionId })
const seedConfig = (providers) => ({ v: 1, providers, settings: { refreshOnOpen: false, timeoutMs: 12000 } })
const lockPath = (home) => path.join(configDir(home), '.config.json.lock')
const tokenPath = (home) => `${lockPath(home)}.takeover`
const DEAD_PID = 2147483646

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

// 等一个 Promise，超时就 assert 失败（旧实现是死循环，不能让 runner 挂死）。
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

async function writeFileAt (file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content)
}

// ---------- R3-1：接管令牌的失败分支不能忙等自旋 ----------

test('R3-1: 接管令牌还新鲜时，按 waitMs 报错而不是转满 staleMs', { timeout: 10000 }, async (t) => {
  const home = await homeFor(t)
  await saveConfig(seedConfig([]), configPath(home))
  // 一把死锁 + 一个新新鲜令牌（模拟接管途中被 SIGKILL）
  await writeFileAt(lockPath(home), `${DEAD_PID} 0\n`)
  await writeFileAt(tokenPath(home), `${DEAD_PID} 0\n`)
  const started = Date.now()
  await assert.rejects(
    () => withDeadline(
      updateConfig((current) => ({ write: false, config: current }), configPath(home), { waitMs: 300, staleMs: 5000 }),
      2500,
      '接管令牌分支在空转（旧实现不看 waitMs）',
    ),
    /正被另一个实例写入|空转/,
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1200, `不能绕过 waitMs 空转，实际 ${elapsed}ms`)
})

test('R3-1: 接管令牌被建成目录时立即报错，不自旋', { timeout: 10000 }, async (t) => {
  const home = await homeFor(t)
  await saveConfig(seedConfig([]), configPath(home))
  await writeFileAt(lockPath(home), `${DEAD_PID} 0\n`)
  await fs.mkdir(tokenPath(home))
  const started = Date.now()
  await assert.rejects(
    () => withDeadline(
      updateConfig((current) => ({ write: false, config: current }), configPath(home), { waitMs: 500, staleMs: 300 }),
      2500,
      '令牌是目录时永久自旋（旧实现）',
    ),
    /接管令牌不是普通文件|永久自旋/,
  )
  assert.ok(Date.now() - started < 1000, `不能自旋，实际 ${Date.now() - started}ms`)
})

test('R3-1: 过期令牌能被清掉，接管照常完成', { timeout: 10000 }, async (t) => {
  const home = await homeFor(t)
  await saveConfig(seedConfig([]), configPath(home))
  await writeFileAt(lockPath(home), `${DEAD_PID} 0\n`)
  await writeFileAt(tokenPath(home), `${DEAD_PID} 0\n`)
  const old = new Date(Date.now() - 60000)
  await fs.utimes(tokenPath(home), old, old)
  await fs.utimes(lockPath(home), old, old)
  const out = await updateConfig((current) => ({
    write: true,
    config: { ...current, providers: [providerOf()] },
  }), configPath(home), { waitMs: 2000, staleMs: 300 })
  assert.equal(out.changed, true)
  assert.equal((await loadConfig(configPath(home))).providers.length, 1)
})

// ---------- R3-2：打码 URL 按参数还原 ----------

test('R3-2: 只改 query 时，打码的 token 能还原回去', async (t) => {
  const home = await homeFor(t)
  const original = 'https://api.example.test/balance?token=REAL-TOKEN&x=1'
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const sa = scope('s-a')
  await store.actions.add(sa, {})
  await store.actions['choose-template'](sa, { value: { preset: 'custom' } })
  const shown = 'https://api.example.test/balance?token=***&x=1'
  await store.actions['auto-unit'](sa, { locale: 'zh-CN', value: { values: { 'data.form.url': original } } })
  await store.actions['auto-unit'](sa, { locale: 'zh-CN', value: { values: { 'data.form.url': original } } })
  assert.equal(store.panelData({ locale: 'zh-CN' }, sa).form.url, shown)
  const effects = await store.actions.save(sa, event({
    'data.form.name': '带 token',
    'data.form.url': 'https://api.example.test/balance?token=***&x=2',
    'data.form.secret': 'sk-test',
    'data.form.balancePath': 'data.balance',
  }))
  assert.equal(effects.at(-1).text, '已保存')
  assert.equal((await loadConfig(configPath(home))).providers[0].url,
    'https://api.example.test/balance?token=REAL-TOKEN&x=2')
})

test('R3-2: 路径往后加一级（同前缀）时仍能还原，不把 *** 写进配置', async (t) => {
  const home = await homeFor(t)
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const sa = scope('s-b')
  await store.actions.add(sa, {})
  await store.actions['choose-template'](sa, { value: { preset: 'custom' } })
  await store.actions['auto-unit'](sa, { locale: 'zh-CN', value: { values: { 'data.form.url': 'https://api.example.test/balance?token=REAL-TOKEN' } } })
  store.panelData({ locale: 'zh-CN' }, sa)
  const effects = await store.actions.save(sa, event({
    'data.form.name': '改路径',
    'data.form.url': 'https://api.example.test/balance/v2?token=***',
    'data.form.secret': 'sk-test',
    'data.form.balancePath': 'data.balance',
  }))
  assert.equal(effects.at(-1).text, '已保存')
  assert.equal((await loadConfig(configPath(home))).providers[0].url,
    'https://api.example.test/balance/v2?token=REAL-TOKEN')
})

test('R3-2: 换 origin / 换路径前缀时拒绝保存，不写 ***', async (t) => {
  for (const [label, nextUrl] of [
    ['换 origin', 'https://evil.example.test/balance?token=***'],
    ['换路径', 'https://api.example.test/other?token=***'],
  ]) {
    const home = await homeFor(t)
    const store = createStore({ home, fetchImpl: async () => new Response('{}') })
    await store.ensureReady()
    const sa = scope('s-c')
    await store.actions.add(sa, {})
    await store.actions['choose-template'](sa, { value: { preset: 'custom' } })
    await store.actions['auto-unit'](sa, { locale: 'zh-CN', value: { values: { 'data.form.url': 'https://api.example.test/balance?token=REAL-TOKEN' } } })
    store.panelData({ locale: 'zh-CN' }, sa)
    const effects = await store.actions.save(sa, event({
      'data.form.name': label,
      'data.form.url': nextUrl,
      'data.form.secret': 'sk-test',
      'data.form.balancePath': 'data.balance',
    }))
    const toast = Array.isArray(effects) ? effects.at(-1) : effects
    assert.match(String(toast.text), /打了码/, label)
    assert.equal((await loadConfig(configPath(home))).providers.length, 0, `${label}: 不能写盘`)
  }
})

test('R3-2: 会话里没有原文时，手工带着 *** 的地址也保存不了', async (t) => {
  const home = await homeFor(t)
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  const sa = scope('s-d')
  await store.actions.add(sa, {})
  await store.actions['choose-template'](sa, { value: { preset: 'custom' } })
  const effects = await store.actions.save(sa, event({
    'data.form.name': '手打',
    'data.form.url': 'https://api.example.test/balance?token=***',
    'data.form.secret': 'sk-test',
    'data.form.balancePath': 'data.balance',
  }))
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  assert.match(String(toast.text), /打码|\*\*\*/)
  assert.equal((await loadConfig(configPath(home))).providers.length, 0)
})

test('R3-2: 打码函数的边界（userinfo、code/jwt/k、解析不了的相对地址）', () => {
  assert.equal(maskUrlQuery('https://user:pw@api.example.test/b?token=x').value,
    'https://***:***@api.example.test/b?token=***')
  const raw = maskUrlQuery('https://api.example.test/b?code=AUTH&jwt=J1&k=K1&page=2').value
  assert.equal(raw.includes('AUTH'), false)
  assert.equal(raw.includes('J1'), false)
  assert.equal(raw.includes('K1'), false)
  assert.match(raw, /page=2/)
  // 解析不了的相对地址草稿也要打码
  const relative = maskUrlQuery('api.example.test/balance?token=REAL-TOKEN&x=1')
  assert.equal(relative.value.includes('REAL-TOKEN'), false)
  assert.match(relative.value, /token=\*\*\*/)
  // 还原：参数级
  assert.deepEqual(
    resolveMaskedUrl('https://a.test/b?token=***&x=2', 'https://a.test/b?token=T&x=1'),
    { value: 'https://a.test/b?token=T&x=2', unresolved: false },
  )
  assert.equal(resolveMaskedUrl('https://b.test/b?token=***', 'https://a.test/b?token=T').unresolved, true)
})

test('P3-1: fragment 凭据也打码；按参还原保留原始 + 编码', () => {
  const fragment = maskUrlQuery('https://api.example.test/b#access_token=SECRET&state=ok')
  assert.equal(fragment.value.includes('SECRET'), false)
  assert.match(fragment.value, /access_token=\*\*\*/)
  assert.match(fragment.value, /state=ok/)
  assert.match(maskUrlQuery('https://api.example.test/b#token=SECRET').value, /#token=\*\*\*/)

  const original = 'https://x.test/a?token=ab+cd%2Fef&x=1'
  const masked = maskUrlQuery(original)
  assert.equal(masked.value, 'https://x.test/a?token=***&x=1')
  assert.deepEqual(resolveMaskedUrl(masked.value, original), { value: original, unresolved: false })
})

test('P3-2: 展示标签清洗 C0/C1、U+2028 与双向控制符', () => {
  assert.equal(sanitizeLabel('a\u0000b\u2028c\u202ed', 64), 'a b c d')
  assert.equal(sanitizeLabel('近7天   Token\u200b', 5), '近7天 T')
})

// ---------- R3-3：运行期「文件消失」不能当首次创建 ----------

test('R3-3: 启动后 config.json 被删掉，保存必须拒绝而不是只剩新增那家', async (t) => {
  const home = await homeFor(t)
  const providers = [
    providerOf({ id: 'p_aaaa1111', name: 'A' }),
    providerOf({ id: 'p_bbbb2222', name: 'B', url: 'https://b.example.test/balance' }),
    providerOf({ id: 'p_cccc3333', name: 'C', url: 'https://c.example.test/balance' }),
  ]
  await saveConfig(seedConfig(providers), configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  await fs.rm(configPath(home))

  await store.actions.add({}, {})
  await store.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  const effects = await store.actions.save({}, event({ 'data.form.name': '新服务', 'data.form.secret': 'sk-new' }))
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  // 2026-12-01：save 失败现在会带出真实原因（锁被占 / 配置被改坏 / 运行期消失），
  // 以前统一成「保存失败，检查主机存储」，处理方式完全不同却给同一句话。
  assert.match(String(toast.text), /不是合法 JSON|另一个实例|消失了|保存失败/)
  await assert.rejects(() => fs.access(configPath(home)), '不能悄悄重建一份只有新增服务的配置')
})

test('R3-3: 内存本来就是空的（首次安装/重启后），仍允许创建配置', async (t) => {
  const home = await homeFor(t)
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  await store.actions.add({}, {})
  await store.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  const effects = await store.actions.save({}, event({ 'data.form.name': '首装', 'data.form.secret': 'sk-first' }))
  assert.equal(effects.at(-1).text, '已保存')
  assert.equal((await loadConfig(configPath(home))).providers.length, 1)
})

// ---------- R3-5 / R3-6 ----------

test('R3-5: 老用量字段没有 kind 时，% 也按边界收口', () => {
  const legacy = { symbol: '%', decimals: 0, usageScale: false }
  assert.equal(formatUsage(legacy, { value: 99.96 }, 'zh'), '>99.9')
  assert.equal(formatUsage(legacy, { value: 0.04 }, 'zh'), '<0.1')
  assert.equal(formatUsage(legacy, { value: 48 }, 'zh'), '48')
})

test('R3-6: 没有 pid 的新鲜锁也能等到接管，不用白等满 waitMs', { timeout: 10000 }, async (t) => {
  const home = await homeFor(t)
  await saveConfig(seedConfig([]), configPath(home))
  await writeFileAt(lockPath(home), '') // 没 pid：只能靠 mtime 判陈旧
  const started = Date.now()
  const out = await updateConfig((current) => ({
    write: true,
    config: { ...current, providers: [providerOf()] },
  }), configPath(home), { waitMs: 100, staleMs: 200 })
  assert.equal(out.changed, true)
  const elapsed = Date.now() - started
  assert.ok(elapsed < 2000, `应该等到接管而不是直接失败，实际 ${elapsed}ms`)
})

test('R3-4: 给已有服务补同源用量/附加端点，不该被判成换站点（不必重填密钥）', async (t) => {
  const home = await homeFor(t)
  await saveConfig({
    v: 1,
    providers: [{
      id: 'p_relay001', name: 'Relay', preset: 'custom', url: 'https://relay.example.test/api/balance',
      method: 'GET', authType: 'bearer', secret: 'sk-relay-OLD', secretHeader: 'Authorization',
      secretParam: 'key', tokenPath: '', tokenHeader: '', tokenPrefix: '', headersText: '',
      bodyText: '', balancePath: 'data.balance', currencyPath: '', detailPaths: [], usageUrl: '',
      usageMethod: 'GET', usageArrayPath: '', usageFields: [], extraUrl: '', extraMethod: 'GET',
      extraArrayPath: '', extraFields: [], generation: '', username: '', loginUserField: 'username',
      loginUrl: '', symbol: '¥', decimals: 2,
    }],
    settings: { refreshOnOpen: false, timeoutMs: 12000 },
  }, configPath(home))
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()

  // 1) 同源新增 usageUrl，密钥留空 —— 必须能存
  await store.actions['card-edit']({}, { locale: 'zh-CN', value: { id: 'p_relay001' } })
  let effects = await store.actions.save({}, {
    locale: 'zh-CN',
    value: { values: {
      'data.form.name': 'Relay',
      'data.form.usageUrl': 'https://relay.example.test/api/usage',
      'data.form.usageFieldsText': '近7天调用=calls',
      'data.form.secret': '',
    } },
  })
  const first = Array.isArray(effects) ? effects.at(-1) : effects
  assert.equal(first.text, '已保存', '同源新增端点不该要求重填密钥')
  let saved = (await loadConfig(configPath(home))).providers[0]
  assert.equal(saved.secret, 'sk-relay-OLD', '旧密钥应当复用')
  assert.equal(saved.usageUrl, 'https://relay.example.test/api/usage')

  // 2) 换成别的 origin —— 仍然必须拦住
  await store.actions['card-edit']({}, { locale: 'zh-CN', value: { id: saved.id } })
  effects = await store.actions.save({}, {
    locale: 'zh-CN',
    value: { values: {
      'data.form.name': 'Relay',
      'data.form.extraUrl': 'https://evil.example.test/api/cost',
      'data.form.extraFieldsText': '消耗=cost',
      'data.form.secret': '',
    } },
  })
  const second = Array.isArray(effects) ? effects.at(-1) : effects
  assert.equal(second.text, '换了站点或平台，请重新填密钥', '跨 origin 新增端点仍然要重填')
  saved = (await loadConfig(configPath(home))).providers[0]
  assert.equal(saved.secret, 'sk-relay-OLD')
  assert.equal(saved.extraUrl, '', '被拒的那次不能落盘')
  store.dispose()
})
