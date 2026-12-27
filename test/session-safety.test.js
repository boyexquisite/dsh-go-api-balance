import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { configPath, loadConfig, saveConfig } from '../lib/config.js'
import { createStore } from '../lib/index.js'
import { presetDraft } from '../lib/presets.js'
import { requiresConfirmation } from '../lib/refresh-policy.js'
import { sessionOf } from '../lib/view.js'

const a = { sessionId: 'phone' }
const b = { sessionId: 'tablet' }
const idEvent = (id) => ({ locale: 'zh-CN', value: { id } })
const submit = (values) => ({
  locale: 'zh-CN',
  value: { values: Object.fromEntries(Object.entries(values).map(([field, value]) => ['data.form.' + field, value])) },
})
const toast = (effects) => Array.isArray(effects) ? effects.at(-1).text : effects.toast || effects.text
const provider = (id, extra = {}) => ({
  ...presetDraft('custom'),
  id, generation: 'g-' + id, name: id, enriched: true,
  url: 'https://api.example.test/balance', secret: 'fixture-' + id, balancePath: 'data.balance',
  ...extra,
})
const paid = provider('p_aaaa1111', {
  method: 'POST', url: 'https://api.example.test/v1/chat/completions',
  balancePath: '@header:x-credits', bodyText: '{"max_tokens":1}',
})
const free = provider('p_bbbb2222')
const second = provider('p_cccc3333')
const success = (id, balance = 75) => ({ id, ok: true, balance, usage: [], fetchedAt: Date.now() })
const refreshCard = (store, scope, id) => store.actions['card-refresh'](scope, idEvent(id))
const confirm = (store, scope, id) => store.actions['card-refresh-confirm'](scope, idEvent(id))
const edit = (store, scope, id) => store.actions['card-edit'](scope, idEvent(id))

async function setup (t, providers, { auto = false, query, writeResults } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-session-'))
  const calls = []
  const runner = {
    clearTokenCache () {},
    async queryAll (items, options) {
      const ids = items.map((item) => item.id)
      calls.push(ids)
      return query ? query(ids, options) : ids.map((id) => success(id))
    },
  }
  const store = createStore({ home, runner, writeResults: writeResults || (async () => {}) })
  t.after(async () => {
    store.dispose()
    await fs.rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 })
  })
  await saveConfig({ v: 1, providers, settings: { refreshOnOpen: auto, timeoutMs: 4000 } }, configPath(home))
  let panel
  store.attach({ panel (_id, definition) { panel = definition }, refresh () {} })
  await store.ensureReady()
  return { store, panel, calls, home, disk: async () => (await loadConfig(configPath(home))).providers }
}

test('POST 主请求或启用的 POST 用量请求需要确认，普通 GET 与登录换取 token 不需要', () => {
  assert.equal(requiresConfirmation(paid), true)
  assert.equal(requiresConfirmation({ ...free, method: ' post ' }), true)
  assert.equal(requiresConfirmation({ ...free, authType: 'login', loginUrl: 'https://id.example.test/token' }), false)
  assert.equal(requiresConfirmation({ ...free, balancePath: '@header:x-credits' }), false)
  const usage = { ...free, usageMethod: 'POST', usageUrl: 'https://api.example.test/usage' }
  assert.equal(requiresConfirmation(usage), false)
  assert.equal(requiresConfirmation({ ...usage, usageFields: [{ label: '用量', path: 'count' }] }), true)
})

test('单独配置 POST 时，订阅、批量刷新、编辑保存均零请求', async (t) => {
  const { panel, store, calls } = await setup(t, [paid], { auto: true })
  const cancel = panel.data(a, () => {}, { locale: 'zh-CN' })
  await nextTurn()
  const batch = store.actions.refresh(a, idEvent(paid.id))
  assert.match(toast(await batch.result()), /确认/)
  await edit(store, a, paid.id)
  assert.equal(toast(await store.actions.save(a, submit({ name: '支付前确认' }))), '已保存')
  await nextTurn()
  assert.deepEqual(calls, [])
  cancel()
})

