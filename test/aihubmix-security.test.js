import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/index.js'
import { configPath, loadConfig, saveConfig, saveResults, loadResults, resultsPath } from '../lib/config.js'
import { presetDraft } from '../lib/presets.js'
import { providerForm, FORM_LIMITS } from '../lib/view.js'

async function homeFor (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-isolated-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return home
}
const event = (values) => ({ locale: 'zh-CN', value: { values } })
const response = () => new Response(JSON.stringify({ success: true, data: { quota: 1, used_quota: 0, request_count: 0 } }), { status: 200 })

test('AIHubMix saves and refreshes only the chosen proxy, and protects key on new origin', async (t) => {
  const home = await homeFor(t)
  const calls = []
  const store = createStore({ home, fetchImpl: async (url, init) => { calls.push({ url, init }); return response() } })
  await store.ensureReady()
  await store.actions.add({}, {})
  await store.actions['choose-template']({}, { value: { preset: 'aihubmix' } })
  let effects = await store.actions.save({}, event({ 'data.form.url': 'https://proxy-a.example.test/precise', 'data.form.secret': 'FAKE-key-A' }))
  assert.equal(effects.at(-1).text, '已保存')
  let saved = (await loadConfig(configPath(home))).providers[0]
  assert.equal(saved.url, 'https://proxy-a.example.test/precise')
  await store.actions.refresh({}, {}).result(new AbortController().signal)
  assert.ok(calls.length > 0)
  assert.ok(calls.every(({ url }) => url === 'https://proxy-a.example.test/precise'))
  await store.actions['card-edit']({}, { value: { id: saved.id } })
  effects = await store.actions.save({}, event({ 'data.form.url': 'https://proxy-b.example.test/precise', 'data.form.secret': '' }))
  assert.equal(effects.at(-1).text, '换了站点或平台，请重新填密钥')
  assert.equal((await loadConfig(configPath(home))).providers[0].url, saved.url)
  effects = await store.actions.save({}, event({ 'data.form.url': 'https://proxy-b.example.test/precise', 'data.form.secret': 'FAKE-key-B' }))
  assert.equal(effects.at(-1).text, '已保存')
  saved = (await loadConfig(configPath(home))).providers[0]
  assert.equal(saved.url, 'https://proxy-b.example.test/precise')
  assert.equal(saved.secret, 'FAKE-key-B')
  await store.actions.refresh({}, {}).result(new AbortController().signal)
  const newCalls = calls.filter(({ url }) => url.includes('proxy-b'))
  assert.ok(newCalls.length > 0)
  assert.ok(newCalls.every(({ init }) => JSON.stringify(init).includes('FAKE-key-B') && !JSON.stringify(init).includes('FAKE-key-A')))
})

test('AIHubMix edit warns when the visible URL is clipped', () => {
  const url = `https://proxy.example.test/${'a'.repeat(FORM_LIMITS.url + 10)}`
  const form = providerForm({ ...presetDraft('aihubmix'), url })
  assert.equal([...form.url].length, FORM_LIMITS.url)
  assert.equal(form.clipped, true)
})

test('AIHubMix empty or invalid URL cannot silently fall back', async (t) => {
  const home = await homeFor(t)
  const calls = []
  const store = createStore({ home, fetchImpl: async (url) => { calls.push(url); return response() } })
  await store.ensureReady()
  await store.actions.add({}, {})
  await store.actions['choose-template']({}, { value: { preset: 'aihubmix' } })
  for (const url of ['', 'not-a-url', 'http://remote.example.test/path']) {
    const effects = await store.actions.save({}, event({ 'data.form.url': url, 'data.form.secret': 'FAKE-key' }))
    assert.notEqual(Array.isArray(effects) ? effects.at(-1).text : effects.text, '已保存')
  }
  assert.equal((await loadConfig(configPath(home))).providers.length, 0)
  assert.deepEqual(calls, [])
})

test('pending old result write cannot overwrite save invalidation', async (t) => {
  const home = await homeFor(t)
  const provider = { ...presetDraft('aihubmix'), id: 'p_testabcd', secret: 'FAKE-old', enriched: true }
  await saveConfig({ v: 1, providers: [provider], settings: { refreshOnOpen: false, timeoutMs: 12000 } }, configPath(home))
  let releaseWrite, signalStarted
  const blocked = new Promise((resolve) => { releaseWrite = resolve })
  const started = new Promise((resolve) => { signalStarted = resolve })
  let writes = 0
  const store = createStore({ home, fetchImpl: async () => response(), writeResults: async (data, file) => {
    if (++writes === 1) { signalStarted(); await blocked }
    await saveResults(data, file)
  } })
  await store.ensureReady()
  const refresh = store.actions.refresh({}, {}).result(new AbortController().signal)
  await started
  await store.actions['card-edit']({}, { value: { id: provider.id } })
  const saving = store.actions.save({}, event({ 'data.form.enabled': false }))
  releaseWrite()
  await Promise.all([refresh, saving])
  const results = await loadResults(resultsPath(home))
  assert.equal(results.results[provider.id], undefined)
  assert.ok(writes >= 2)
})

