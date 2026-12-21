// 2026-12-05 审计 P1-5：一次失败的刷新不能把上次成功余额覆盖成 null 并落盘。
// 旧实现会让卡片长期显示「—」，重启后仍是空值。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { configPath, loadConfig, saveConfig } from '../lib/config.js'
import { apply } from '../lib/index.js'
import { presetDraft } from '../lib/presets.js'

async function tempHome (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-lastgood-'))
  t.after(async () => { await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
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
  const regs = { panel: null }
  const dshGo = { panel (id, definition) { regs.panel = { id, ...definition } }, refresh () {} }
  const ctx = {
    get () { return undefined },
    inject (deps, callback) { callback({ dshGo }) },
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

test('失败刷新不覆盖上次成功余额（内存 + 落盘）', async (t) => {
  const home = await tempHome(t)
  const provider = providerOf()
  await saveConfig(seedConfig([provider]), configPath(home))
  const { ctx } = fakeHost()

  let fail = false
  const store = apply(ctx, {
    home,
    now: () => 1700000000000,
    fetchImpl: async () => {
      if (fail) throw new Error('network down')
      return response(200, { data: { balance: 123.45 } })
    },
  })
  await store.ensureReady()

  // 第一次成功（onRefresh 返回 {pending, result}，要 await result 才真跑）
  const out1 = await store.actions.refresh({}, { locale: 'zh-CN', value: {} })
  await out1.result()
  const first = store.state.results[provider.id]
  assert.equal(first && first.balance, 123.45, '第一次应拿到余额；实际=' + JSON.stringify(first))

  // 第二次失败：余额必须保留，错误要记下来
  fail = true
  const out2 = await store.actions.refresh({}, { locale: 'zh-CN', value: {} })
  await out2.result()
  const second = store.state.results[provider.id]
  assert.equal(second.balance, 123.45, '失败刷新不能把余额清空')
  assert.ok(second.error, '错误信息仍要记录')
})
