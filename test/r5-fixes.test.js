// 2026-12-12 审计 P1-3 的回归：启动时配置读坏，不许把空配置写回磁盘。
//
// 旧行为：ensureReady() 用容错读拿到空配置 → 坏文件被备份成 config.json.bad-* →
// 启动迁移那一趟 updateConfig 带着 allowCreate=true（内存里 0 家服务）→ 立刻写回一份
// 空配置。备份还在、线上已经是空壳，用户界面看起来「一家服务都没了」。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { configDir, configPath, loadConfigReport, saveConfig } from '../lib/config.js'
import { presetDraft } from '../lib/presets.js'
import { createStore } from '../lib/index.js'

async function homeFor (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-r5-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return home
}

const event = (values) => ({ locale: 'zh-CN', value: { values } })
const seedConfig = (providers) => ({ v: 1, providers, settings: { refreshOnOpen: false, timeoutMs: 12000 } })
const providerOf = (overrides = {}) => ({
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
})

const exists = (file) => fs.stat(file).then(() => true, () => false)

test('P1-3: 启动时 JSON 读坏 → 不写空配置，保存同样拒绝', async (t) => {
  const home = await homeFor(t)
  await fs.mkdir(configDir(home), { recursive: true })
  const broken = '{"v":1,"providers":[{"id":"p_aaaa1111","secret":"sk-KEEP'
  await fs.writeFile(configPath(home), broken)

  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()

  assert.equal(store.state.configDamaged, true, '坏配置要留下降级标记')
  assert.equal(await exists(configPath(home)), false, '坏文件已备份，但绝不能顺手写回一份空配置')
  const files = await fs.readdir(configDir(home))
  assert.deepEqual(files.filter((name) => /^config\.json(\.|$)/.test(name) && name === 'config.json'), [])

  // 保存新服务也要拿同一条口径挡住：磁盘上没有可用的配置基线，不写。
  await store.actions.add({}, {})
  await store.actions['choose-template']({}, { value: { preset: 'deepseek' } })
  const effects = await store.actions.save({}, event({ 'data.form.name': '新服务', 'data.form.secret': 'sk-new' }))
  const toast = Array.isArray(effects) ? effects.at(-1) : effects
  assert.match(String(toast.text), /读不出来或版本不认识|不是合法 JSON|另一个实例|消失了|保存失败/)
  assert.equal(await exists(configPath(home)), false, '保存失败后仍然不许落一份空配置')
})

test('P1-3: 版本不符同样置位；正常配置不置位', async (t) => {
  const home = await homeFor(t)
  await fs.mkdir(configDir(home), { recursive: true })
  await fs.writeFile(configPath(home), JSON.stringify({ v: 99, providers: [] }))
  const report = await loadConfigReport(configPath(home))
  assert.equal(report.damaged, true)
  assert.equal(report.config.providers.length, 0)

  // 正常配置：damaged=false，允许后续「首次创建」判定按老口径走。
  const good = await homeFor(t)
  await saveConfig(seedConfig([providerOf()]), configPath(good))
  const ok = await loadConfigReport(configPath(good))
  assert.equal(ok.damaged, false)
  assert.equal(ok.config.providers.length, 1)

  // 文件根本不存在 = 首次安装，不算坏。
  const fresh = await homeFor(t)
  const none = await loadConfigReport(configPath(fresh))
  assert.equal(none.damaged, false)
  assert.equal(none.config.providers.length, 0)
})

test('P1-3: 坏配置下 store 正常起来（不因降级标记抛错），刷新不炸', async (t) => {
  const home = await homeFor(t)
  await fs.mkdir(configDir(home), { recursive: true })
  await fs.writeFile(configPath(home), '{oops')
  const store = createStore({ home, fetchImpl: async () => new Response('{}') })
  await store.ensureReady()
  assert.equal(store.state.config.providers.length, 0)
  assert.equal(store.state.configDamaged, true)
  await store.actions.refresh({}, {})            // 不抛就算过：空配置下刷新是空转
  assert.equal(await exists(configPath(home)), false, '刷新不能顺手补一份空配置到磁盘')
})
