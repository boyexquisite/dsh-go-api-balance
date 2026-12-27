import { decimal, isBusinessFailure, normalizeMetrics, timestamp } from './discovery.js'

// 窗口显示剩余百分比。积分、个人预算等绝对值沿用自动识别的指标模型，
// 不能把积分当美元，也不能把账户积分无限解释成全部窗口无限。
const MAX_WINDOWS = 24
const FIVE_HOURS = 5 * 3600
const WEEK = 7 * 86400
const scopes = new Set(['primary', 'secondary', 'rolling', 'week', 'month', 'mcp', 'model', 'extra', 'credits', 'individual'])
const goWindows = [['rolling', 'rolling', FIVE_HOURS], ['weekly', 'week', WEEK], ['monthly', 'month', null]]

function object (raw) {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
}

function own (raw, key) {
  if (raw === null || typeof raw !== 'object') return undefined
  const property = Object.getOwnPropertyDescriptor(raw, key)
  return property && Object.hasOwn(property, 'value') ? property.value : undefined
}

function positiveInt (n) {
  return Number.isSafeInteger(n) && n > 0
}

function percentage (raw) {
  const value = decimal(raw)
  return value !== null && value >= 0 && value <= 100 ? value : null
}

// 例如 100 - 99.9 应为 0.1。按原始小数位收口，不把小额积分统一舍入到两位。
function remaining (total, used) {
  const difference = Math.max(0, total - used)
  const digits = [String(total), String(used)]
  if (digits.some(text => text.includes('e'))) return difference
  const places = Math.max(...digits.map(text => text.split('.')[1]?.length || 0))
  return Number(difference.toFixed(places))
}

// 缓存中的范围、序号和时长共同标识一个窗口，损坏时不能改成其他窗口。
// 不透传任意名称、错误正文、URL、模型或账号信息，也不执行访问器。
export function normalizeWindows (rows) {
  if (!Array.isArray(rows)) return []
  const unique = new Map()
  for (let i = 0; i < Math.min(rows.length, MAX_WINDOWS); i++) {
    const row = own(rows, i)
    const scope = own(row, 'scope')
    if (!object(row) || !scopes.has(scope)) continue
    const index = own(row, 'index')
    const seconds = own(row, 'seconds')
    if (index !== undefined && (!positiveInt(index) || index > MAX_WINDOWS)) continue
    if (seconds !== undefined && !positiveInt(seconds)) continue
    const value = own(row, 'value')
    const unlimited = own(row, 'unlimited')
    if (unlimited === true ? value !== undefined : typeof value !== 'number' || percentage(value) === null) continue
    if (unlimited !== undefined && unlimited !== true) continue
    if ((scope === 'credits' || scope === 'individual') && unlimited !== true) continue
    const reset = own(row, 'reset')
    const clean = {
      scope, ...(index ? { index } : {}), ...(seconds ? { seconds } : {}),
      ...(unlimited ? { unlimited: true } : { value }),
      ...(positiveInt(reset) && timestamp(reset) === reset ? { reset } : {}),
    }
    const key = [scope, index, seconds].join('/')
    const previous = unique.get(key)
    if (!unique.has(key)) unique.set(key, clean)
    else if (previous && (previous.value !== value || previous.reset !== clean.reset)) unique.set(key, null)
  }
  return Array.from(unique.values()).filter(Boolean)
}

function glmScope (item) {
  const type = own(item, 'type')
  const unit = decimal(own(item, 'unit'))
  const count = decimal(own(item, 'number'))
  if (type === 'TOKENS_LIMIT' && unit === 3 && count === 5) return 'rolling'
  if (type === 'TOKENS_LIMIT' && unit === 6) return 'week'
  if (type === 'TIME_LIMIT' && unit === 5 && count === 1) return 'mcp'
  return ''
}

function glmLimits (json) {
  return own(own(json, 'data'), 'limits') ?? own(json, 'limits')
}

function hasItem (items, matches) {
  if (!Array.isArray(items)) return false
  for (let i = 0; i < Math.min(items.length, MAX_WINDOWS); i++) {
    if (matches(own(items, i))) return true
  }
  return false
}