test('extra GET origin cannot authorize moving a secret POST body there', async (t) => {
  const home = await homeFor(t)
  const provider = { ...presetDraft('deepseek'), id: 'p_testabcd', preset: 'custom', url: 'https://a.example.test/balance', method: 'POST', secret: 'FAKE-old', bodyText: '{"password":"FAKE-body"}', extraUrl: 'https://b.example.test/extra', extraFields: [{ label: 'extra', path: 'data.value' }], enriched: true }
  await saveConfig({ v: 1, providers: [provider], settings: { refreshOnOpen: false, timeoutMs: 12000 } }, configPath(home))
  const calls = []
  const store = createStore({ home, fetchImpl: async (url, init) => { calls.push({ url, init }); return response() } })
  await store.ensureReady()
  await store.actions['card-edit']({}, { value: { id: provider.id } })
  const changes = { 'data.form.url': 'https://b.example.test/balance', 'data.form.extraUrl': '', 'data.form.extraFieldsText': '', 'data.form.secret': 'FAKE-new' }
  // 2026-11-28：表单不再回显旧的自定义头/请求体，换 origin 时留空即视为清空，
  // 旧凭据不会跟着到新目标（比原来「先拒绝一次、要求手动清空」更直接）。
  const effects = await store.actions.save({}, event(changes))
  assert.equal(effects.at(-1).text, '已保存')
  assert.equal((await loadConfig(configPath(home))).providers[0].url, 'https://b.example.test/balance')
  await store.actions.refresh({}, {}).result(new AbortController().signal)
  assert.equal(calls.length, 0, 'neither saving nor batch refresh can send a custom POST')
  const selected = { value: { id: provider.id } }
  await store.actions['card-refresh']({}, selected)
  assert.equal(calls.length, 0, 'asking for confirmation must not send the request')
  const pending = await store.actions['card-refresh-confirm']({}, selected)
  await pending.result(new AbortController().signal)
  const newCalls = calls.filter(({ url }) => url === 'https://b.example.test/balance')
  assert.equal(calls.length, 1)
  assert.equal(newCalls.length, 1)
  assert.equal(newCalls[0].init.method, 'POST')
  assert.equal(new Headers(newCalls[0].init.headers).get('authorization'), 'Bearer FAKE-new')
  assert.doesNotMatch(JSON.stringify(newCalls[0].init), /FAKE-body|FAKE-old/)
  store.dispose()
})

test('enabling POST cannot send a previously unused stored body implicitly', async (t) => {
  const home = await homeFor(t)
  const provider = { ...presetDraft('deepseek'), id: 'p_testabcd', preset: 'custom', url: 'https://a.example.test/balance', method: 'GET', secret: 'FAKE-old', bodyText: '{"password":"FAKE-body"}', enriched: true }
  await saveConfig({ v: 1, providers: [provider], settings: { refreshOnOpen: false, timeoutMs: 12000 } }, configPath(home))
  const store = createStore({ home, fetchImpl: async () => response() })
  await store.ensureReady()
  await store.actions['card-edit']({}, { value: { id: provider.id } })
  const effects = await store.actions.save({}, event({ 'data.form.method': 'POST' }))
  assert.match(effects.at(-1).text, /清空/)
  assert.equal((await loadConfig(configPath(home))).providers[0].method, 'GET')
})