test('混合列表的后台、批量和保存补刷跳过 POST，单卡只请求指定服务', async (t) => {
  const { panel, store, calls } = await setup(t, [paid, free, second], { auto: true })
  const cancel = panel.data(a, () => {}, { locale: 'zh-CN' })
  await nextTurn()
  await store.actions.refresh(a, idEvent(paid.id)).result()
  await (await refreshCard(store, a, second.id)).result()
  await edit(store, a, second.id)
  await store.actions.save(a, submit({ name: '普通查询' }))
  await nextTurn()
  assert.deepEqual(calls, [
    [free.id, second.id], [free.id, second.id], [second.id], [second.id],
  ])
  cancel()
})

test('打开面板、保存和切换会话仅自动刷新各自缺失或过期的 GET，手动刷新不受限制', async (t) => {
  const { panel, store, calls } = await setup(t, [paid, free, second], { auto: true })
  const original = success(free.id)
  store.state.results[free.id] = original
  const cancel = panel.data(a, () => {}, { locale: 'zh-CN' })
  await nextTurn()
  assert.deepEqual(calls, [[second.id]])
  assert.strictEqual(store.state.results[free.id], original)
  original.fetchedAt -= 120000
  const next = panel.data(b, () => {}, { locale: 'en-US' })
  await nextTurn()
  assert.deepEqual(calls, [[second.id], [free.id]])
  await store.actions.refresh(a, idEvent(free.id)).result()
  assert.deepEqual(calls.at(-1), [free.id, second.id])
  next()
  cancel()
})

test('旧成功记录刚刷新失败时，重复打开不会立即重试，过期或损坏的时间戳可以恢复', async (t) => {
  const { panel, store, calls } = await setup(t, [free, second], { auto: true })
  const previous = { ...success(free.id), fetchedAt: Date.now() - 200000, lastError: '失败', lastErrorAt: Date.now() }
  store.state.results[free.id] = previous
  store.state.results[second.id] = { ...success(second.id), fetchedAt: Date.now() + 86400000 }
  for (const scope of [a, b]) {
    const cancel = panel.data(scope, () => {}, { locale: 'zh-CN' })
    await nextTurn()
    cancel()
  }
  assert.deepEqual(calls, [[second.id]])
  assert.strictEqual(store.state.results[free.id], previous)
  previous.lastErrorAt -= 120000
  const cancel = panel.data(a, () => {}, { locale: 'zh-CN' })
  await nextTurn()
  assert.deepEqual(calls, [[second.id], [free.id]])
  cancel()
})

test('编辑已有 Ace 平台令牌时沿用原鉴权，隐藏字段不能要求邮箱密码或偷换端点', async (t) => {
  const legacy = {
    ...presetDraft('acedata'), authType: 'bearer', loginUrl: '', username: '', secret: 'fixture-legacy-token',
    id: free.id, enriched: true, generation: 'rev-1',
  }
  const { panel, store, disk } = await setup(t, [legacy])
  const caps = { locale: 'zh-CN', components: ['form', 'tabs', 'textField'] }
  await edit(store, a, legacy.id)
  const view = JSON.stringify(panel.view(a, caps))
  assert.match(view, /平台令牌/)
  assert.doesNotMatch(view, /data\.form\.username|fixture-legacy-token|邮箱|密码/)
  const result = await store.actions.save(a, submit({
    name: '通用余额', secret: '', username: 'unexpected@example.test', authType: 'login',
    url: 'https://unrelated.example.test/', loginUrl: 'https://unrelated.example.test/login',
  }))
  assert.equal(toast(result), '已保存')
  const [saved] = await disk()
  assert.equal(saved.name, '通用余额')
  assert.equal(saved.authType, 'bearer')
  assert.equal(saved.username, '')
  assert.equal(saved.secret, legacy.secret)
  assert.equal(saved.url, legacy.url)
  assert.equal(saved.loginUrl, '')
  assert.equal(saved.usageUrl, legacy.usageUrl)
})

