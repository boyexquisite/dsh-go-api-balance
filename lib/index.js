// 插件注册与点按处理：面板 balance、数据缓存与动作。
import {
  RESULTS_VERSION,
  configPath,
  resultsPath,
  loadConfigReport,
  loadConfigStrict,
  loadResults,
  saveResults,
  updateConfig,
  validateProvider,
} from './config.js'
import { PRESET_IDS } from './constants.js'
import { newapiSubscriptionFields, presetDraft } from './presets.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createRunner } from './query.js'
import { currentPeriod } from './billing-endpoints.js'
import { autoDraft, displayActions } from './actions.js'
import { requiresConfirmation } from './refresh-policy.js'
import { urlInputError } from './url.js'
import {
  servicePages,
  stateForSession,
  createState,
  draftForm,
  normalizeSiteBase,
  emptyForm,
  isEditableCaps,
  panelData,
  panelView,
  parseDetailText,
  providerForm,
  resolveMaskedUrl,
  sessionKeyOf,
  sessionOf,
  words,
} from './view.js'

const PANEL_ID = 'balance'

const STALE_MS = 60000
// 前台刷新要赶在宿主的 30s pending 之前收尾；后台刷新给更宽的总预算。
const MANUAL_TOTAL_TIMEOUT_MS = 28000
const BACKGROUND_TOTAL_TIMEOUT_MS = 120000
const CACHE_LIMIT = 24
const PENDING_TIMEOUT_MS = 30000
const TOAST_MAX_CHARS = 40
const FORM_FIELDS = new Set(Object.keys(emptyForm()))

function supportsScopedDrafts (caps) {
  if (!isEditableCaps(caps)) return false
  const parts = /^(\d+)\.(\d+)\.\d+(?:[+-].*)?$/.exec(caps?.app || '')
  return Boolean(parts && (Number(parts[1]) > 2 || (Number(parts[1]) === 2 && Number(parts[2]) >= 3)))
}

function nowOf (options) {
  return typeof options.now === 'function' ? options.now : Date.now
}

function clipToast (value) {
  const text = typeof value === 'string' ? value : String(value === undefined || value === null ? '' : value)
  return [...text].slice(0, TOAST_MAX_CHARS).join('')
}

function timeoutOf (settings) {
  const value = Number(settings && settings.timeoutMs)
  if (!Number.isFinite(value)) return 12000
  return Math.min(30000, Math.max(4000, Math.round(value)))
}

function stringValue (value) {
  return typeof value === 'string' ? value : ''
}

function enabledProviders (state, { includeManual = false } = {}) {
  const providers = state && state.config && Array.isArray(state.config.providers) ? state.config.providers : []
  return providers.filter((provider) => provider && provider.enabled !== false &&
    (includeManual || !requiresConfirmation(provider)))
}

function findProvider (state, id) {
  const providers = state && state.config && Array.isArray(state.config.providers) ? state.config.providers : []
  return providers.find((provider) => provider && provider.id === id) || null
}

// v2.0 迁移：老版 new-api 配置里的「订阅额度」字段是错的（/api/user/self 不返回），
// 改成正确的 /api/subscription/self 附加请求。只在缺额外信息时补，不改用户其它设置。
// v0.6.0 迁移：按模板补新加的卡片明细/附加字段（只补缺，不覆盖用户已有项）。
// v0.7.2：迁移只做一次（provider.enriched 落盘），之后用户删掉的默认项不会被重新加回来。
const MAX_DETAILS = 6
const MAX_EXTRA_FIELDS = 4
const ENRICH_DETAIL_PRESETS = ['newapi', 'oneapi', 'openrouter', 'aihubmix', 'openai-codex', 'commandcode']
const SUBSCRIPTION_ORDER = ['订阅剩余', '订阅到期', '订阅总量', '订阅已用']

function sameOriginOf (left, right) {
  try {
    return new URL(left).origin === new URL(right).origin
  } catch {
    return false
  }
}

function mergeRows (current, defaults, max) {
  const rows = Array.isArray(current) ? current.slice(0, max) : []
  const seen = new Set(rows.map((row) => (row && typeof row.label === 'string' ? row.label : '')))
  for (const row of defaults) {
    if (rows.length >= max) break
    if (!row || typeof row.label !== 'string' || seen.has(row.label)) continue
    rows.push({ ...row })
    seen.add(row.label)
  }
  return rows
}

// 已发布配置里写死的字段修正（与 enriched 无关，迁移过也要修）。
// - Claude 用量报告的输入 token 字段是 uncached_input_tokens，不是 input_tokens；
// - Claude 缓存写要把 5 分钟和 1 小时两个缓存档都算上；
// - OpenRouter 的 limit_reset 是 daily/weekly/monthly 周期枚举，不是日期。
function migratePresetRows (provider) {
  let next = provider
  if (next.preset === 'anthropic-cost' && Array.isArray(next.extraFields)) {
    const extraFields = next.extraFields.map((row) => {
      if (!row || typeof row !== 'object') return row
      if (row.path === 'data[].results[].input_tokens') {
        return { ...row, path: 'data[].results[].uncached_input_tokens' }
      }
      if (row.path === 'data[].results[].cache_creation.ephemeral_5m_input_tokens') {
        return {
          ...row,
          path: 'data[].results[].cache_creation.ephemeral_5m_input_tokens + data[].results[].cache_creation.ephemeral_1h_input_tokens',
        }
      }
      return row
    })
    if (extraFields.some((row, index) => row !== next.extraFields[index])) {
      next = { ...next, extraFields }
    }
  }
  // 2026-11-28（审查 P2-3）：重置时间曾经只按日期显示，预设是 kind='date'。
  // 现在预设改成 datetime，已落盘的老配置按路径补一次，否则升级后还是看不到时分。
  const DATETIME_DETAIL_PATHS = new Set([
    'rate_limit.primary_window.reset_at',
    'rate_limit.secondary_window.reset_at',
    'usage.rolling.resetsAt',
    'usage.weekly.resetsAt',
    'usage.monthly.resetsAt',
    'credits.windowLimits.fiveHour.resetAt',
    'credits.windowLimits.weekly.resetAt',
    'data.subscriptions[0].subscription.end_time',
  ])
  if (Array.isArray(next.detailPaths) && next.detailPaths.some((row) =>
    row && row.kind === 'date' && DATETIME_DETAIL_PATHS.has(row.path))) {
    next = {
      ...next,
      detailPaths: next.detailPaths.map((row) =>
        (row && row.kind === 'date' && DATETIME_DETAIL_PATHS.has(row.path) ? { ...row, kind: 'datetime' } : row)),
    }
  }
  // 2026-11-28（审查 P2-1）：保存校验曾丢掉 zeroIsUnlimited，升级后老配置会退回减法
  // （无限套餐显示负额度）。只补「订阅剩余 = amount_total - amount_used」这一条已知表达式。
  if (Array.isArray(next.extraFields)) {
    let touched = false
    const extraFields = next.extraFields.map((row) => {
      if (!row || row.zeroIsUnlimited === true) return row
      if (row.label !== '订阅剩余') return row
      if (typeof row.path !== 'string' || !row.path.includes('amount_total') || !row.path.includes('amount_used')) return row
      touched = true
      return { ...row, zeroIsUnlimited: true }
    })
    if (touched) next = { ...next, extraFields }
  }
  // 2026-11-28（审查 P2-2）：Ace Data 的积分精度和调用次数类型曾被保存校验丢掉，
  // 已保存的配置按路径补回（只补缺 kind 的行，用户自定义的字段不动）。
  if (next.preset === 'acedata' && Array.isArray(next.usageFields)) {
    let touched = false
    const usageFields = next.usageFields.map((row) => {
      if (!row || typeof row.path !== 'string' || row.kind !== undefined) return row
      if (row.path === 'total') { touched = true; return { ...row, kind: 'amount', decimals: 2 } }
      if (row.path === 'requests') { touched = true; return { ...row, kind: 'count' } }
      return row
    })
    if (touched) next = { ...next, usageFields }
  }
  if (next.preset === 'openrouter' && Array.isArray(next.detailPaths)) {
    const detailPaths = next.detailPaths.map((row) => {
      if (!row || typeof row !== 'object' || row.path !== 'data.limit_reset') return row
      return { ...row, label: row.label === '限额重置' ? '限额重置周期' : row.label, kind: 'text' }
    })
    if (detailPaths.some((row, index) => row !== next.detailPaths[index])) {
      next = { ...next, detailPaths }
    }
  }
  return next
}