function endpoint (url) {
  if (typeof url !== 'string') return ''
  try {
    const address = new URL(url)
    if (address.protocol !== 'https:' || address.username || address.password || address.port) return ''
    const path = address.pathname.replace(/\/$/, '')
    const host = address.hostname
    if (host === 'chatgpt.com' && path === '/backend-api/wham/usage') return 'openai-codex'
    if (host === 'opencode.ai' && /^\/(?:inference|zen)\/go\/v1\/usage$/.test(path)) return 'opencode-go'
    if (host === 'api.commandcode.ai' && path === '/alpha/billing/credits') return 'commandcode'
    if (['api.minimax.io', 'api.minimaxi.com'].includes(host) && path === '/backend/account/token_plan/remains_percent') return 'minimax'
    if (['api.z.ai', 'open.bigmodel.cn'].includes(host) && path === '/api/monitor/usage/quota/limit') return 'glm'
  } catch {}
  return ''
}

// 自定义域名只认具有辨识度的结构。普通的 percent、credits 或 usage
// 没有说明数据方向和单位，留给通用识别器。
function protocol (json, preset, url) {
  if (preset !== 'auto') return ['openai-codex', 'opencode-go', 'commandcode'].includes(preset) ? preset : ''
  const known = endpoint(url)
  if (known) return known
  const rate = own(json, 'rate_limit')
  const credits = own(json, 'credits')
  if (own(json, 'plan_type') != null && typeof own(credits, 'has_credits') === 'boolean' &&
      typeof own(credits, 'unlimited') === 'boolean') return 'openai-codex'
  if (hasItem(own(json, 'additional_rate_limits'), item => object(own(item, 'rate_limit')))) return 'openai-codex'
  for (const key of ['primary_window', 'secondary_window']) {
    const part = own(rate, key)
    if (own(part, 'used_percent') != null && (own(part, 'limit_window_seconds') != null ||
        own(json, 'plan_type') != null)) return 'openai-codex'
  }
  const usage = own(json, 'usage')
  for (const [key] of goWindows) {
    const part = own(usage, key)
    if (own(part, 'percent') != null && own(part, 'resetsAt') != null &&
        ['ok', 'rate-limited'].includes(own(part, 'status'))) return 'opencode-go'
  }
  const limits = own(credits, 'windowLimits')
  if ((own(credits, 'monthlyCredits') != null && own(credits, 'monthlyCreditsGranted') != null) ||
      ['fiveHour', 'weekly'].some(key => own(own(limits, key), 'cap') != null && own(own(limits, key), 'used') != null)) return 'commandcode'
  // MiniMax 旧接口同样有 model_remains，但返回的 count 不是百分比。
  if (own(own(json, 'base_resp'), 'status_code') != null && hasItem(own(json, 'model_remains'), item =>
    ['current_interval_', 'current_weekly_'].some(prefix =>
      own(item, prefix + 'used_percent') != null || own(item, prefix + 'status') != null))) return 'minimax'
  if (hasItem(glmLimits(json), glmScope)) return 'glm'
  return ''
}

function validPart (report, part) {
  if (part == null) return false
  if (object(part) && !isBusinessFailure(part)) return true
  report.incomplete = true
  return false
}

function forItems (report, items, visit) {
  if (items == null) return
  if (!Array.isArray(items) || items.length > MAX_WINDOWS) report.incomplete = true
  if (!Array.isArray(items)) return
  for (let i = 0; i < Math.min(items.length, MAX_WINDOWS); i++) {
    const part = own(items, i)
    if (validPart(report, part)) visit(part, i + 1)
  }
}

function resetAt (absolute, delay, now, scale = 1000) {
  const fixed = timestamp(absolute)
  if (fixed !== null) return fixed
  const delta = decimal(delay)
  if (!Number.isSafeInteger(delta) || delta < 0 || !Number.isSafeInteger(now) || now < 946684800000) return null
  return timestamp(now + delta * scale)
}

function addWindow (report, scope, { seconds = null, used = null, reset = null, index = undefined, unlimited = false }) {
  const pct = percentage(used)
  if (!unlimited && pct === null) {
    report.incomplete = true
    return
  }
  report.windows.push({
    scope, ...(index ? { index } : {}), ...(seconds ? { seconds } : {}),
    ...(unlimited ? { unlimited: true } : { value: remaining(100, pct) }),
    ...(reset !== null ? { reset } : {}),
  })
}