test('计费确认只对当前会话和服务生效，取消、重放或停用均不发送', async (t) => {
  const disabled = { ...second, enabled: false }
  const { store, calls } = await setup(t, [paid, free, disabled])
  assert.equal((await confirm(store, a, paid.id)).pending, undefined)
  await refreshCard(store, a, paid.id)
  assert.equal(sessionOf(store.state, a).confirmRefreshId, paid.id)
  assert.equal((await confirm(store, b, paid.id)).pending, undefined)
  assert.equal((await confirm(store, a, free.id)).pending, undefined)
  assert.equal((await refreshCard(store, a, disabled.id)).pending, undefined)
  await refreshCard(store, a, paid.id)
  await store.actions['card-refresh-cancel'](a, idEvent(paid.id))
  assert.equal((await confirm(store, a, paid.id)).pending, undefined)
  await refreshCard(store, a, paid.id)
  const pending = await confirm(store, a, paid.id)
  assert.equal((await confirm(store, a, paid.id)).pending, undefined)
  assert.deepEqual(calls, [])
  await pending.result()
  await pending.result()
  assert.deepEqual(calls, [[paid.id]])
})

test('待确认和已确认但未启动的任务均不授权修改后的 POST，取消信号不发请求', async (t) => {
  const { store, calls } = await setup(t, [paid])
  await refreshCard(store, a, paid.id)
  await refreshCard(store, b, paid.id)
  const pending = await confirm(store, b, paid.id)
  await edit(store, b, paid.id)
  await store.actions.save(b, submit({ name: '新配置' }))
  assert.equal((await confirm(store, a, paid.id)).pending, undefined)
  await pending.result()
  await refreshCard(store, a, paid.id)
  await (await confirm(store, a, paid.id)).result(AbortSignal.abort())
  assert.deepEqual(calls, [])
})

test('两个面板同时确认同一 POST，执行中只会发送一次', async (t) => {
  const pending = Promise.withResolvers()
  const { store, calls } = await setup(t, [paid], { query: () => pending.promise })
  await refreshCard(store, a, paid.id)
  await refreshCard(store, b, paid.id)
  const first = await confirm(store, a, paid.id)
  const other = await confirm(store, b, paid.id)
  const running = first.result()
  await nextTurn()
  assert.match(toast(await other.result()), /正在刷新/)
  assert.equal((await refreshCard(store, b, paid.id)).pending, undefined)
  pending.resolve([success(paid.id)])
  await running
  assert.deepEqual(calls, [[paid.id]])
})

test('已确认后另一实例替换 POST 目标，即便未更新 generation 也不能按旧凭据发送', async (t) => {
  const { store, home, calls } = await setup(t, [paid])
  await refreshCard(store, a, paid.id)
  const pending = await confirm(store, a, paid.id)
  const config = await loadConfig(configPath(home))
  config.providers[0].url = 'https://other.example.test/completions'
  await saveConfig(config, configPath(home))
  assert.match(toast(await pending.result()), /确认/)
  assert.deepEqual(calls, [])
  assert.equal(store.state.config.providers[0].url, config.providers[0].url)
  assert.equal((await confirm(store, a, paid.id)).pending, undefined)
})

test('已确认后配置消失或损坏时，拒绝付费请求且不覆盖原文件', async (t) => {
  const { store, home, calls } = await setup(t, [paid])
  const file = configPath(home)
  for (const damaged of [false, true]) {
    await refreshCard(store, a, paid.id)
    const pending = await confirm(store, a, paid.id)
    if (damaged) await fs.writeFile(file, '{invalid-json')
    else await fs.unlink(file)
    assert.match(toast(await pending.result()), /失败/)
    if (damaged) assert.equal(await fs.readFile(file, 'utf8'), '{invalid-json')
    else await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  }
  assert.deepEqual(calls, [])
})

test('双击同一自动表单仅新增一个服务，等待保存时的第二次提交不会引起多余请求', async (t) => {
  const { store, calls, disk } = await setup(t, [])
  await store.actions.add(a, {})
  const values = { url: free.url, secret: 'fixture-key' }
  const both = await Promise.all([
    store.actions.save(a, submit(values)),
    store.actions.save(a, submit({ secret: values.secret, url: values.url })),
  ])
  assert.deepEqual(both.map(toast), ['已保存', '已保存'])
  assert.equal((await disk()).length, 1)
  assert.equal(calls.length, 1)
})