async function upgradeProvider (provider) {
  if (!provider || typeof provider !== 'object') return provider
  provider = migratePresetRows(provider)

  // One-time migration for the exact AIHubMix Manage-Key configuration created
  // before a dedicated endpoint existed. Never carry the old gateway header
  // into plugin config or the App form: only the account Manage Key remains.
  if (provider.preset === 'custom' &&
      provider.url === 'https://miao233.top/aihubmix/api/user/self' &&
      typeof provider.secret === 'string' && provider.secret !== '') {
    const oldHeaders = (() => {
      try { return JSON.parse(provider.headersText || '{}') } catch { return {} }
    })()
    if (oldHeaders && typeof oldHeaders === 'object' && !Array.isArray(oldHeaders) &&
        Object.keys(oldHeaders).some((name) => name.toLowerCase() === 'x-miao-gw')) {
      const seed = presetDraft('aihubmix')
      const headers = Object.fromEntries(Object.entries(oldHeaders)
        .filter(([name]) => name.toLowerCase() !== 'x-miao-gw'))
      provider = {
        ...provider,
        ...seed,
        id: provider.id,
        name: provider.name || seed.name,
        secret: provider.secret,
        enabled: provider.enabled !== false,
        headersText: Object.keys(headers).length ? JSON.stringify(headers) : '',
        enriched: false,
      }
      // ensureReady 会把整份迁移后的配置一次写回；不要在这里逐项读改写，
      // 多个旧服务同时迁移时后写会覆盖先写，让旧网关凭证继续留在磁盘。
    }
  }

  if (provider.enriched === true) return provider
  let next = provider
  if (next.preset === 'newapi') {
    const hasExtra = typeof next.extraUrl === 'string' && next.extraUrl.trim() !== ''
    const url = typeof next.url === 'string' ? next.url.trim() : ''
    if (!hasExtra && /\/api\/user\/self\/?$/.test(url)) {
      const base = normalizeSiteBase(url.replace(/\/api\/user\/self\/?$/, ''))
      const seed = newapiSubscriptionFields(base)
      next = {
        ...next,
        extraUrl: seed.extraUrl,
        // 保留用户自定义的附加字段，只补缺的订阅项。
        extraFields: mergeRows(next.extraFields, seed.extraFields, MAX_EXTRA_FIELDS),
      }
    }
  }
  if (ENRICH_DETAIL_PRESETS.includes(next.preset)) {
    const seed = presetDraft(next.preset)
    next = { ...next, detailPaths: mergeRows(next.detailPaths, seed.detailPaths, MAX_DETAILS) }
  }
  if (next.preset === 'aihubmix') {
    const seed = presetDraft('aihubmix')
    next = {
      ...next,
      detailPaths: mergeRows(next.detailPaths, seed.detailPaths, MAX_DETAILS),
      usageFields: mergeRows(next.usageFields, seed.usageFields, 4),
    }
  }
  // 订阅四项按「剩余、到期、总量、已用」排序，卡片的 2 条附加信息才会显示到期时间。
  if (Array.isArray(next.extraFields) && next.extraFields.length > 0 &&
      next.extraFields.every((row) => row && typeof row.label === 'string' && SUBSCRIPTION_ORDER.includes(row.label))) {
    next = {
      ...next,
      extraFields: SUBSCRIPTION_ORDER
        .map((label) => next.extraFields.find((row) => row.label === label))
        .filter(Boolean),
    }
  }
  if ((next.preset === 'openai-cost' || next.preset === 'anthropic-cost')) {
    const hasExtra = typeof next.extraUrl === 'string' && next.extraUrl.trim() !== ''
    const hasExtraFields = Array.isArray(next.extraFields) && next.extraFields.length > 0
    if (!hasExtra && !hasExtraFields) {
      const seed = presetDraft(next.preset)
      // 只给“当前余额地址就是该厂商”的 provider 补硬编码的用量地址，
      // 防止 preset 与 url 不一致（手工/旧配置）时把中转站密钥发给 OpenAI/Anthropic。
      if (sameOriginOf(next.url, seed.extraUrl)) {
        next = { ...next, extraUrl: seed.extraUrl, extraFields: seed.extraFields }
      }
    }
  }
  return { ...next, enriched: true }
}

/**
 * 建立插件状态与注册逻辑。apply() 用它把两侧接起来；单测也可以直接用它。
 * options: { home, fetchImpl, now } 透传（测试用）。
 */
/**
 * @param {{
 *   home?: string,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   lock?: { waitMs?: number, staleMs?: number },
 *   writeResults?: (payload: any, file: string) => Promise<void>,
 *   resolveCodexCredential?: (provider: any) => Promise<any>,
 *   runner?: { queryAll: (providers: any[], options?: any) => Promise<any[]>, clearTokenCache: () => void },
 * }} [options]
 */