function amount (report, part, key) {
  const raw = own(part, key)
  const value = decimal(raw)
  if (value !== null && value >= 0) return value
  if (raw != null) report.incomplete = true
  return null
}

function metric (report, group, key, value, unit = 'points') {
  if (value !== null) report.metrics.push({ key, unit, group, value })
}

function codex (report, json, now) {
  let extra = 0
  function rateLimits (rate, additional = false) {
    if (!validPart(report, rate)) return
    for (const scope of ['primary', 'secondary']) {
      const part = own(rate, scope + '_window')
      if (!validPart(report, part)) continue
      const duration = decimal(own(part, 'limit_window_seconds'))
      const seconds = positiveInt(duration) ? duration : null
      const reset = resetAt(own(part, 'reset_at'), own(part, 'reset_after_seconds'), now)
      addWindow(report, additional ? 'extra' : scope, {
        seconds, reset, used: own(part, 'used_percent'), index: additional ? ++extra : undefined,
      })
    }
  }
  rateLimits(own(json, 'rate_limit'))
  const credits = own(json, 'credits')
  if (validPart(report, credits)) {
    const enabled = own(credits, 'has_credits')
    const unlimited = own(credits, 'unlimited')
    if (unlimited === true) addWindow(report, 'credits', { unlimited: true })
    else if ((enabled != null && typeof enabled !== 'boolean') || (unlimited != null && unlimited !== false)) report.incomplete = true
    else if (enabled !== false) metric(report, '', 'points', amount(report, credits, 'balance'))
  }
  // 账户与个人限额先于附加池占用行数，不能被过长列表挤掉。
  codexBudget(report, own(json, 'spend_control'), now)
  forItems(report, own(json, 'additional_rate_limits'), item => rateLimits(own(item, 'rate_limit'), true))
}

function codexBudget (report, control, now) {
  const individual = own(control, 'individual_limit')
  if (!validPart(report, control) || !validPart(report, individual)) return
  // 官方客户端只识别 credit（缺省）和 usd，未知单位不代表美元。
  const code = own(individual, 'unit') ?? 'credit'
  if (code !== 'credit' && code !== 'usd') {
    report.incomplete = true
    return
  }
  const unit = code === 'usd' ? 'USD' : 'points'
  const reset = resetAt(own(individual, 'reset_at'), own(individual, 'reset_after_seconds'), now)
  const used = amount(report, individual, 'used')
  // 与 Codex TUI 的 spend control 语义一致。无限预算的 100% 是兼容值，
  // reached=false 且 remaining_percent=0 代表不足 1%，不能显示成耗尽。
  if (own(individual, 'limit') === 'unlimited') {
    addWindow(report, 'individual', { unlimited: true, reset })
    metric(report, 'individual', 'used', used, unit)
    return
  }
  const start = report.metrics.length
  const left = amount(report, individual, 'remaining')
  const pct = percentage(own(individual, 'remaining_percent'))
  const notReached = own(control, 'reached') === false
  if (left !== null && !(left === 0 && notReached)) metric(report, 'individual', 'remaining', left, unit)
  else if (!(pct === 0 && notReached)) metric(report, 'individual', 'leftPct', pct, '%')
  metric(report, 'individual', 'used', used, unit)
  metric(report, 'individual', 'total', amount(report, individual, 'limit'), unit)
  if (start < report.metrics.length) metric(report, 'individual', 'resetAt', reset, '')
}

function openCode (report, json) {
  const usage = own(json, 'usage')
  if (!validPart(report, usage)) return
  for (const [key, scope, seconds] of goWindows) {
    const part = own(usage, key)
    if (part == null) continue
    const status = own(part, 'status')
    const used = percentage(own(part, 'percent'))
    // rate-limited 是一个已用完的窗口，不是整份报告失败。
    const limited = status === 'rate-limited'
    const flags = limited
      ? Object.fromEntries(['success', 'ok', 'error', 'errors', 'code', 'status_code'].map(k => [k, own(part, k)]))
      : part
    if (!object(part) || isBusinessFailure(flags) || (limited ? used !== 100 : status != null && status !== 'ok')) {
      report.incomplete = true
      continue
    }
    addWindow(report, scope, { seconds, used, reset: timestamp(own(part, 'resetsAt')) })
  }
}