for (const failed of [false, true]) {
  test('较早整批' + (failed ? '抛错' : '返回') + '只更新未被后发单卡刷新覆盖的服务', async (t) => {
    const delayed = Promise.withResolvers()
    const { store } = await setup(t, [free, second], {
      query: (ids) => ids.length === 2 ? delayed.promise : [success(free.id, 999), success(second.id, 444)],
    })
    const old = store.actions.refresh(a, {}).result()
    await nextTurn()
    await (await refreshCard(store, b, free.id)).result()
    assert.equal(store.state.results[second.id], undefined, '忽略单卡查询返回的无关服务')
    if (failed) delayed.reject(new Error('fixture-only-error'))
    else delayed.resolve([success(free.id, 111), success(second.id, 222)])
    await old
    assert.equal(store.state.results[free.id].balance, 999)
    assert.equal(store.state.results[free.id].error, undefined)
    assert.equal(store.state.results[second.id].ok, !failed)
    assert.equal(store.state.results[second.id].balance, failed ? null : 222)
  })
}

test('同面板提交后切换服务，旧表单按提交时的 URL 掩码恢复，不能覆盖后来打开的草稿', async (t) => {
  const first = { ...free, url: free.url + '?token=aaa%2Bbbb&day=1' }
  const other = { ...second, url: second.url + '?token=ccc%2Bddd&day=1' }
  const { store, disk } = await setup(t, [first, other])
  await edit(store, a, first.id)
  const mask = store.panelData({}, a).form.url
  assert.equal(mask, free.url + '?token=***&day=1')
  const request = submit({ url: mask.replace('day=1', 'day=2'), id: second.id, internalDraft: 'unexpected' })
  const saving = store.actions.save(a, request)
  await edit(store, a, other.id)
  assert.equal(toast(await saving), '已保存')
  const [saved, untouched] = await disk()
  assert.equal(saved.id, first.id)
  assert.equal(saved.url, first.url.replace('day=1', 'day=2'))
  assert.equal(untouched.url, other.url)
  const session = sessionOf(store.state, a)
  assert.equal(session.formOpen, true)
  assert.equal(session.editingId, second.id)
  assert.equal(session.form.url, other.url)
  assert.equal(session.masks.get('url').original, other.url)
})

test('旧保存失败不回写新打开的表单，即便两次打开同一服务', async (t) => {
  const { store, disk } = await setup(t, [free])
  await edit(store, a, free.id)
  const old = store.actions.save(a, submit({ url: 'https://other.example.test/balance', secret: '' }))
  await edit(store, a, free.id)
  assert.match(toast(await old), /重.*密钥/)
  assert.equal(sessionOf(store.state, a).form.url, free.url)
  assert.equal((await disk())[0].url, free.url)
})

test('旧登录密码只允许沿用到原登录站，用量站与登录站不能相互授权', async (t) => {
  const login = {
    ...free, authType: 'login', username: 'fixture-account', loginUrl: 'https://login.example.test/login',
    usageUrl: 'https://usage.example.test/usage', usageFields: [{ label: '调用', path: 'hits' }],
  }
  const { store, calls, disk } = await setup(t, [login])
  for (const fields of [
    { loginUrl: 'https://usage.example.test/login' },
    { loginUrl: 'https://api.example.test/login' },
    { url: 'https://login.example.test/balance' },
  ]) {
    await edit(store, a, free.id)
    const result = await store.actions.save(a, submit({ ...fields, secret: '' }))
    assert.match(toast(result), /重.*密钥/)
    assert.equal((await disk())[0].loginUrl, login.loginUrl)
  }
  assert.deepEqual(calls, [])
})

