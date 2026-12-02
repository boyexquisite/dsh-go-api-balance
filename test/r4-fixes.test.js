// 2026-12-02 第四轮：删除也要认 generation。
// 确认删除之后、真正写盘之前，别的实例可能刚保存过这条服务（generation 变了）；
// 这时必须拒绝删除，不能拿旧确认去删别人的新版本。旧写法下这条测试会变红。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { configPath, loadConfig, saveConfig } from '../lib/config.js'
import { apply } from '../lib/index.js'
import { presetDraft } from '../lib/presets.js'
import { words } from '../lib/view.js'

async function tempHome (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-r4-'))
  t.after(async () => {
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return home
}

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

function fakeHost () {
  const regs = { panel: null, refreshIds: [] }
  const dshGo = {
    panel (id, definition) { regs.panel = { id, ...definition } },
    refresh (id) { regs.refreshIds.push(id) },
  }
  const ctx = {
    get () { return undefined },
    inject (deps, callback) {
      assert.deepEqual(deps, ['dshGo'])
      callback({ dshGo })
    },
  }
  return { ctx, regs }
}

function response (status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([['content-type', 'application/json']]),
    async text () { return JSON.stringify(body) },
    async json () { return body },
  }
}

const seedConfig = (providers) => ({ v: 1, providers, settings: { refreshOnOpen: false, timeoutMs: 12000 } })

test('R4: 确认删除期间服务被别处改过，删除被拒、新版本还在', async (t) => {
  const home = await tempHome(t)
  const provider = providerOf()
  await saveConfig(seedConfig([provider]), configPath(home))
  const { ctx } = fakeHost()
  const store = apply(ctx, {
    home,
    now: () => Date.now(),
    fetchImpl: async () => response(200, { data: { balance: 1 } }),
  })
  await store.ensureReady()

  // 1) 进入确认态：记下这条服务当时的 generation
  await store.actions['card-delete']({}, { locale: 'zh-CN', value: { id: provider.id } })
  assert.deepEqual(store.state.confirmDelete, { id: provider.id, generation: 'g1' })

  // 2) 别的实例保存了同一条服务（generation 换成 g2）
  const disk = await loadConfig(configPath(home))
  await saveConfig({
    ...disk,
    providers: disk.providers.map((item) => (item.id === provider.id ? { ...item, name: '别处改的', generation: 'g2' } : item)),
  }, configPath(home))

  // 3) 旧确认点下去：不能删
  const effects = await store.actions['card-delete-confirm']({}, { locale: 'zh-CN', value: { id: provider.id } })
  assert.equal(store.state.config.providers.length, 1, '内存里不能删掉别处刚改的新版本')
  assert.equal(store.state.config.providers[0].name, '别处改的')
  assert.equal(store.state.confirmDelete, null, '冲突后要清掉确认态')
  const saved = await loadConfig(configPath(home))
  assert.equal(saved.providers.length, 1, '磁盘上也不能删')
  assert.equal(saved.providers[0].generation, 'g2')
  const toast = effects.filter((effect) => effect && typeof effect.text === 'string').at(-1)
  assert.equal(toast && toast.text, words('zh-CN').deleteConflict)
})

test('R4: generation 没变时照常删除', async (t) => {
  const home = await tempHome(t)
  const provider = providerOf()
  await saveConfig(seedConfig([provider]), configPath(home))
  const { ctx } = fakeHost()
  const store = apply(ctx, {
    home,
    now: () => Date.now(),
    fetchImpl: async () => response(200, { data: { balance: 1 } }),
  })
  await store.ensureReady()

  await store.actions['card-delete']({}, { locale: 'zh-CN', value: { id: provider.id } })
  await store.actions['card-delete-confirm']({}, { locale: 'zh-CN', value: { id: provider.id } })
  assert.equal(store.state.config.providers.length, 0)
  assert.equal((await loadConfig(configPath(home))).providers.length, 0)
})


test('R4: 老配置（没有 generation）在别处被改过后，旧确认删不掉', async (t) => {
  const home = await tempHome(t)
  const provider = providerOf({ generation: '' })
  await saveConfig(seedConfig([provider]), configPath(home))
  const { ctx } = fakeHost()
  const store = apply(ctx, {
    home,
    now: () => Date.now(),
    fetchImpl: async () => response(200, { data: { balance: 1 } }),
  })
  await store.ensureReady()

  await store.actions['card-delete']({}, { locale: 'zh-CN', value: { id: provider.id } })
  assert.deepEqual(store.state.confirmDelete, { id: provider.id, generation: '' })

  const disk = await loadConfig(configPath(home))
  await saveConfig({
    ...disk,
    providers: disk.providers.map((item) => (item.id === provider.id ? { ...item, generation: 'g2' } : item)),
  }, configPath(home))

  await store.actions['card-delete-confirm']({}, { locale: 'zh-CN', value: { id: provider.id } })
  const saved = await loadConfig(configPath(home))
  assert.equal(saved.providers.length, 1, '老配置的旧确认把别处新版本删掉了')
  assert.equal(saved.providers[0].generation, 'g2')
})