function miniMax (report, json, now) {
  const models = own(json, 'model_remains')
  forItems(report, models, (item, index) => {
    for (const [prefix, timePrefix, scope, seconds] of [
      ['current_interval_', '', 'rolling', FIVE_HOURS],
      ['current_weekly_', 'weekly_', 'week', WEEK],
    ]) {
      const statusCode = own(item, prefix + 'status')
      const used = own(item, prefix + 'used_percent')
      if (statusCode == null && used == null) continue
      const status = decimal(statusCode)
      const id = models.length > 1 ? index : undefined
      if (status === 3) {
        addWindow(report, scope, { seconds, index: id, unlimited: true })
        continue
      }
      const total = own(item, prefix + 'total_percent')
      const unmark = raw => typeof raw === 'string' && raw.length <= 65 ? raw.replace(/%$/, '') : raw
      if ((statusCode != null && status !== 1 && status !== 2) || (total != null && percentage(unmark(total)) !== 100)) {
        report.incomplete = true
        continue
      }
      const reset = resetAt(own(item, timePrefix + 'end_time'), own(item, timePrefix + 'remains_time'), now, 1)
      addWindow(report, scope, { seconds, used: status === 2 ? 100 : unmark(used), reset, index: id })
    }
  })
}

function glm (report, json) {
  forItems(report, glmLimits(json), item => {
    const scope = glmScope(item)
    if (!scope) return
    const seconds = scope === 'rolling' ? FIVE_HOURS : scope === 'week' ? WEEK : null
    addWindow(report, scope, { seconds, used: own(item, 'percentage'), reset: timestamp(own(item, 'nextResetTime')) })
  })
}

function commandCode (report, json) {
  const credits = own(json, 'credits')
  if (!validPart(report, credits)) return
  metric(report, 'month', 'remaining', amount(report, credits, 'monthlyCredits'))
  metric(report, 'month', 'total', amount(report, credits, 'monthlyCreditsGranted'))
  const limits = own(credits, 'windowLimits')
  if (!validPart(report, limits)) return
  for (const [name, group] of [['fiveHour', '5h'], ['weekly', '7d']]) {
    const part = own(limits, name)
    if (!validPart(report, part)) continue
    const cap = amount(report, part, 'cap')
    const used = amount(report, part, 'used')
    if (cap === null && used === null) continue
    if (cap !== null && used !== null) {
      if (own(part, 'exceeded') === true && used < cap) report.incomplete = true
      else metric(report, group, 'remaining', remaining(cap, used))
    }
    metric(report, group, 'used', used)
    metric(report, group, 'total', cap)
    metric(report, group, 'resetAt', timestamp(own(part, 'resetAt')), '')
  }
}

// now 是抓取时的 Unix 毫秒值。绝对重置时间优先，倒计时只在抓取时换算一次。
// null 表示交给其他协议，命中后即使没有有效数值也不能回退到旧的固定窗口。
export function windowReport (json, preset, url, now) {
  const kind = protocol(json, preset, url)
  if (!kind) return null
  const report = { windows: [], metrics: [] }
  if (!object(json)) return report
  if (isBusinessFailure(json) || (kind === 'minimax' && decimal(own(own(json, 'base_resp'), 'status_code')) !== 0)) {
    return { ...report, error: '接口返回业务错误，请检查账户状态或凭据' }
  }
  switch (kind) {
    case 'openai-codex': codex(report, json, now); break
    case 'opencode-go': openCode(report, json); break
    case 'minimax': miniMax(report, json, now); break
    case 'glm': glm(report, json); break
    case 'commandcode': commandCode(report, json); break
  }
  const windows = normalizeWindows(report.windows)
  const metrics = normalizeMetrics(report.metrics)
  if (windows.length < report.windows.length || metrics.length < report.metrics.length) report.incomplete = true
  return { ...report, windows, metrics }
}