test('自动模板锁定 GET，不能从过期下拉与额外字段改为自定义 POST 或偷换目标', async (t) => {
  const { store, disk } = await setup(t, [])
  await store.actions.add(a, {})
  const session = sessionOf(store.state, a)
  assert.equal(session.quickStart, true)
  assert.equal(session.presetOrigin, 'auto')
  await store.actions['preset-change'](a, { value: { value: 'acedata' } })
  assert.equal(session.form.preset, 'auto')
  const invalid = await store.actions.save(a, submit({ url: 'http://api.example.test', secret: 'fixture-key' }))
  assert.match(toast(invalid), /HTTPS/i)
  assert.equal(session.quickStart, true)
  assert.equal(session.pickTemplate, true)
  assert.equal(session.formOpen, false)
  assert.equal(session.form.preset, 'auto')
  assert.deepEqual(await disk(), [])
  const effects = await store.actions.save(a, submit({
    preset: 'custom', url: free.url, secret: 'fixture-key', method: 'POST', bodyText: '{"extra":"not-sent"}',
    usageUrl: 'https://other.example.test/usage', usageFieldsText: '调用=hits', id: free.id,
  }))
  assert.equal(toast(effects), '已保存')
  const [saved] = await disk()
  assert.equal(saved.preset, 'auto')
  assert.equal(saved.method, 'GET')
  assert.equal(saved.url, free.url)
  assert.equal(saved.usageUrl, '')
  assert.equal(saved.bodyText, '')
  assert.notEqual(saved.id, free.id)
  assert.equal(session.quickStart, false)
})

test('完整数据流含 v1 行摘要且按语言分开，操作 patch 不包含其他语言或余额数据', async (t) => {
  const { store, panel } = await setup(t, [free, second])
  const zh = []
  const en = []
  panel.view(a, { locale: 'zh-CN', components: ['form', 'textField', 'tabs'] })
  const cancelZh = panel.data(a, (item) => zh.push(item), { protocol: 1, locale: 'zh-CN' })
  const cancelEn = panel.data(a, (item) => en.push(item), { protocol: 1, locale: 'en-US' })
  await nextTurn()
  assert.equal(zh.at(-1).rows.length, 2)
  assert.equal(en.at(-1).rows.length, 2)
  assert.notEqual(zh.at(-1).cards[0].status, en.at(-1).cards[0].status)
  const editing = await edit(store, a, free.id)
  const refreshed = await store.actions.refresh(a, { locale: 'zh-CN' }).result()
  for (const effects of [editing, refreshed]) {
    const patch = effects.find((effect) => effect.type === 'patch')
    assert.equal(patch.data.cards, undefined)
    assert.equal(patch.data.rows, undefined)
    assert.ok(Buffer.byteLength(JSON.stringify(patch.data)) <= 16384)
    assert.ok(!JSON.stringify(patch.data).includes(free.secret))
  }
  assert.equal(refreshed[0].data.form, undefined)
  cancelZh()
  assert.equal(sessionOf(store.state, a).formOpen, true)
  cancelEn()
  assert.equal(store.state.sessions.has(a.sessionId), false)
})

test('无 sessionId 面板关闭后清除其草稿与 URL 原文，其他会话仍能编辑', async (t) => {
  const { store, panel } = await setup(t, [{ ...free, url: free.url + '?token=one' }, second])
  const closeFeatures = panel.data({}, () => {}, { locale: 'zh-CN' })
  const closeOther = panel.data(b, () => {}, { locale: 'en-US' })
  await edit(store, {}, free.id)
  await edit(store, b, second.id)
  assert.equal(store.state.masks.size, 1)
  closeFeatures()
  assert.equal(store.state.formOpen, false)
  assert.equal(store.state.form.url, '')
  assert.equal(store.state.masks.size, 0)
  assert.equal(sessionOf(store.state, b).editingId, second.id)
  closeOther()
})

// 按 DSH Go 2.3.0 PluginDraftController 的实际传值，直接使用视图给出的绑定路径。
const nativeCaps = {
  app: '2.3.0', protocol: 1, locale: 'zh-CN',
  components: ['form', 'textField', 'stepper', 'number', 'select', 'toggle', 'tabs', 'stack', 'list', 'actions'],
}
function bindingsOf (view) {
  const inputs = {}
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.bind) inputs[node.bind.split('.').at(-1)] = node
    for (const child of Object.values(node)) visit(child)
  }
  visit(view)
  return inputs
}
function nativeSubmit (inputs, fields) {
  const values = Object.fromEntries(Object.entries(fields).map(([key, value]) => [inputs[key].bind, value]))
  return { surface: 'panels', locale: 'zh-CN', value: { values } }
}