test('custom headers and body cannot follow a new origin even with a new secret', async (t) => {
  const home = await homeFor(t)
  const provider = { ...presetDraft('deepseek'), id: 'p_testabcd', preset: 'custom', url: 'https://old.example.test/balance', secret: 'FAKE-old', headersText: '{"X-Key":"FAKE-header"}', bodyText: '{"key":"FAKE-body"}', enriched: true }
  await saveConfig({ v: 1, providers: [provider], settings: { refreshOnOpen: false, timeoutMs: 12000 } }, configPath(home))
  const calls = []
  const store = createStore({ home, fetchImpl: async (url, init) => { calls.push({ url, init }); return response() } })
  await store.ensureReady()
  await store.actions['card-edit']({}, { value: { id: provider.id } })
  const effects = await store.actions.save({}, event({ 'data.form.url': 'https://new.example.test/balance', 'data.form.secret': 'FAKE-new' }))
  assert.equal(effects.at(-1).text, '已保存')
  assert.equal((await loadConfig(configPath(home))).providers[0].url, 'https://new.example.test/balance')
  const saved = (await loadConfig(configPath(home))).providers[0]
  assert.equal(saved.headersText, '')
  assert.equal(saved.bodyText, '')
  await store.actions.refresh({}, {}).result(new AbortController().signal)
  const newCalls = calls.filter(({ url }) => url.includes('new.example.test'))
  assert.ok(newCalls.length > 0)
  assert.ok(newCalls.every(({ init }) => !/FAKE-header|FAKE-body|FAKE-old/.test(JSON.stringify(init))))
})

test('clearExtra: 同源编辑可以显式清掉已保存的请求头和请求体', async (t) => {
  const home = await homeFor(t)
  const provider = {
    ...presetDraft('deepseek'),
    id: 'p_testabcd',
    preset: 'custom',
    url: 'https://a.example.test/balance',
    method: 'GET',
    secret: 'FAKE-old',
    headersText: '{"X-Key":"FAKE-header"}',
    bodyText: '{"password":"FAKE-body"}',
    enriched: true,
  }
  await saveConfig({ v: 1, providers: [provider], settings: { refreshOnOpen: false, timeoutMs: 12000 } }, configPath(home))
  const store = createStore({ home, fetchImpl: async () => response() })
  await store.ensureReady()
  await store.actions['card-edit']({}, { value: { id: provider.id } })
  // 表单不回显旧值；同源留空本来=沿用，所以「删除」需要一个显式开关。
  const effects = await store.actions.save({}, event({ 'data.form.method': 'POST', 'data.form.clearExtra': true }))
  assert.equal(effects.at(-1).text, '已保存')
  const saved = (await loadConfig(configPath(home))).providers[0]
  assert.equal(saved.headersText, '')
  assert.equal(saved.bodyText, '')
  assert.equal(saved.method, 'POST')
})

test('同源换方法时用户填的新请求体不被当作旧值拦截', async (t) => {
  const home = await homeFor(t)
  const provider = { ...presetDraft('deepseek'), id: 'p_ctest01', preset: 'custom', url: 'https://a.example.test/balance', method: 'GET', secret: 'FAKE-old', bodyText: '{"old":"OLD"}', enriched: true }
  await saveConfig({ v: 1, providers: [provider], settings: { refreshOnOpen: false, timeoutMs: 12000 } }, configPath(home))
  const store = createStore({ home, fetchImpl: async () => response() })
  await store.ensureReady()
  await store.actions['card-edit']({}, { value: { id: 'p_ctest01' } })
  const effects = await store.actions.save({}, event({ 'data.form.method': 'POST', 'data.form.bodyText': '{"new":"VALUE"}' }))
  assert.equal(effects.at(-1).text, '已保存')
  const saved = (await loadConfig(configPath(home))).providers[0]
  assert.equal(saved.method, 'POST')
  assert.equal(saved.bodyText, '{"new":"VALUE"}')
})

test('删掉可选端点不会顺手清掉主请求仍在用的头和体', async (t) => {
  const home = await homeFor(t)
  const provider = {
    ...presetDraft('deepseek'),
    id: 'p_ctest02',
    preset: 'custom',
    url: 'https://a.example.test/balance',
    method: 'POST',
    secret: 'FAKE-old',
    headersText: '{"X-Key":"OLD"}',
    bodyText: '{"old":"OLD"}',
    extraUrl: 'https://a.example.test/extra',
    extraFields: [{ label: 'x', path: 'data.v' }],
    enriched: true,
  }
  await saveConfig({ v: 1, providers: [provider], settings: { refreshOnOpen: false, timeoutMs: 12000 } }, configPath(home))
  const store = createStore({ home, fetchImpl: async () => response() })
  await store.ensureReady()
  await store.actions['card-edit']({}, { value: { id: 'p_ctest02' } })
  const effects = await store.actions.save({}, event({ 'data.form.extraUrl': '', 'data.form.extraFieldsText': '' }))
  assert.equal(effects.at(-1).text, '已保存')
  const saved = (await loadConfig(configPath(home))).providers[0]
  assert.equal(saved.extraUrl, '')
  assert.equal(saved.headersText, '{"X-Key":"OLD"}', '主请求没换目标，头要留着')
  assert.equal(saved.bodyText, '{"old":"OLD"}')
})
