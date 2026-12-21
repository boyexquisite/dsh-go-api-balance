// 保存分支的边界回归：模板枚举必须「正向名单」，未知模板不许被当成简单模板；
// 「目标已被删」的收尾只能收掉这次提交的那张表单，不能顺手吃掉用户的新动作。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { PRESET_IDS } from '../lib/constants.js'
import { createStore } from '../lib/index.js'
import { sessionOf } from '../lib/view.js'

async function homeFor (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-save-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return home
}

const SCOPE = { sessionId: 's-save' }
// 三种事件的形状不一样：点按带 id、选模板带 preset、提交/onChange 带 values。
const idEvent = (id) => ({ locale: 'zh-CN', value: { id } })
const pickEvent = (preset) => ({ locale: 'zh-CN', value: { preset } })
const submitEvent = (values) => ({
  locale: 'zh-CN',
  value: { values: Object.fromEntries(Object.entries(values).map(([k, v]) => [`data.form.${k}`, v])) },
})

async function configOf (home) {
  const file = path.join(home, 'cache', 'dsh-go-api-balance', 'config.json')
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

// 走完整路径：添加 → 选模板 → 填表 → 保存。返回最后一次事件的效果（可能是数组或单个对象）。
async function saveViaForm (store, preset, values) {
  await store.actions.add(SCOPE, { locale: 'zh-CN', value: {} })
  await store.actions['choose-template'](SCOPE, pickEvent(preset))
  return store.actions.save(SCOPE, submitEvent(values))
}

const effectsOf = (result) => (Array.isArray(result) ? result : [result])
const toastOf = (result) => effectsOf(result).find((item) => item && item.type === 'toast')

test('保存：未知模板落 custom 草稿，不会被当成简单模板', async (t) => {
  const home = await homeFor(t)
  const store = createStore({ home, fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' }) })
  t.after(() => store.dispose())
  await store.ensureReady()
  // 模拟「PRESET_IDS 里新增了一个还没写保存分支的模板」
  PRESET_IDS.push('brand-new-preset')
  t.after(() => { const at = PRESET_IDS.indexOf('brand-new-preset'); if (at >= 0) PRESET_IDS.splice(at, 1) })
  const effects = await saveViaForm(store, 'custom', {
    // 平台下拉带回一个 PRESET_IDS 里有、但保存分支没写过的值
    preset: 'brand-new-preset',
    name: '新模板',
    url: 'https://new.example.com/v1/balance',
    secret: 'sk-new',
    balancePath: 'data.balance',
    symbol: '$',
    divisor: 3,
    // 自定义明细必须原样留下：简单模板会把 seed.detailPaths 铺进来
    detailText: '自己的一行=data.self',
  })
  const toast = toastOf(effects)
  assert.ok(toast && !toast.text.includes('失败'), `保存应该成功：${toast && toast.text}`)
  const config = await configOf(home)
  const provider = config.providers[0]
  assert.equal(provider.preset, 'brand-new-preset')
  assert.equal(provider.url, 'https://new.example.com/v1/balance')
  assert.equal(provider.symbol, '$')
  assert.equal(provider.divisor, 3)
  // 简单模板的痕迹（seed 的 detailPaths）一个都不许出现
  assert.deepEqual(provider.detailPaths, [{ label: '自己的一行', path: 'data.self' }])
})

test('保存：每个已知模板走各自分支，simple 名单里的都保留模板种子', async (t) => {
  const home = await homeFor(t)
  const store = createStore({ home, fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' }) })
  t.after(() => store.dispose())
  await store.ensureReady()
  const simple = ['deepseek', 'acedata', 'kimi', 'mimo', 'openrouter', 'aihubmix',
    'openai-cost', 'anthropic-cost', 'openai-codex', 'opencode-go', 'commandcode']
  for (const preset of simple) {
    assert.ok(PRESET_IDS.includes(preset), `${preset} 必须在 PRESET_IDS 里`)
  }
  // 逐个真存一遍：能落盘、preset 不被改写
  for (const preset of ['deepseek', 'openrouter', 'openai-codex', 'opencode-go', 'commandcode']) {
    const effects = await saveViaForm(store, preset, {
      name: `名称-${preset}`,
      secret: preset === 'openai-codex' ? '' : 'sk-test',
      url: 'https://user.example.com/x',
      enabled: true,
    })
    const toast = toastOf(effects)
    assert.ok(toast && /已保存/.test(toast.text), `${preset} 保存失败：${toast && toast.text}`)
    const config = await configOf(home)
    const provider = config.providers.find((item) => item.preset === preset)
    assert.ok(provider, `${preset} 没落盘`)
    // 简单模板的 url 来自模板种子（aihubmix 除外，用例里没选它）
    assert.notEqual(provider.url, 'https://user.example.com/x', `${preset} 应该用模板种子地址`)
    // deepseek 的 autoUnit 在表单没给值时回落到模板默认（false）
    if (preset === 'deepseek') assert.equal(provider.autoUnit, false)
  }
})

test('保存：目标在排队期间被别处删掉时，只收掉这次的表单，不吃掉新动作', async (t) => {
  const home = await homeFor(t)
  const fetchImpl = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' })
  const owner = createStore({ home, fetchImpl })
  const other = createStore({ home, fetchImpl })
  t.after(() => { owner.dispose(); other.dispose() })

  // 另一处先存一家服务
  await other.ensureReady()
  await other.actions.add(SCOPE, { locale: 'zh-CN', value: {} })
  await other.actions['choose-template'](SCOPE, pickEvent('deepseek'))
  await other.actions.save(SCOPE, submitEvent({ name: '会被删掉', secret: 'sk-deepseek' }))
  await owner.ensureReady()

  // owner 打开这条的编辑表单（captured.existing 非空）
  const id = (await configOf(home)).providers[0].id
  await owner.actions['card-edit'](SCOPE, idEvent(id))
  const session = sessionOf(owner.state, SCOPE)
  assert.equal(session.formOpen, true)

  // 另一处把它删掉；owner 内存里还认为它存在
  await other.actions['card-delete'](SCOPE, idEvent(id))
  await other.actions['card-delete-confirm'](SCOPE, idEvent(id))

  // 排队期间用户已经在同一个面板里点了「添加服务」（模板选择器打开）
  session.pickTemplate = true
  session.presetOrigin = 'openrouter'

  const effects = await owner.actions.save(SCOPE, submitEvent({ name: '旧的', secret: 'sk-old' }))
  const toast = toastOf(effects)
  assert.ok(toast, '应当给出提示')
  assert.match(toast.text, /先选一个服务/)

  // 这次提交的表单被收掉了
  assert.equal(session.formOpen, false)
  assert.equal(session.editingId, '')
  // 但用户的新动作还在：模板选择器没被关掉、模板来源没被清掉
  assert.equal(session.pickTemplate, true, '排队期间打开的模板选择器被顺手清掉了')
  assert.equal(session.presetOrigin, 'openrouter', '排队期间的新模板来源被顺手清掉了')
})