test('2.3.0 同会话两台设备切换服务，草稿路径不复用，过期或混合表单不能串改目标', async (t) => {
  const { panel, store, disk } = await setup(t, [free, second])
  panel.view(a, nativeCaps)
  let data
  const cancel = panel.data(a, (snapshot) => { data = snapshot }, { protocol: 1, locale: 'zh-CN' })
  await edit(store, a, free.id)
  const first = bindingsOf(panel.view(a, nativeCaps))
  const old = nativeSubmit(first, { name: '旧窗口', secret: 'fixture-old' })
  const firstKey = first.name.bind.split('.')[1]
  assert.notEqual(firstKey, 'form')
  assert.equal(data[firstKey].name, free.name)
  const effects = await edit(store, a, second.id)
  const next = bindingsOf(panel.view(a, nativeCaps))
  const nextKey = next.name.bind.split('.')[1]
  assert.notEqual(first.secret.bind, next.secret.bind)
  assert.equal(data[firstKey], undefined)
  assert.equal(data[nextKey].name, second.name)
  const patch = effects.find((effect) => effect.type === 'patch').data
  assert.equal(patch[firstKey], null)
  assert.equal(patch[nextKey].secret, '')
  const mixed = nativeSubmit(next, { name: '混用' })
  mixed.value.values[first.secret.bind] = 'fixture-other'
  for (const event of [old, mixed, submit({ name: '无版本旧窗口' })]) {
    assert.match(toast(await panel.actions.save(a, event)), /过期/)
  }
  assert.equal((await disk())[1].name, second.name)
  const saved = await panel.actions.save(a, nativeSubmit(next, { name: '新窗口' }))
  assert.equal(toast(saved), '已保存')
  assert.equal((await disk())[1].name, '新窗口')
  assert.equal((await disk())[1].secret, second.secret)
  assert.match(toast(await panel.actions.save(a, old)), /过期/)
  cancel()
})

test('2.3.0 自动添加可提交并防重放，切换模板及取消后不接受旧草稿', async (t) => {
  const { panel, store, disk } = await setup(t, [])
  panel.view(a, nativeCaps)
  await store.actions.add(a, {})
  const first = bindingsOf(panel.view(a, nativeCaps))
  const stale = nativeSubmit(first, { url: free.url, secret: 'fixture-auto' })
  await panel.actions['other-templates'](a, {})
  await panel.actions['quick-start'](a, {})
  assert.match(toast(await panel.actions.save(a, stale)), /过期/)
  const next = bindingsOf(panel.view(a, nativeCaps))
  const current = nativeSubmit(next, { url: free.url, secret: 'fixture-auto' })
  assert.equal(toast(await panel.actions.save(a, current)), '已保存')
  assert.match(toast(await panel.actions.save(a, current)), /过期/)
  assert.equal((await disk()).length, 1)
  await store.actions.add(a, {})
  const abandoned = bindingsOf(panel.view(a, nativeCaps))
  await panel.actions['form-cancel'](a, {})
  assert.match(toast(await panel.actions.save(a, nativeSubmit(abandoned, { url: free.url }))), /过期/)
  assert.equal((await disk()).length, 1)
})