export function createStore (options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const clock = nowOf(opts)
  const home = typeof opts.home === 'string' && opts.home !== '' ? opts.home : undefined
  // 锁的等待/陈旧阈值只给测试调短用（生产走 config.js 的默认值）。
  const lockOptions = opts.lock && typeof opts.lock === 'object' ? opts.lock : {}
  // 2026-11-28 第三轮复审 R3-3：只有在内存里本来就没有任何服务时，才允许把
  // 「配置文件不存在」当成首次创建。内存里有服务说明文件曾经存在——运行期被同步工具/
  // 清理脚本删掉时必须 fail closed，绝不能用空基线把其余服务冲掉。
  // 2026-12-12 审计 P1-3：启动时读坏了配置（JSON 坏 / 版本不符 / 文件在读不到之间）
  // 不能在内存里当成「首次安装」——坏文件刚被备份成 .bad-*，随后空配置补位就把
  // 「一家服务都没了」写到了盘上。这个标记一旦置位，本次进程内一律不许自动创建配置。
  let configDamaged = false
  const allowCreateConfig = () => {
    if (configDamaged) return false
    return (Array.isArray(state.config && state.config.providers) ? state.config.providers.length : 0) === 0
  }
  const configFile = home === undefined ? configPath() : configPath(home)
  const resultsFile = home === undefined ? resultsPath() : resultsPath(home)
  const runner = opts.runner && typeof opts.runner.queryAll === 'function' && typeof opts.runner.clearTokenCache === 'function'
    ? opts.runner
    : createRunner({ fetchImpl: opts.fetchImpl, now: clock, resolveCodexCredential: opts.resolveCodexCredential })
  const state = createState({ now: () => clock() })
  const panelFeeds = new Set()
  // DSH Go 2.3.0 按 bind 保留未提交的本地输入。重开表单时换短路径，避免旧密钥草稿
  // 复用到别的服务；同一表单 onChange 重绘时沿用原路径。路径只标识表单，不是凭据。
  const scopedDrafts = new WeakSet()
  const formKeys = new WeakMap()
  const lastPatchKeys = new WeakMap()
  let formSequence = Number.parseInt(randomUUID().slice(-6), 16)
  let dshGo = null
  let ready = null
  let refreshInFlight = null
  let refreshAgain = false
  /** 在途那一轮对应的配置版本（用来判断并发请求要不要补跑）。 */
  let refreshRevision = -1
  let configRevision = 0
  let backgroundController = null
  // 手动刷新在途的控制器：保存/删除配置时要立刻中止，别再用旧密钥请求旧服务。
  const manualControllers = new Set()
  // 每家独立比较序号。B 单独刷新较晚，不能阻止此前整批请求里 A 的结果入账。
  let refreshSeq = 0
  const appliedSeq = new Map()
  const confirmedInFlight = new Set()
  const shutdownController = new AbortController()
  let disposed = false

  function currentLocale (event) {
    if (event && typeof event.locale === 'string' && event.locale !== '') return event.locale
    return state.locale || 'zh-CN'
  }

  function localeWords (event) {
    return words(currentLocale(event))
  }

  // 手动请求的 signal 与插件销毁联动：dispose 时也中止仍在跑的请求。
  function withShutdownSignal (signal) {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    shutdownController.signal.addEventListener('abort', onAbort, { once: true })
    if (signal && signal.aborted) controller.abort()
    if (shutdownController.signal.aborted) controller.abort()
    return {
      signal: controller.signal,
      controller,
      cleanup () {
        if (signal) signal.removeEventListener('abort', onAbort)
        shutdownController.signal.removeEventListener('abort', onAbort)
      },
    }
  }

  // 配置变了：中止所有用旧配置发起的刷新；结果本来就会被 revision 丢弃，这里只是尽快收口。
  // 返回是否真的中止了请求（删除服务时据此决定要不要给剩余服务补一轮）。
  function abortInflightRefreshes () {
    let aborted = false
    if (backgroundController) {
      backgroundController.abort()
      aborted = true
    }
    for (const controller of manualControllers) {
      controller.abort()
      aborted = true
    }
    return aborted
  }

  function updateView () {
    if (disposed) return
    // 先提交各语言订阅自己的完整数据，避免刷新视图时仍读取上一页的内容。
    broadcastPanels()
    if (dshGo && typeof dshGo.refresh === 'function') {
      try {
        dshGo.refresh(PANEL_ID)
      } catch {
        // 视图刷新失败不影响数据
      }
    }
  }

  function formKey (session) {
    if (!scopedDrafts.has(session) || (!session.formOpen && !session.quickStart)) return 'form'
    if (!formKeys.has(session.form)) {
      formKeys.set(session.form, 'f' + (++formSequence).toString(36).padStart(5, '0'))
    }
    return formKeys.get(session.form)
  }

  function replaceDraft (session, draft) {
    const key = formKeys.get(session.form)
    if (key) formKeys.set(draft, key)
    session.form = draft
  }

  function nativeView (session, view) {
    const key = formKey(session)
    if (key === 'form') return view
    const visit = (node) => {
      if (!node || typeof node !== 'object') return
      if (typeof node.bind === 'string' && node.bind.startsWith('data.form.')) {
        node.bind = 'data.' + key + '.' + node.bind.slice('data.form.'.length)
      }
      for (const list of [node.children, node.items]) if (Array.isArray(list)) list.forEach(visit)
    }
    visit(view)
    return view
  }

  // submit 的 values 以绑定路径为键，onChange 则带 bind。只接受当前表单的一组路径。
  // 未报告 app 版本的旧端仍使用 data.form；也不能把过期的新端事件当作旧端提交。
  function acceptsFormEvent (session, event, change = false) {
    const key = formKey(session)
    const args = event?.value
    const paths = Object.keys(args?.values || {})
    if (change && typeof args?.bind === 'string') paths.push(args.bind)
    if (key === 'form') {
      return !scopedDrafts.has(session) && !paths.some((path) => /^data\.f[a-z0-9]{5,}\./.test(path))
    }
    if (change && typeof args?.bind !== 'string') return false
    const prefix = 'data.' + key + '.'
    return paths.length > 0 && paths.every((path) => path.startsWith(prefix) && FORM_FIELDS.has(path.slice(prefix.length)))
  }

  // 宿主按 scope 和 locale 复用数据流，同一条流上可能既有 v1 又有 v2。
  // data caps 没有组件清单，所以每个完整快照都带 v1 的行摘要。
  function emitPanel (feed) {
    const data = panelData(state, feed.caps, { rows: true, scope: feed.scope })
    const key = formKey(sessionOf(state, feed.scope))
    if (key !== 'form') {
      data[key] = data.form
      delete data.form
    }
    feed.emit(data)
  }

  function broadcastPanels () {
    if (disposed) return
    for (const feed of [...panelFeeds]) {
      try {
        // scope 必须带上：表单草稿只回给产生它的那个面板会话（审查 P1-2）。
        emitPanel(feed)
      } catch {
        // 单个订阅者出错不打断别人
      }
    }
  }

  function ensureReady () {
    if (ready !== null) return ready
    ready = (async () => {
      try {
        const [report, results] = await Promise.all([loadConfigReport(configFile), loadResults(resultsFile)])
        if (disposed) return
        const config = report.config
        configDamaged = report.damaged === true
        state.configDamaged = configDamaged
        let providers = await Promise.all(config.providers.map((item) => upgradeProvider(item)))
        // 迁移同样走跨实例锁：基于刚读的旧快照整份覆盖，会把另一个实例此刻新增的服务删掉
        // （审查 P1-3）。锁内重读再迁移，写回的是最新配置。
        try {
          const migrated = await updateConfig(async (current) => {
            const next = await Promise.all(current.providers.map((item) => upgradeProvider(item)))
            return {
              write: JSON.stringify(next) !== JSON.stringify(current.providers),
              config: { ...current, providers: next },
            }
          }, configFile, { ...lockOptions, allowCreate: allowCreateConfig() })
          providers = migrated.config.providers
          state.config = migrated.config
        } catch {
          // 锁等待超时等：先用内存里的迁移结果，下次打开还会重试
          state.config = { ...config, providers }
        }
        const cached = results && results.results && typeof results.results === 'object'
          ? results.results
          : {}
        const kept = {}
        for (const [id, result] of Object.entries(cached)) {
          const provider = providers.find((item) => item && item.id === id)
          if (!provider) continue
          // 配置里有 generation 才校验；老数据没有 generation，先按原样保留（下一次保存就会补上）。
          if (stringValue(provider.generation) !== '' &&
              stringValue(result && result.generation) !== stringValue(provider.generation)) continue
          kept[id] = result
        }
        state.results = kept
      } catch {
        // 读失败就用默认值，不打扰 UI
      }
      if (disposed) return
      if (state.viewServed === true) updateView()
    })()
    return ready
  }

  function staleProviders () {
    const at = clock()
    return enabledProviders(state).filter((provider) => {
      const result = state.results[provider.id]
      if (!result || !Number.isFinite(result.fetchedAt) || result.fetchedAt <= 0) return true
      if (!currentPeriod(provider, result, at)) return true
      // 失败时 fetchedAt 仍是上次成功时间。切换面板不应立刻再次请求失败的站点。
      const latest = Number.isFinite(result.lastErrorAt) ? Math.max(result.fetchedAt, result.lastErrorAt) : result.fetchedAt
      // 远在未来的缓存可能来自系统时间回拨，也需要重新获取。
      return Math.abs(at - latest) > STALE_MS
    })
  }

  function applyResults (results, providers, seq) {
    const requested = new Set(providers.map((provider) => provider.id))
    const accepted = []
    for (const result of Array.isArray(results) ? results : []) {
      if (!result || typeof result !== 'object' || typeof result.id !== 'string' || result.id === '') continue
      if (!requested.has(result.id) || seq <= (appliedSeq.get(result.id) || 0)) continue
      const provider = findProvider(state, result.id)
      if (!provider || provider.enabled === false) continue
      appliedSeq.set(result.id, seq)
      accepted.push(result)
      // 结果跟着所属配置的 generation 走，加载时才能判定它是不是上一版配置的残留。
      const next = { ...result, generation: stringValue(provider.generation) }
      // 2026-12-05 审计 P1-5：失败刷新得到的空结果（balance=null）原来直接覆盖上一次成功值
      // 并落盘，之后重启仍显示「—」。失败只更新 lastError/error，余额与明细沿用旧缓存
      // （与 index.js:537 注释「失败保持旧缓存」的口径一致，那条注释原来只覆盖抛出路径）。
      const prev = state.results[result.id]
      const failed = next.error != null && next.error !== ''
      // 只用量/订阅服务的成功结果也可能没有 balance；失败时同样保留其上次成功明细。
      if (failed && next.balance == null && prev && prev.ok === true && currentPeriod(provider, prev, clock())) {
        state.results[result.id] = {
          ...prev,
          error: next.error,
          lastError: next.error,
          lastErrorAt: next.fetchedAt || clock(),
          generation: next.generation
        }
        continue
      }
      state.results[result.id] = next
    }
    return accepted
  }

  // A runner-level exception has no per-provider result. Record a generic
  // failure for each provider without exposing exception text or discarding
  // the last successful balance and details.
  function applyBatchFailure (providers, seq) {
    let fetchedAt
    try { fetchedAt = clock() } catch { fetchedAt = Date.now() }
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) fetchedAt = Date.now()
    return applyResults(providers.map((provider) => ({
      id: provider.id, ok: false, balance: null, error: '刷新请求失败', fetchedAt,
    })), providers, seq)
  }

  // 结果缓存必须跟配置的 generation 对齐（复审 ab-test P1-2）：合并了别的实例写的新配置后，
  // 内存里属于旧 generation 的结果要立刻丢掉，否则卡片会显示旧站余额。
  function pruneStaleResults () {
    let changed = false
    for (const [id, result] of Object.entries(state.results)) {
      const provider = findProvider(state, id)
      const generation = provider ? stringValue(provider.generation) : ''
      const resultGeneration = stringValue(result && result.generation)
      if (!provider || (generation !== '' && resultGeneration !== generation)) {
        delete state.results[id]
        appliedSeq.delete(id)
        changed = true
      }
    }
    return changed
  }

  // 另一实例的保存/删除已经落盘。同步内存后，再打开编辑页会拿到真实的新版本。
  function adoptExternalConfig (config) {
    const changed = new Set(state.config.providers.filter((previous) =>
      !isDeepStrictEqual(previous, config.providers.find((item) => item.id === previous.id))
    ).map((provider) => provider.id))
    state.config = config
    configRevision += 1
    abortInflightRefreshes()
    runner.clearTokenCache()
    // 手工修改配置可能不更新 generation，也不能继续展示旧站的余额。
    for (const id of changed) {
      delete state.results[id]
      appliedSeq.delete(id)
    }
    for (const session of sessionsAll()) {
      if (changed.has(session.confirmRefreshId) || changed.has(session.confirmDelete?.id)) clearCardState(session)
    }
    updateView()
  }

  // force 只给保存/删除用：即使插件恰好在这时被销毁，也要把「旧结果已失效」写盘，
  // 否则重启后刷新失败时卡片会复活旧站余额（后台刷新仍遵守 dispose 后不写）。
  let resultsWriteQueue = Promise.resolve()
  const writeResults = typeof opts.writeResults === 'function' ? opts.writeResults : saveResults
  async function persistResults ({ force = false } = {}) {
    if (disposed && force !== true) return
    // Capture each state at enqueue time and write in order: an older refresh
    // must not finish after a save/delete invalidated its result.
    const snapshot = structuredClone(state.results)
    const write = resultsWriteQueue.then(async () => {
      if (disposed && force !== true) return
      try {
        await writeResults({ v: RESULTS_VERSION, results: snapshot }, resultsFile)
      } catch {
        // 缓存只是加速，写失败不打扰 UI
      }
    })
    resultsWriteQueue = write
    await write
  }

  // 后台刷新：同一时间只跑一轮；配置在途中变了（保存/删除）就丢弃旧结果，收尾后再补一轮。
  function startBackgroundRefresh () {
    if (disposed) return null
    if (refreshInFlight !== null) {
      // 2026-12-01 复审 P2：以前任何并发调用都置 refreshAgain，首轮结束后必然再整轮重跑
      // —— 两个面板同时订阅、或订阅 + 点刷新就是两倍请求。只有配置在途中变了才需要补一轮。
      if (refreshRevision !== configRevision) refreshAgain = true
      return refreshInFlight
    }
    const providers = staleProviders()
    if (providers.length === 0) return null
    refreshInFlight = (async () => {
      const revision = configRevision
      const seq = ++refreshSeq
      refreshRevision = revision
      const controller = new AbortController()
      backgroundController = controller
      broadcastPanels()
      let pushed = false
      try {
        const timeoutMs = timeoutOf(state.config.settings)
        const results = await runner.queryAll(providers, {
          signal: controller.signal,
          timeoutMs,
          totalTimeoutMs: BACKGROUND_TOTAL_TIMEOUT_MS,
        })
        if (!disposed && !controller.signal.aborted && revision === configRevision &&
            applyResults(results, providers, seq).length > 0) {
          await persistResults()
          // 卡片上的订阅行等是视图静态内容，结果回来后要重建一次视图。
          // updateView 内部已经推过一份 panelData，finally 不必再补（否则每次刷新两帧）。
          updateView()
          pushed = true
        }
      } catch {
        // Ignore cancelled, superseded or old-config work; an actual current
        // runner failure must not leave the old success looking fresh.
        if (!disposed && !controller.signal.aborted && revision === configRevision &&
            applyBatchFailure(providers, seq).length > 0) {
          await persistResults()
          updateView()
          pushed = true
        }
      } finally {
        if (backgroundController === controller) backgroundController = null
        if (!pushed) broadcastPanels()
        refreshInFlight = null
        if (refreshAgain || revision !== configRevision) {
          refreshAgain = false
          startBackgroundRefresh()
        }
      }
    })()
    return refreshInFlight
  }

  function providerFromEvent (event) {
    const value = event && event.value && typeof event.value === 'object' ? event.value : {}
    const id = stringValue(value.id)
    return id === '' ? null : findProvider(state, id)
  }

  function openEditForm (scope, provider, event) {
    // 编辑态按面板会话隔离：A 面板打开服务 A 的表单，不会顶掉 B 面板正在填的表单
    // （审查 P1-1：原来所有面板共用一份 state.form / editingId）。
    const session = sessionOf(state, scope)
    session.pickTemplate = false
    session.quickStart = false
    session.formOpen = true
    session.editingId = provider.id
    session.presetOrigin = typeof provider.preset === 'string' ? provider.preset : 'custom'
    // 记下「打开表单时」的版本：保存时用它和磁盘比，而不是用提交时的 state.config
    // （那可能已被别的保存刷新过，导致旧表单「版本一致」地覆盖新数据，复审 N5）。
    session.editGeneration = stringValue(provider.generation)
    session.form = providerForm(provider)
    session.editClipped = session.form.clippedOriginals || {}
    clearTransient(scope)
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  function clearCardState (session) {
    session.menuId = ''
    session.confirmDelete = null
    session.confirmRefreshId = ''
    session.confirmRefreshGeneration = ''
  }

  function clearTransient (scope) {
    clearCardState(sessionOf(state, scope))
  }

  // 每个面板会话一份状态（含无 sessionId 时的 state 本身）。
  function sessionsAll () {
    const list = [state]
    if (state.sessions instanceof Map) {
      for (const session of state.sessions.values()) if (session && session !== state) list.push(session)
    }
    return list
  }

  // 全局变更（删服务/全部面板关闭）要把**所有**会话的临时 UI 一起收掉：
  // 只清当前 scope 会留下别的面板还挂着已删服务的确认菜单。
  function clearTransientAll () {
    for (const session of sessionsAll()) clearCardState(session)
  }

  function truthy (value) {
    return value === true || value === 1 || value === 'true' || value === '1' || value === 'on'
  }

  // 把 App 提交的 data.form.* 值合并进表单快照；onSave / onChange 共用。
  function mergeFormValues (base, values, { includeSecret = false, masks = null, unresolved = null, formRoot = 'form' } = {}) {
    const maskTable = masks instanceof Map ? masks : null
    const prefix = 'data.' + formRoot + '.'
    for (const [key, value] of Object.entries(values && typeof values === 'object' ? values : {})) {
      if (!key.startsWith(prefix)) continue
      const field = key.slice(prefix.length)
      // id、generation、原始未打码字段等内部属性不接受来自客户端的覆盖。
      if (!FORM_FIELDS.has(field) || field === 'secretSet' || field === 'clipped') continue
      // onChange 的未提交值只用于保持界面草稿，不能把明文密钥写进共享 state.form。
      if (field === 'secret' && includeSecret !== true) continue
      if (field === 'detailText') {
        base.detailText = typeof value === 'string' ? value : ''
        continue
      }
      if (field === 'usageFieldsText') {
        base.usageFieldsText = typeof value === 'string' ? value : ''
        continue
      }
      if (field === 'enabled' || field === 'usageScale' || field === 'autoUnit' || field === 'clearExtra') {
        base[field] = truthy(value)
        continue
      }
      if (field === 'divisor' || field === 'multiplier' || field === 'decimals') {
        base[field] = value
        continue
      }
      if (typeof value === 'string' || typeof value === 'number') {
        // 面板里下发的 URL 可能把查询凭据打了码（token=***）。还原要**按参数**做：
        // 用户改了路径/别的参数后整串就对不上，`***` 会被当值写盘（复审 R3-2）。
        const mask = maskTable ? maskTable.get(field) : undefined
        if (mask && typeof value === 'string') {
          const resolved = resolveMaskedUrl(value, mask.original)
          if (resolved.unresolved && Array.isArray(unresolved)) unresolved.push(field)
          base[field] = resolved.value
        } else {
          base[field] = value
        }
      }
    }
    return base
  }

  // 收起「添加服务」流程（类型列表 / 表单 / 编辑态一起清掉）。
  function resetDraft (session) {
    session.pickTemplate = false
    session.quickStart = false
    session.formOpen = false
    session.editingId = ''
    session.presetOrigin = ''
    session.editGeneration = ''
    session.editClipped = {}
    session.form = emptyForm()
    if (session.masks instanceof Map) session.masks.clear()
    clearCardState(session)
  }

  function closeAddFlow (scope) {
    resetDraft(sessionOf(state, scope))
  }

  function panelFeed (scope, emit, caps) {
    const feed = { emit, scope, caps: caps && typeof caps === 'object' ? caps : {} }
    panelFeeds.add(feed)
    state.viewServed = true
    if (feed.caps.locale) state.locale = feed.caps.locale
    // 与 panelView 同一个口径：只报 form 而缺 textField/tabs 的宿主会渲染 V1（要用 rows），
    // 这里若只看 form 就会判成 v2 → data 不生成 rows → 面板列表空白。
    if (Array.isArray(feed.caps.components)) state.v2 = isEditableCaps(feed.caps)
    let stopped = false
    const cancel = () => {
      if (stopped) return
      stopped = true
      panelFeeds.delete(feed)
      // 面板关掉后收起临时 UI（类型列表/菜单/删除确认），重新打开直接看卡片。
      // 这个 sessionId 的最后一个面板关掉后，把它的会话（含表单草稿）删掉：
      // 会话表不能只增不减（复审 P3-4）。
      const key = sessionKeyOf(feed.scope)
      if (![...panelFeeds].some((item) => sessionKeyOf(item.scope) === key)) {
        if (key === '') {
          // features 无 sessionId。即使别的会话仍打开，也不能让下次打开捡到这份草稿。
          resetDraft(state)
          scopedDrafts.delete(state)
          lastPatchKeys.delete(state)
        } else if (state.sessions instanceof Map) {
          state.sessions.delete(key)
        }
      }
      if (panelFeeds.size === 0) {
        for (const session of sessionsAll()) resetDraft(session)
      }
    }
    emitPanel(feed)
    ensureReady().then(() => {
      if (disposed || stopped) return
      emitPanel(feed)
      if (state.config.settings?.refreshOnOpen !== false) startBackgroundRefresh()
    })
    return cancel
  }

  function patchEffect (scope, event) {
    // 宿主把 patch 合并到同 scope 的所有语言。卡片与 rows 只由各自的完整数据流更新。
    const { formOpen, form } = panelData(state, { locale: currentLocale(event) }, { scope, rows: false })
    const session = sessionOf(state, scope)
    const current = formKey(session)
    const previous = lastPatchKeys.get(session) || 'form'
    const data = { formOpen, [current]: form }
    // JSON Merge Patch 用 null 删除上次根键。完整数据流本身也只保留当前一份草稿。
    if (previous !== current) data[previous] = null
    lastPatchKeys.set(session, current)
    // 旧版配置的超长多字节字段可能放不进 patch，由完整数据流提供。
    return { type: 'patch', data: Buffer.byteLength(JSON.stringify(data)) <= 16384 ? data : { formOpen } }
  }

  function refreshEffect () {
    return { type: 'refresh', id: PANEL_ID }
  }

  function toastEffect (value) {
    const text = clipToast(value)
    return { type: 'toast', text: text === '' ? clipToast('…') : text }
  }

  function failToast (event, message) {
    return toastEffect(message || localeWords(event).saveFailed)
  }

  // 2026-12-01 复审 P3：锁被占（另一个实例正在写）、配置运行期消失、磁盘满
  // 处理方式完全不同，以前统一报「保存失败，检查主机存储」，把人往错的方向引。
  // 这些 message 都是自写文案、不含密钥；clipToast 会按 40 字上限裁剪。
  function lockFailureToast (error, w) {
    const detail = typeof error?.message === 'string' ? error.message.trim() : ''
    return toastEffect(detail === '' ? w.saveFailed : detail)
  }

  async function onAdd (scope, event) {
    await ensureReady()
    const session = sessionOf(state, scope)
    // 类型列表已展开时，再点一次「添加服务」就是收起，别让列表只能选不能退。
    if (session.pickTemplate === true) {
      closeAddFlow(scope)
      updateView()
      return [patchEffect(scope, event), refreshEffect()]
    }
    resetDraft(session)
    session.pickTemplate = true
    session.quickStart = true
    session.presetOrigin = 'auto'
    session.form = draftForm(presetDraft('auto'))
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  // 选完服务类型才出对应表单。
  async function onChooseTemplate (scope, event) {
    await ensureReady()
    const value = event && event.value && typeof event.value === 'object'
      ? (event.value.preset !== undefined ? event.value.preset : event.value.value)
      : undefined
    const preset = PRESET_IDS.includes(value) ? value : 'custom'
    const session = sessionOf(state, scope)
    resetDraft(session)
    session.formOpen = true
    session.presetOrigin = preset
    session.form = draftForm(presetDraft(preset))
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  // 「自动识别站点货币」toggle：只翻状态并重建表单（onChange 只允许 patch/refresh）。
  async function onAutoUnit (scope, event) {
    const session = sessionOf(state, scope)
    if (!acceptsFormEvent(session, event, true)) return [refreshEffect()]
    if (session.quickStart || session.presetOrigin === 'auto') return []
    const form = mergeFormValues(
      { ...(session.form && typeof session.form === 'object' ? session.form : emptyForm()) },
      event && event.value && typeof event.value === 'object' ? event.value.values : null,
      { masks: session.masks, formRoot: formKey(session) },
    )
    form.autoUnit = typeof event?.value?.value === 'boolean' ? event.value.value : !(form.autoUnit === true)
    replaceDraft(session, form)
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  // 合并模板里的平台下拉：onChange 时把选中值同步进表单状态，避免中间 patch 把 select 回跳。
  async function onPresetChange (scope, event) {
    const raw = event && event.value
    const value = typeof raw === 'string'
      ? raw
      : (raw && typeof raw === 'object'
          ? (typeof raw.value === 'string' ? raw.value : raw.preset)
          : undefined)
    // onChange 可能带回 App 里还没提交的表单值，先合并进来，避免刷新后输入被清掉。
    const session = sessionOf(state, scope)
    if (!acceptsFormEvent(session, event, true)) return [refreshEffect()]
    if (session.quickStart || session.presetOrigin === 'auto') return []
    const form = mergeFormValues(
      { ...(session.form && typeof session.form === 'object' ? session.form : emptyForm()) },
      raw && typeof raw === 'object' ? raw.values : null,
      { masks: session.masks, formRoot: formKey(session) },
    )
    const allowed = ['acedata', 'newapi', 'oneapi', 'aihubmix', 'openai-cost', 'anthropic-cost', 'opencode-go', 'commandcode']
    if (typeof value === 'string' && allowed.includes(value)) form.preset = value
    replaceDraft(session, form)
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  // 卡片翻页：只改页码，不动配置。
  function onPage (delta) {
    return async (scope, event) => {
      await ensureReady()
      const total = servicePages(stateForSession(state, scope), currentLocale(event)).length
      // 先把当前页夹进有效范围再加减：views 里的页码是夹过的，状态里可能存着越界值，
      // 直接用 it + delta 会让「上一页」在第一下没反应。
      const session = sessionOf(state, scope)
      const current = Math.min(Math.max(0, Number.isInteger(session.page) ? session.page : 0), total - 1)
      const next = Math.min(Math.max(0, current + delta), total - 1)
      if (next === session.page) return [patchEffect(scope, event), refreshEffect()]
      session.page = next
      clearCardState(session)
      updateView()
      return [patchEffect(scope, event), refreshEffect()]
    }
  }

  async function onCardMenu (scope, event) {
    await ensureReady()
    const provider = providerFromEvent(event)
    if (!provider) return failToast(event, localeWords(event).noSelection)
    const session = sessionOf(state, scope)
    const close = session.menuId === provider.id
    clearCardState(session)
    if (!close) session.menuId = provider.id
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  async function onCardEdit (scope, event) {
    await ensureReady()
    const provider = providerFromEvent(event)
    if (!provider) return failToast(event, localeWords(event).noSelection)
    sessionOf(state, scope).menuId = ''
    return openEditForm(scope, provider, event)
  }

  async function onCardDelete (scope, event) {
    await ensureReady()
    const provider = providerFromEvent(event)
    if (!provider) return failToast(event, localeWords(event).noSelection)
    const session = sessionOf(state, scope)
    clearCardState(session)
    session.confirmDelete = { id: provider.id, generation: stringValue(provider.generation) }
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  async function onCardDeleteConfirm (scope, event) {
    await ensureReady()
    // 只认当前确认态，而且确认必须来自同一条服务的视图：
    // 旧视图/多面板里可能还挂着别家的「确认删除」，不能凭全局状态删错。
    const value = event && event.value && typeof event.value === 'object' ? event.value : {}
    const eventId = stringValue(value.id)
    // 确认态按会话取：B 面板点「删除」不能替 A 面板确认删除，反之亦然。
    const session = sessionOf(state, scope)
    const confirm = session.confirmDelete && typeof session.confirmDelete === 'object'
      ? session.confirmDelete
      : {}
    const confirmId = stringValue(confirm.id)
    const confirmGeneration = stringValue(confirm.generation)
    session.menuId = ''
    if (eventId === '' || confirmId === '' || eventId !== confirmId) {
      session.confirmDelete = null
      updateView()
      return [patchEffect(scope, event), refreshEffect()]
    }
    const provider = findProvider(state, confirmId)
    if (!provider) {
      session.confirmDelete = null
      updateView()
      return [patchEffect(scope, event), refreshEffect()]
    }
    // 删除和保存必须共用队列；否则两边都可能基于同一旧快照写盘，删除会被保存覆盖。
    return serializeSave(() => deleteProvider(provider, event, scope, confirmGeneration))
  }

  async function onCardDeleteCancel (scope, event) {
    const session = sessionOf(state, scope)
    session.menuId = ''
    session.confirmDelete = null
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  async function onFormCancel (scope, event) {
    closeAddFlow(scope)
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  // 登录地址接收原始密码，查询地址接收 token，两类来源不能相互授权。
  // 新增同源用量、附加信息仍可沿用已有查询凭据。
  function sameEndpointScope (existing, draft) {
    if (stringValue(existing.authType) !== stringValue(draft.authType)) return false
    if (existing.authType === 'login' && !sameOriginOf(existing.loginUrl, draft.loginUrl)) return false
    const known = new Set()
    const queryFields = ['url', 'usageUrl', 'extraUrl']
    for (const field of queryFields) {
      if (field === 'usageUrl' && !existing.usageFields?.length) continue
      if (field === 'extraUrl' && !existing.extraFields?.length) continue
      const value = stringValue(existing[field]).trim()
      if (value === '') continue
      try {
        known.add(new URL(value).origin)
      } catch {
        // 旧值本身解析不了：不给它额度，等于要求重填
      }
    }
    for (const field of queryFields) {
      const next = stringValue(draft[field]).trim()
      if (next === '') continue // 删掉一个端点不会暴露凭据
      let origin
      try {
        origin = new URL(next).origin
      } catch {
        return false
      }
      if (!known.has(origin)) return false
    }
    return true
  }

  // 保存串行化：两个面板同时保存时，后一次必须等前一次写完再读 state.config。
  // 否则两次都拿旧快照各自拼 providers，磁盘 last-write-wins，先保存的那家会凭空消失。
  let saveQueue = Promise.resolve()
  const pendingSaves = new WeakMap()
  function serializeSave (task) {
    const run = saveQueue.then(task, task)
    // 队列本身不能被单次失败卡死（task 内部会把错误转成 toast）。
    saveQueue = run.then(() => {}, () => {})
    return run
  }

  function onSave (scope, event) {
    // 2026-11-28（审查 P1-1）：提交这一刻就把「编辑目标 + 表单快照 + 原版本」钉死。
    // 旧实现在队列里现读 state.form / state.editingId，排队期间别的面板换了目标，
    // 这份表单就会写到另一家服务上，或者被当成新增。
    const session = sessionOf(state, scope)
    if (!acceptsFormEvent(session, event)) return [refreshEffect(), failToast(event, localeWords(event).formExpired)]
    const editingId = session.editingId === undefined || session.editingId === null ? '' : session.editingId
    const captured = {
      session,
      formRef: session.form,
      formRoot: formKey(session),
      quickStart: session.quickStart === true,
      editingId,
      editGeneration: stringValue(session.editGeneration),
      presetOrigin: session.presetOrigin,
      // 面板每次下发草稿都会更新该 Map。排队中切换到 B 不得用 B 的查询参数还原 A。
      masks: new Map(session.masks instanceof Map ? session.masks : []),
      values: { ...(event?.value?.values || {}) },
      form: { ...(session.form && typeof session.form === 'object' ? session.form : emptyForm()) },
      editClipped: { ...(session.editClipped && typeof session.editClipped === 'object' ? session.editClipped : {}) },
      existing: editingId === '' ? null : findProvider(state, editingId),
    }
    // 同一张表单在第一个保存完成前重复提交，只执行一次。不同内容仍按原顺序入队。
    const prior = pendingSaves.get(session)
    if (prior && prior.formRef === captured.formRef && prior.editingId === editingId &&
        isDeepStrictEqual(prior.values, captured.values)) return prior.task
    const task = serializeSave(() => saveProvider(scope, event, captured))
    const entry = { task, editingId, formRef: captured.formRef, values: captured.values }
    pendingSaves.set(session, entry)
    const release = () => { if (pendingSaves.get(session) === entry) pendingSaves.delete(session) }
    task.then(release, release)
    return task
  }

  async function saveProvider (scope, event, captured) {
    await ensureReady()
    const w = localeWords(event)
    const session = captured.session
    const key = sessionKeyOf(scope)
    // 即使重新打开的是同一家服务，旧的异步结果也不能收掉或覆盖新表单。
    const stillEditing = () => (key === '' || state.sessions.get(key) === session) &&
      session.form === captured.formRef && session.editingId === captured.editingId
    const base = { ...captured.form }
    const formError = (message, gone = false) => {
      if (!stillEditing()) return failToast(event, message)
      if (gone) {
        session.formOpen = false
        session.editingId = ''
        session.editGeneration = ''
        session.editClipped = {}
        session.form = emptyForm()
      } else {
        replaceDraft(session, { ...base, secret: '', secretSet: false })
      }
      updateView()
      return [patchEffect(scope, event), refreshEffect(), failToast(event, message)]
    }
    const initialPreset = PRESET_IDS.includes(captured.presetOrigin)
      ? captured.presetOrigin
      : (typeof base.preset === 'string' ? base.preset : 'custom')
    const unresolvedMasks = []
    mergeFormValues(base, captured.values, {
      includeSecret: true, masks: captured.masks, unresolved: unresolvedMasks, formRoot: captured.formRoot,
    })
    // 自动表单只接受对应 GET 模板。旧下拉选项和手工附加的 preset 均无权切换请求类型。
    if (captured.quickStart || initialPreset === 'auto' || captured.existing?.preset === 'auto') base.preset = 'auto'
    if (unresolvedMasks.length > 0) {
      // 打码值还原不了（换了 origin / 路径对不上 / 原文丢了）：拒绝保存，别把 *** 写进配置。
      return formError(w.maskedUrl)
    }
    // 编辑时被截断显示的旧字段：用户没改过就还原原值，避免静默截断保存。
    for (const [field, pair] of Object.entries(captured.editClipped)) {
      if (pair && base[field] === pair.clipped) base[field] = pair.original
    }
    const existing = captured.existing
    // 编辑态指向的服务已经不在了（另一个面板刚删掉）：拒绝保存，别让旧表单把它复活成新服务。
    if (captured.editingId !== '' && existing === null) return formError(w.noSelection, true)
    const preset = PRESET_IDS.includes(base.preset) ? base.preset : 'custom'
    // 在表单里切换了平台/站点类型、但名称没改过时，默认名跟着目标模板走（别留下入口模板的名字）。
    const pickName = (seed) => {
      const entered = stringValue(base.name).trim()
      if (entered === '') return seed.name
      if (initialPreset !== preset && entered === presetDraft(initialPreset).name) return seed.name
      return entered
    }
    // 正向名单而不是「排除三种」：PRESET_IDS 里以后新增的模板若还没写分支，
    // 必须落到最后那个 custom 草稿（明确、可见），不能被当成简单模板悄悄保存成
    // 一份只换了名字/密钥的草稿。
    const SIMPLE_PRESETS = ['deepseek', 'acedata', 'kimi', 'mimo', 'openrouter', 'aihubmix',
      'openai-cost', 'anthropic-cost', 'openai-codex', 'opencode-go', 'commandcode']
    let draft
    if (preset === 'auto') {
      draft = autoDraft(base, existing)
    } else if (preset === 'acedata' && existing?.preset === 'acedata' && existing.authType === 'bearer') {
      // 已有平台令牌的账户无需改用邮箱登录。只允许编辑界面上实际出现的三个字段。
      draft = {
        ...existing, name: pickName(presetDraft('acedata')),
        secret: stringValue(base.secret), enabled: base.enabled !== false,
      }
    } else if (SIMPLE_PRESETS.includes(preset)) {
      // 简单模板：seed 原样铺开，只覆盖名称/密钥/启用状态。三处特例各有原因——
      //   acedata 的控制台登录字段固定是 email（表单里不单独暴露这个技术字段）；
      //   kimi 的区域决定 .cn / .ai 域名；
      //   aihubmix 允许填自己的完整代理地址，不能悄悄换回默认值。
      const seed = presetDraft(preset, preset === 'kimi' ? { region: base.region === 'global' ? 'global' : 'cn' } : {})
      draft = {
        ...seed,
        name: pickName(seed),
        ...(preset === 'aihubmix' ? { url: stringValue(base.url) } : {}),
        ...(preset === 'acedata' ? { username: stringValue(base.username), loginUserField: 'email' } : {}),
        secret: stringValue(base.secret),
        enabled: base.enabled !== false,
        // 只有 deepseek 从表单继承开关（表单里没这个值时回落到模板默认）；
        // 其余模板一律 false——自动识别站点货币只属于 new-api 那一类。
        autoUnit: preset === 'deepseek'
          ? (typeof base.autoUnit === 'boolean' ? base.autoUnit : seed.autoUnit === true)
          : false,
      }
    } else if (preset === 'newapi' || preset === 'oneapi') {
      // 原始输入优先校验：归一化会 new URL()/trim 并把换行静默删掉，先拦能避免
      // 「看着填的是 A 家、密钥发到 B 家」（见 url.js 的注释）。
      // urlInputError 先看原文里的控制字符，只容忍首尾空格；绝不能先 trim 再校验。
      const rawSite = stringValue(base.siteBase)
      const siteUnsafe = urlInputError(rawSite)
      if (siteUnsafe !== '') return failToast(event, siteUnsafe)
      const site = normalizeSiteBase(rawSite)
      if (site === '') return failToast(event, w.siteRequired)
      if (!/^https?:\/\//i.test(site)) return failToast(event, w.siteInvalid)
      const seed = presetDraft(preset, { base: site })
      // autoUnit 开着时符号只是兜底：在表单里切换 new-api ↔ one-api 时用模板默认（one-api 默认 $），
      // 不要被另一个模板草稿里的 ¥ 盖掉；关掉自动识别才用表单里手填的符号。
      const switched = initialPreset !== preset
      draft = {
        ...seed,
        name: pickName(seed),
        secret: stringValue(base.secret),
        symbol: switched && (base.autoUnit === true || stringValue(base.symbol).trim() === presetDraft(initialPreset).symbol)
          ? seed.symbol
          : typeof base.symbol === 'string' && base.symbol.trim() !== ''
            ? base.symbol
            : seed.symbol,
        divisor: base.divisor,
        multiplier: base.multiplier,
        enabled: base.enabled !== false,
        autoUnit: typeof base.autoUnit === 'boolean' ? base.autoUnit : seed.autoUnit === true,
      }
    } else {
      // 表单只存 label=path；编辑保存时把旧配置里的 kind（date/count/text）和 balanceOptional 找回来。
      const applyKinds = (list, source) => {
        const byLabel = new Map()
        const byPath = new Map()
        for (const row of Array.isArray(source) ? source : []) {
          if (!row || typeof row.kind !== 'string') continue
          if (typeof row.label === 'string') byLabel.set(row.label, row.kind)
          if (typeof row.path === 'string') byPath.set(row.path, row.kind)
        }
        // 先按路径找回 kind（改标签不丢）；路径也改了再退回按标签。
        return list.map((row) => {
          const kind = byPath.get(row.path) ?? byLabel.get(row.label)
          return kind === undefined ? row : { ...row, kind }
        })
      }
      // 用量字段的精度元数据（kind/decimals）不在表单文本里，编辑时按路径/标签找回；
      // 否则保存一次就把 6.74 积分永久变成 7（审查 P2-2）。
      const applyUsageMeta = (list, source) => {
        const byPath = new Map()
        const byLabel = new Map()
        for (const row of Array.isArray(source) ? source : []) {
          if (!row || typeof row !== 'object') continue
          const meta = {}
          if (typeof row.kind === 'string') meta.kind = row.kind
          if (Number.isInteger(row.decimals)) meta.decimals = row.decimals
          if (Object.keys(meta).length === 0) continue
          if (typeof row.path === 'string') byPath.set(row.path, meta)
          if (typeof row.label === 'string') byLabel.set(row.label, meta)
        }
        return list.map((row) => {
          const meta = byPath.get(row.path) ?? byLabel.get(row.label)
          return meta === undefined ? row : { ...row, ...meta }
        })
      }
      // 换站点（origin 变了）时旧的自定义头/请求体一律不跟随，留空即清空；
      // 同站点编辑才按“留空=沿用”处理（表单已不回显这两个字段的内容）。
      // 所有端点都要同源才算「目标没变」：换 usage/extra/login 的 origin 时，
      // 旧的自定义头同样会被发到新目标，不能只看主 url。
      const sameOrigin = (() => {
        if (existing === null) return false
        for (const field of ['url', 'loginUrl', 'usageUrl', 'extraUrl']) {
          const from = stringValue(existing[field]).trim()
          const to = stringValue(base[field]).trim()
          // 删掉一个可选端点不影响主目标的来源判断（头体仍只发往没变的主地址）。
          if (to === '') continue
          if (from === '') return false
          try {
            if (new URL(from).origin !== new URL(to).origin) return false
          } catch {
            return false
          }
        }
        return true
      })()
      // 勾了「清除已保存的请求头和请求体」就直接清空，用来表达「不是没改，是要删」。
      const clearExtra = base.clearExtra === true
      const keepIfBlank = (field) => {
        if (clearExtra) return ''
        if (stringValue(base[field]).trim() !== '') return base[field]
        return sameOrigin ? stringValue(existing[field]) : ''
      }
      draft = {
        ...base,
        // 自定义头/请求体不再随视图回显（可能含凭据），留空即沿用已保存的值。
        headersText: keepIfBlank('headersText'),
        bodyText: keepIfBlank('bodyText'),
        detailPaths: applyKinds(parseDetailText(base.detailText), existing && existing.detailPaths),
        usageFields: applyUsageMeta(parseDetailText(base.usageFieldsText), existing && existing.usageFields),
        extraFields: applyKinds(parseDetailText(base.extraFieldsText), existing && existing.extraFields),
        autoUnit: base.autoUnit === true,
        balanceOptional: existing ? existing.balanceOptional === true : false,
      }
    }

    const scopeUnchanged = existing === null || sameEndpointScope(existing, draft)
    // Custom headers and bodies can contain credentials too. On a new origin,
    // require old populated fields to be cleared before saving; new values can
    // be entered in a subsequent edit, once the destination is established.
    // 「沿用」= 这次提交的值和旧值一模一样（表单不回显，留空也会被 keepIfBlank 还原成旧值）。
    // 用户显式填了新值就不算沿用，不该被这条检查拦住。
    const retainedExtra = (field) => {
      const previous = stringValue(existing[field]).trim()
      const next = stringValue(draft[field]).trim()
      return previous !== '' && next !== '' && next === previous
    }
    const newlySentBody = existing !== null && stringValue(draft.method).trim().toUpperCase() === 'POST' &&
      (existing.method !== 'POST' || !sameOriginOf(existing.url, draft.url)) && retainedExtra('bodyText')
    if ((!scopeUnchanged && ['headersText', 'bodyText'].some(retainedExtra)) || newlySentBody) {
      return formError(w.clearCredentials)
    }
    const secretEntered = stringValue(base.secret).trim() !== ''
    const allowSecretReuse = existing === null || secretEntered || scopeUnchanged
    const checked = validateProvider(draft, { existing, allowSecretReuse })
    if (checked.ok !== true) {
      const first = Object.values(checked.errors || {})[0]
      if (existing !== null && !secretEntered && !allowSecretReuse) {
        // 换了站点/平台却留空密钥：保留用户刚填的名称/地址，只要求重填密钥。
        return formError(w.secretRequired)
      }
      return failToast(event, first)
    }
    if (configDamaged) {
      // 2026-12-12 审计 P1-3：这次启动时盘上的配置就读坏了，内存里的空基线不是真值。
      // 直接说清楚，别让用户以为「保存成功」或者看到一句「运行期消失了」猜半天。
      return failToast(event, w.configDamaged)
    }
    // 2026-11-28（审查 P1-3）：读改写放进跨实例锁里，同一 DSH_HOME 的另一个实例刚存的
    // 服务不会被这份旧快照覆盖；写盘仍是 writeFileAtomic（临时文件 + rename）。
    const generationOf = (item) => (item && typeof item.generation === 'string' ? item.generation : '')
    let outcome
    try {
      outcome = await updateConfig(async (current) => {
        // 磁盘上的服务可能还没跑过启动迁移（上次迁移因锁等待失败只留在内存，复审 N10）：
        // 保存时顺手升级，别把内存里的迁移结果丢掉。
        const providers = current.providers.slice()
        const index = captured.editingId === '' ? -1 : providers.findIndex((item) => item && item.id === captured.editingId)
        // 排队期间目标被删了：拒绝并把表单收起来（不能让旧表单把它复活成新服务）。
        if (captured.editingId !== '' && index < 0) return { write: false, result: { error: 'gone' } }
        // 排队期间目标被别处改过（generation 变了）：拒绝，别用旧表单覆盖别人的保存。
        if (index >= 0 && generationOf(providers[index]) !== captured.editGeneration) {
          return { write: false, result: { error: 'conflict' } }
        }
        if (index < 0 && providers.length >= CACHE_LIMIT) return { write: false, result: { error: 'tooMany' } }
        // 新 generation：旧结果缓存从此对不上，重启也不会把旧站余额挂回来。
        const provider = { ...checked.provider, enriched: true, generation: randomUUID() }
        if (index >= 0) providers[index] = provider
        else providers.push(provider)
        const upgraded = await Promise.all(providers.map((item) => upgradeProvider(item)))
        return { write: true, config: { ...current, providers: upgraded }, result: { provider } }
      }, configFile, { ...lockOptions, allowCreate: allowCreateConfig() })
    } catch (error) {
      return lockFailureToast(error, w)
    }
    if (outcome.result?.error === 'gone' || outcome.result?.error === 'conflict') {
      adoptExternalConfig(outcome.config)
      return outcome.result.error === 'gone' ? formError(w.noSelection, true) : failToast(event, w.editConflict)
    }
    if (outcome.result && outcome.result.error === 'tooMany') return failToast(event, w.tooMany)
    const provider = outcome.result.provider
    state.config = outcome.config
    // 写成功了说明磁盘上那份是可读的合法配置：降级标记可以撤了。
    configDamaged = false
    state.configDamaged = false
    configRevision += 1
    abortInflightRefreshes()
    // 旧结果属于旧配置：内存和磁盘都清掉（含别的实例改过 generation 的），
    // 避免旧站余额挂在新配置上。
    pruneStaleResults()
    await persistResults({ force: true })
    runner.clearTokenCache()
    // 新存/编辑的服务可能不在当前页：把页码挪到它所在的页，否则保存完看着像没存上。
    const sameForm = stillEditing()
    if (sameForm) {
      const savedIndex = outcome.config.providers.findIndex((item) => item.id === provider.id)
      if (savedIndex >= 0) {
        const pages = servicePages(stateForSession(state, scope), currentLocale(event))
        session.page = Math.max(0, pages.findIndex(page => page.some(row => row.index === savedIndex)))
      }
      resetDraft(session)
    }
    updateView()
    // 被中止的后台刷新会在 finally 里按新配置自行补一轮；只有确实没在跑时才在这里启动，
    // 否则会多刷一整轮（24 家服务时就是 24 个多余请求）。
    if (refreshInFlight === null) startBackgroundRefresh()
    if (!sameForm) return [toastEffect(w.saved)]
    return [patchEffect(scope, event), refreshEffect(), toastEffect(w.saved)]
  }

  async function deleteProvider (provider, event, scope, confirmGeneration = '') {
    const w = localeWords(event)
    const id = provider.id
    if (configDamaged) return failToast(event, w.configDamaged)
    // 同样在锁内做读改写：另一个实例刚保存的新服务不能被这次删除的旧快照覆盖掉。
    let outcome
    try {
      outcome = await updateConfig((current) => {
        const target = current.providers.find((item) => item && item.id === id)
        if (!target) {
          // 已经被删掉了：不写盘，但照样收尾（缓存/视图），删除是幂等的。
          return { write: false, config: current }
        }
        // 排队期间这条服务被别处改过（generation 变了）：别拿旧确认去删别人的新版本。
        // 2026-12-02 复审 P2：老配置两侧都是空串时「无条件比较」才安全——确认时空、
        // 磁盘已被别处写成 g2，也必须判冲突（以前 `confirmGeneration !== ''` 会直接放行）。
        const generation = typeof target.generation === 'string' ? target.generation : ''
        if (generation !== confirmGeneration) {
          return { write: false, config: current, result: { error: 'conflict' } }
        }
        return {
          write: true,
          config: { ...current, providers: current.providers.filter((item) => item && item.id !== id) },
        }
      }, configFile, { ...lockOptions, allowCreate: allowCreateConfig() })
    } catch (error) {
      return lockFailureToast(error, w)
    }
    if (outcome.result && outcome.result.error === 'conflict') {
      const session = sessionOf(state, scope)
      session.confirmDelete = null
      adoptExternalConfig(outcome.config)
      return [patchEffect(scope, event), refreshEffect(), failToast(event, w.deleteConflict)]
    }
    const nextConfig = outcome.config
    state.config = nextConfig
    configDamaged = false
    state.configDamaged = false
    configRevision += 1
    // 删掉最后一页的唯一一条后，页码要退回上一页，否则面板停在空页。
    const pageCount = servicePages(state, currentLocale(event)).length
    const aborted = abortInflightRefreshes()
    pruneStaleResults()
    runner.clearTokenCache()
    await persistResults({ force: true })
    // 删除后把每个会话里指向这条服务的编辑态、页码和临时 UI 一起收起来（删的是全局对象）。
    // 页码也要夹：删掉最后一页唯一一条后，别的面板不能继续停在越界的空页上。
    for (const session of sessionsAll()) {
      if (Number.isInteger(session.page) && session.page > pageCount - 1) session.page = pageCount - 1
      if (session.editingId === id) resetDraft(session)
    }
    clearTransientAll()
    updateView()
    // 删服务时被中止的如果只有手动刷新（没有后台刷新接力），给剩余服务补一轮。
    if (aborted && refreshInFlight === null) startBackgroundRefresh()
    return [patchEffect(scope, event), refreshEffect(), toastEffect(w.deleted)]
  }

  // 计费请求必须走「点这张卡 → 同一会话、同一版本确认」。批量入口忽略客户端传入的 id。
  async function onCardRefresh (scope, event) {
    await ensureReady()
    const provider = providerFromEvent(event)
    const w = localeWords(event)
    if (!provider || provider.enabled === false) return failToast(event, provider ? w.disabled : w.noSelection)
    if (confirmedInFlight.has(provider.id)) return failToast(event, w.refreshBusy)
    const session = sessionOf(state, scope)
    clearCardState(session)
    const generation = stringValue(provider.generation)
    if (requiresConfirmation(provider)) {
      session.confirmRefreshId = provider.id
      session.confirmRefreshGeneration = generation
      updateView()
      return [patchEffect(scope, event), refreshEffect()]
    }
    updateView()
    return refreshTask(scope, event, { id: provider.id, generation, confirmed: false })
  }

  async function onCardRefreshConfirm (scope, event) {
    await ensureReady()
    const session = sessionOf(state, scope)
    const provider = providerFromEvent(event)
    const w = localeWords(event)
    const valid = provider && provider.enabled !== false && requiresConfirmation(provider) &&
      session.confirmRefreshId === provider.id &&
      session.confirmRefreshGeneration === stringValue(provider.generation)
    // 消费确认态后再交给宿主 pending，旧视图连点不能重复发送。
    session.confirmRefreshId = ''
    session.confirmRefreshGeneration = ''
    updateView()
    if (!valid) return failToast(event, w.confirmRequired)
    if (confirmedInFlight.has(provider.id)) return failToast(event, w.refreshBusy)
    return refreshTask(scope, event, { id: provider.id, generation: stringValue(provider.generation), confirmed: true })
  }

  function onCardRefreshCancel (scope, event) {
    const session = sessionOf(state, scope)
    session.confirmRefreshId = ''
    session.confirmRefreshGeneration = ''
    updateView()
    return [patchEffect(scope, event), refreshEffect()]
  }

  function refreshTask (scope, event, selected = null) {
    const w = localeWords(event)
    ensureReady()
    let consumed = false
    return {
      pending: { label: w.pendingRefresh, timeoutMs: PENDING_TIMEOUT_MS },
      result: async (signal) => {
        if (disposed || signal?.aborted || (selected && consumed)) return {}
        consumed = true
        await ensureReady()
        if (disposed || signal?.aborted) return {}
        let providers
        let skipped = false
        if (selected) {
          // 受理与启动任务之间仍可能编辑、停用或删除该服务。旧确认不能授权新配置。
          const provider = findProvider(state, selected.id)
          if (!provider || provider.enabled === false || stringValue(provider.generation) !== selected.generation ||
              requiresConfirmation(provider) !== selected.confirmed) return { toast: w.noSelection }
          if (confirmedInFlight.has(selected.id)) return { toast: w.refreshBusy }
          if (selected.confirmed) confirmedInFlight.add(selected.id)
          providers = [provider]
        } else {
          providers = enabledProviders(state)
          skipped = providers.length < enabledProviders(state, { includeManual: true }).length
          if (providers.length === 0) return { toast: skipped ? w.manualOnly : w.noServices }
        }
        const revision = configRevision
        const seq = ++refreshSeq
        const linked = withShutdownSignal(signal)
        manualControllers.add(linked.controller)
        broadcastPanels()
        const cancelled = () => disposed || linked.signal.aborted || revision !== configRevision
        try {
          if (selected?.confirmed) {
            // 另一个进程也能修改配置。启动真实 POST 前复核磁盘，旧确认不授权新目标或旧凭据。
            const issue = await serializeSave(async () => {
              if (cancelled()) return ''
              const current = await loadConfigStrict(configFile, { allowCreate: false })
              if (cancelled()) return ''
              const target = current.providers.find((item) => item.id === selected.id)
              if (isDeepStrictEqual(target, providers[0])) return ''
              adoptExternalConfig(current)
              return target ? w.confirmRequired : w.noSelection
            }).catch(() => w.refreshFailed)
            if (issue) return { toast: issue }
            if (cancelled()) return {}
          }
          let accepted
          let failed = false
          try {
            const results = await runner.queryAll(providers, {
              signal: linked.signal,
              timeoutMs: timeoutOf(state.config.settings),
              totalTimeoutMs: MANUAL_TOTAL_TIMEOUT_MS,
            })
            if (!cancelled()) accepted = applyResults(results, providers, seq)
          } catch {
            failed = true
            if (!cancelled()) accepted = applyBatchFailure(providers, seq)
          }
          if (!accepted?.length) {
            broadcastPanels()
            return {}
          }
          await persistResults()
          if (cancelled()) return {}
          updateView()
          if (failed) return { toast: w.refreshFailed }
          const okCount = accepted.filter((result) => result.ok === true).length
          const summary = w.refreshed(okCount, accepted.length - okCount)
          const message = skipped ? summary + ' · ' + w.manualOnly : summary
          return [
            // 只发无本地化字段，避免异步刷新覆盖别的语言或用户正在填写的表单。
            { type: 'patch', data: { formOpen: sessionOf(state, scope).formOpen === true } },
            toastEffect(skipped && [...message].length > TOAST_MAX_CHARS ? w.manualOnly : message),
          ]
        } finally {
          if (selected?.confirmed) confirmedInFlight.delete(selected.id)
          manualControllers.delete(linked.controller)
          linked.cleanup()
        }
      },
    }
  }

  const actions = {
    ...displayActions({ state, updateView, patchEffect, refreshEffect }),
    refresh: (scope, event) => refreshTask(scope, event),
    'card-refresh': onCardRefresh,
    'card-refresh-confirm': onCardRefreshConfirm,
    'card-refresh-cancel': onCardRefreshCancel,
    add: onAdd,
    'choose-template': onChooseTemplate,
    'auto-unit': onAutoUnit,
    'preset-change': onPresetChange,
    'form-cancel': onFormCancel,
    save: onSave,
    'card-menu': onCardMenu,
    'card-edit': onCardEdit,
    'card-delete': onCardDelete,
    'card-delete-confirm': onCardDeleteConfirm,
    'card-delete-cancel': onCardDeleteCancel,
    'page-prev': onPage(-1),
    'page-next': onPage(1),
  }

  function attach (go) {
    if (!go || typeof go !== 'object') return
    dshGo = go
    go.panel(PANEL_ID, {
      view (scope, caps) {
        state.viewServed = true
        if (caps && caps.locale) state.locale = caps.locale
        // 宿主调用 data 时不传 components，v2/v1 只能在这里判定（与 panelView 同一个条件）。
        state.v2 = isEditableCaps(caps)
        // 记在会话上供视图使用。完整数据流不依赖最后打开的视图类型。
        const session = sessionOf(state, scope)
        session.v2 = state.v2
        if (supportsScopedDrafts(caps) && !scopedDrafts.has(session)) {
          scopedDrafts.add(session)
          if (session.formOpen || session.quickStart) broadcastPanels()
        }
        // scope 决定读哪一份编辑会话：不同面板不能互相顶掉表单。
        return nativeView(session, panelView(state, caps, scope))
      },
      data: panelFeed,
      actions,
    })
    ensureReady()
  }

  return {
    state,
    actions,
    attach,
    ensureReady,
    panelView: (caps, scope) => panelView(state, caps, scope),
    panelData: (caps, scope) => panelData(state, caps, { scope }),
    dispose () {
      disposed = true
      panelFeeds.clear()
      shutdownController.abort()
      if (backgroundController) backgroundController.abort()
      backgroundController = null
      manualControllers.clear()
      runner.clearTokenCache()
    },
  }
}

export function apply (ctx, options = {}) {
  const store = createStore({
    ...options,
    resolveCodexCredential: async () => {
      const credentials = ctx && typeof ctx.get === 'function' ? ctx.get('credentials') : null
      if (!credentials || typeof credentials.readRecord !== 'function') return null
      const record = await credentials.readRecord('llm-pi-ai/openai-codex')
      return record && record.kind === 'grant' && record.payload && typeof record.payload === 'object'
        ? record.payload
        : null
    },
  })
  if (ctx && typeof ctx.inject === 'function') {
    ctx.inject(['dshGo'], (sub) => {
      store.attach(sub && sub.dshGo ? sub.dshGo : sub)
    })
  }
  // 宿主销毁插件时清掉订阅/在途请求，别让回调继续改状态。
  if (ctx && typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => store.dispose())
    } catch {
      // 没有 effect 能力的测试宿主忽略
    }
  }
  return store
}