test('2.3.0 选择平台与切换货币等 onChange 保持同一表单路径，拒绝切换前已排队的旧事件', async (t) => {
  const { panel, store } = await setup(t, [])
  panel.view(a, nativeCaps)
  await panel.actions['choose-template'](a, { value: { preset: 'newapi' } })
  const first = bindingsOf(panel.view(a, nativeCaps))
  const send = (input, value) => panel.actions[input.onChange](a, {
    surface: 'panels', locale: 'zh-CN', value: { bind: input.bind, value },
  })
  await send(first.autoUnit, false)
  await send(first.autoUnit, false)
  assert.equal(sessionOf(store.state, a).form.autoUnit, false)
  await send(first.preset, 'oneapi')
  assert.equal(sessionOf(store.state, a).form.preset, 'oneapi')
  const current = bindingsOf(panel.view(a, { ...nativeCaps, locale: 'en-US' }))
  assert.equal(current.secret.bind, first.secret.bind)
  await panel.actions['choose-template'](a, { value: { preset: 'newapi' } })
  await send(first.preset, 'oneapi')
  assert.equal(sessionOf(store.state, a).form.preset, 'newapi')
  const after = bindingsOf(panel.view(a, nativeCaps))
  assert.notEqual(after.secret.bind, first.secret.bind)
  assert.equal(toast(await panel.actions.save(a, nativeSubmit(after, {
    name: '新服务', siteBase: 'https://relay.example.test', secret: 'fixture-new',
  }))), '已保存')
})

test('低版本与未报告版本的独立面板继续使用 data.form，仍能提交和刷新', async (t) => {
  const { panel, store, disk } = await setup(t, [free])
  for (const app of [undefined, '2.2.9', 'unknown']) {
    const caps = { ...nativeCaps, app }
    const scope = { sessionId: 'compat-' + app }
    panel.view(scope, caps)
    await edit(store, scope, free.id)
    const fields = bindingsOf(panel.view(scope, caps))
    assert.equal(fields.name.bind, 'data.form.name')
    const name = '旧端-' + app
    assert.equal(toast(await panel.actions.save(scope, nativeSubmit(fields, { name }))), '已保存')
    assert.equal((await disk())[0].name, name)
  }
})

test('2.3.0 原生自定义表单完整路径与最大 ASCII 字段提交仍在 4096 字节内', async (t) => {
  const { panel, store } = await setup(t, [{ ...paid, headersText: '{"extra":"fixture"}' }])
  panel.view(a, nativeCaps)
  await edit(store, a, paid.id)
  const inputs = bindingsOf(panel.view(a, nativeCaps))
  assert.ok(inputs.secret && inputs.headersText && inputs.bodyText)
  const values = {}
  for (const input of Object.values(inputs)) {
    if (input.type === 'textField') values[input.bind] = 'x'.repeat(input.maxLength)
    if (input.type === 'number') values[input.bind] = 0.000001
    if (input.type === 'select') values[input.bind] = input.options[0].value ?? input.options[0]
    if (input.type === 'toggle') values[input.bind] = true
    if (input.type === 'stepper') values[input.bind] = input.min
  }
  const bytes = Buffer.byteLength(JSON.stringify({ values }))
  assert.ok(bytes <= 4096, '表单提交为 ' + bytes + ' 字节')
})

test('从真实视图逐层读取收费卡动作，翻页会撤销确认，回到原页可以重新确认一次', async (t) => {
  const providers = Array.from({ length: 9 }, (_, index) => ({ ...paid, id: 'p_paid000' + index }))
  const { panel, calls } = await setup(t, providers)
  const target = providers[0].id
  const click = async (id) => {
    const view = panel.view(a, nativeCaps)
    const find = (node) => {
      if (!node || typeof node !== 'object') return
      if (node.action === id) return { id, args: {} }
      if (node.action?.id === id && node.action.args?.id === target) return node.action
      for (const child of Object.values(node)) {
        const action = find(child)
        if (action) return action
      }
    }
    const action = find(view)
    assert.ok(action, '视图缺少 ' + id)
    return panel.actions[id](a, { surface: 'panels', locale: 'zh-CN', value: action.args })
  }
  await click('card-menu')
  await click('card-refresh')
  await click('page-next')
  const stale = await panel.actions['card-refresh-confirm'](a, idEvent(target))
  assert.equal(stale.pending, undefined)
  await click('page-prev')
  await click('card-menu')
  await click('card-refresh')
  assert.deepEqual(calls, [])
  const pending = await click('card-refresh-confirm')
  await pending.result()
  assert.deepEqual(calls, [[target]])
})
