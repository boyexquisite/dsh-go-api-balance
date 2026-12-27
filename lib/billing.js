// 只有凭字段结构能确认的账务协议在这里处理。未知站点仍走通用识别。
// 结果只能是已登记的指标、有限的标志和可验证的换算参数，不能保留整份响应。
import { decimal, discoverMetrics, isBusinessFailure, normalizeMetrics, timestamp, unitOf } from './discovery.js'
import { unitFromStatus } from './relay-unit.js'
import { cloudWallet } from './cloud-wallets.js'
import { scaledMetrics } from './scaled.js'

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const has = (o, k) => plain(o) && Object.hasOwn(o, k)
const windows = new Set(['5h', '1d', '7d', '30d'])
const relayAccount = /\/api\/user\/self\/?$/i
const relayKey = /\/api\/usage\/token\/?$/i
const relayCurrencyKeys = ['currency', 'unit', 'currency_code', 'currencyCode', 'quotaDisplayType', 'quota_unit', 'quotaUnit']
const billingUsage = /\/(?:v1\/)?dashboard\/billing\/usage\/?$/i

function parts (url) {
  try {
    const endpoint = new URL(url)
    return { path: endpoint.pathname, host: endpoint.protocol === 'https:' && !endpoint.port ? endpoint.hostname : '' }
  } catch {
    return { path: '', host: '' }
  }
}

function siliconShape (data) {
  return plain(data) && has(data, 'totalBalance') && (has(data, 'chargeBalance') || has(data, 'balance'))
}

export function normalizeBillingEnvelope (json) {
  // SiliconFlow 的成功示例使用五位码。不得仅凭 20000 放过业务错误。
  if (plain(json) && (json.code === 20000 || json.code === '20000') &&
      json.status === true && siliconShape(json.data)) return { ...json, code: 200 }
  return json
}

// 确认表内单位和上层元数据兼容。有未知声明时不沿用平台默认币种。
function localCurrency (node, fallback = '') {
  let current
  if (['scale', 'multiplier', 'divisor', 'amount_scale', 'currency_scale'].some(
    key => has(node, key) && decimal(node[key]) !== 1)) return null
  for (const key of ['unit', 'currency', 'currency_code', 'currencyCode']) {
    if (!has(node, key) || node[key] == null) continue
    const candidate = unitOf(node[key])
    if (candidate === null || (current !== undefined && candidate !== current)) return null
    current = candidate
  }
  return current ?? fallback
}

function collector () {
  const rows = []
  const add = (key, raw, unit = '', group = '') => {
    if (unit === null || rows.length >= 48) return
    const value = key === 'expiresAt' || key === 'resetAt' ? timestamp(raw) : decimal(raw)
    if (value !== null) rows.push({ key, value, unit, group })
  }
  return { rows, add }
}

function supplement (rows, json, skip) {
  return [...rows, ...discoverMetrics(json).filter(row => !skip.includes(row.key))]
}

// 中转站的系统令牌和模型密钥不是同一层额度。只对确切的中转站路径和
// 结构请求同站公开单位，绝不将密钥、Cookie 或原地址的查询参数发给 /api/status。
function relayReport (root, data, path) {
  const key = data.object === 'token_usage' ||
    (relayKey.test(path) && (has(data, 'unlimited_quota') || has(data, 'total_available')))
  const account = has(data, 'quota') && !plain(data.quota) && (has(data, 'used_quota') || has(data, 'request_count'))
  const keys = ['quota_display_type', 'display_in_currency', 'quota_per_unit', 'display_type',
    'custom_currency_symbol', 'custom_currency_exchange_rate', 'usd_exchange_rate']
  const layers = [...new Set([data, root])].filter(o => [...keys, ...relayCurrencyKeys].some(k => has(o, k)))
  const inline = layers.some(o => keys.some(k => has(o, k)))
  const rawKey = has(data, 'remain_quota') && (has(data, 'unlimited_quota') || has(data, 'used_quota'))
  if (!key && !rawKey && !(account && (inline || relayAccount.test(path)))) return null
  const { rows, add } = collector()
  const unlimited = (key || rawKey) && data.unlimited_quota === true
  if (key || rawKey) {
    if (!unlimited) {
      add('remaining', key ? data.total_available : data.remain_quota, 'quota', 'key')
      add('total', data.total_granted, 'quota', 'key')
    }
    add('used', key ? data.total_used : data.used_quota, 'quota', 'key')
    add('expiresAt', data.expires_at ?? data.expired_time, '', 'key')
    if (plain(data.user_quota) && !isBusinessFailure(data.user_quota)) {
      add('remaining', data.user_quota.total_available, 'quota', 'account')
      add('used', data.user_quota.total_used, 'quota', 'account')
    }
  } else {
    add('remaining', data.quota, 'quota', 'account')
    add('used', data.used_quota, 'quota', 'account')
  }
  add('requests', data.request_count, 'calls')
  add('tokens', data.token_used, 'tokens')
  // 只补充独立指标，避免 token_usage 兼容字段把无限额度的零占位重新带回来。
  const extra = genericBilling(root)
  const ignored = new Set(['remaining', 'used', 'total', 'granted', 'quota', 'keyLimit', 'keyLimitRemaining'])
  if (key || rawKey) ignored.add('expiresAt')
  for (const row of extra.metrics) {
    if (!ignored.has(row.key) && row.unit !== 'quota' &&
        !rows.some(item => item.key === row.key && item.group === row.group && item.unit === row.unit)) rows.push(row)
  }
  return {
    metrics: normalizeMetrics(rows),
    incomplete: !!extra.incomplete || rows.length > 24,
    ...(unlimited ? { unlimitedKey: true } : {}),
    quotaUnit: layers.length === 1
      ? unitFromStatus(Object.fromEntries([...keys, ...relayCurrencyKeys].filter(k => has(layers[0], k)).map(k => [k, layers[0][k]])))
      : null,
    lookup: layers.length === 0 && (relayAccount.test(path) || relayKey.test(path)) && rows.some(row => row.unit === 'quota'),
  }
}

function gatewayUsage (data) {
  const { rows, add } = collector()
  let unlimitedPlan = false
  let incomplete = false
  const unit = localCurrency(data, 'USD')
  const limited = data.mode === 'quota_limited'
  if (limited) {
    const key = plain(data.quota) ? data.quota : {}
    const keyUnit = localCurrency(key, unit)
    add('keyLimitRemaining', key.remaining ?? data.remaining, keyUnit)
    add('used', key.used, keyUnit, 'key')
    add('keyLimit', key.limit, keyUnit)
    add('expiresAt', data.expires_at, '', 'key')
    const limits = Array.isArray(data.rate_limits) ? data.rate_limits : []
    const seen = new Set()
    for (const item of limits.slice(0, 24)) {
      if (!plain(item) || !windows.has(item.window) || seen.has(item.window) || isBusinessFailure(item)) continue
      seen.add(item.window)
      const code = localCurrency(item, unit)
      add('remaining', item.remaining, code, item.window)
      add('used', item.used, code, item.window)
      add('limit', item.limit, code, item.window)
      add('resetAt', item.reset_at, '', item.window)
    }
  } else if (plain(data.subscription)) {
    // Sub2API 未配置任何周期限额时用 -1 表示不限额。钱包的 -1 仍然是欠费。
    if (decimal(data.remaining) === -1) {
      const limits = ['daily', 'weekly', 'monthly'].map(key => data.subscription[key + '_limit_usd'])
      unlimitedPlan = limits.every(raw => raw == null || decimal(raw) === 0)
      if (!unlimitedPlan) incomplete = true
    } else add('remaining', data.remaining, unit)
    for (const [prefix, group] of [['daily', 'day'], ['weekly', 'week'], ['monthly', 'month']]) {
      add('used', data.subscription[prefix + '_usage_usd'], 'USD', group)
      if (!unlimitedPlan) add('limit', data.subscription[prefix + '_limit_usd'], 'USD', group)
    }
    add('expiresAt', data.subscription.expires_at)
  } else {
    add('balance', data.balance ?? data.remaining, unit)
    if (decimal(data.balance) !== null && decimal(data.remaining) !== decimal(data.balance)) {
      add('remaining', data.remaining, unit)
    }
  }
  // 今日与累计分列。不将标价与实际扣款相加，不采集模型名或套餐名。
  for (const field of ['requests', 'total_tokens', 'actual_cost', 'cost', 'input_tokens', 'output_tokens', 'cache_read_tokens']) {
    for (const group of ['today', 'total']) {
      const part = data.usage?.[group]
      if (!plain(part) || isBusinessFailure(part)) continue
      const name = { requests: 'requests', total_tokens: 'tokens', actual_cost: 'spent', cost: 'estimatedCost',
        input_tokens: 'inputTokens', output_tokens: 'outputTokens', cache_read_tokens: 'cachedTokens' }[field]
      if (field === 'cost' && decimal(part.actual_cost) === decimal(part.cost)) continue
      add(name, part[field], field === 'requests' ? 'calls' : field.endsWith('tokens') ? 'tokens' : localCurrency(part, unit), group)
    }
  }
  return { metrics: normalizeMetrics(rows), unlimitedPlan, incomplete: incomplete || rows.length > 24 }
}

function serviceCurrency (host, path) {
  if (/^\/v1\/user\/info\/?$/.test(path)) {
    if (host === 'api.siliconflow.cn') return 'CNY'
    if (['api.siliconflow.com', 'api.ap.siliconflow.com'].includes(host)) return 'USD'
  }
  if (/^\/v1\/users\/me\/balance\/?$/.test(path)) {
    if (host === 'api.moonshot.cn') return 'CNY'
    if (host === 'api.moonshot.ai') return 'USD'
  }
  if (host === 'openrouter.ai' && /^\/api\/v1\/(?:credits|auth\/key|key)\/?$/.test(path)) return 'USD'
  return ''
}

function wallet (json, data, { host, path }) {
  const { add, rows } = collector()
  const unit = localCurrency(data, localCurrency(json, serviceCurrency(host, path)))
  if (plain(data.account) && plain(data.key) && (has(data.account, 'plan_usage') || has(data.account, 'paygo_usage')) &&
      (has(data.key, 'usage') || has(data.key, 'limit'))) {
    // Tavily 的 key、套餐和按需计费是三个互相覆盖的统计范围。
    for (const [part, prefix, group] of [[data.key, '', 'key'], [data.account, 'plan_', 'plan'], [data.account, 'paygo_', 'paygo']]) {
      add('used', part[prefix + 'usage'], 'points', group)
      add('total', part[prefix + 'limit'], 'points', group)
    }
    return rows
  }
  if (Array.isArray(data.balance_infos) && data.balance_infos.some(row =>
    has(row, 'total_available') && (has(row, 'cash_balance') || has(row, 'credit_available')))) {
    const list = data.balance_infos
    for (const [i, wallet] of list.slice(0, 8).entries()) {
      if (!plain(wallet) || isBusinessFailure(wallet)) continue
      const currency = localCurrency(wallet, unit)
      const group = list.length > 1 ? 'item' + (i + 1) : ''
      const cash = decimal(wallet.cash_balance)
      const gift = decimal(wallet.gift_balance)
      if (cash !== null && gift !== null) add('walletTotal', cash + gift, currency, group)
      add('cash', cash, currency, group)
      add('gift', gift, currency, group)
      add('frozen', wallet.frozen_balance, currency, group)
      add('credit', wallet.credit_available, currency, group)
      add('creditLimit', wallet.credit_limit, currency, group)
      add('includingCredit', wallet.total_available, currency, group)
    }
    return supplement(rows, json, ['balance', 'cash', 'gift', 'frozen', 'credit', 'creditLimit', 'remaining', 'available'])
  }
  if (siliconShape(data)) {
    // 不能把 balance 和 totalBalance 当作同一个字段的别名互相抵消。
    add('walletTotal', data.totalBalance, unit)
    add('topped', data.chargeBalance, unit)
    // balance 单独列出。接口没说它一定是可提现现金或赠金。
    add('otherBalance', data.balance, unit)
    return supplement(rows, json, ['balance', 'topped', 'gift'])
  }
  if (has(data, 'total_credits') && has(data, 'total_usage')) {
    const total = decimal(data.total_credits)
    const usage = decimal(data.total_usage)
    // 该语义只由官方 credits 路由明确给出。其它同名字段可能混合金额和次数。
    if (host === 'openrouter.ai' && /^\/api\/v1\/credits\/?$/.test(path) &&
        total !== null && usage !== null && total >= 0 && usage >= 0) {
      add('remaining', total - usage, unit)
    }
    add('total', total, unit)
    add('used', usage, unit)
    return supplement(rows, json, ['total', 'used'])
  }
  if ((has(data, 'limit_remaining') && (has(data, 'usage') || has(data, 'limit'))) || plain(data.effective_budget)) {
    rows.push(...routerBudgetMetrics(data))
    add('keyLimitRemaining', data.limit_remaining, unit)
    add('todayCost', data.usage_daily, unit)
    add('monthCost', data.usage_monthly, unit)
    add('weekCost', data.usage_weekly, unit)
    add('cost', data.usage, unit, 'total')
    add('keyLimit', data.limit, unit)
    add('expiresAt', data.expires_at)
    return supplement(rows, json, ['keyLimitRemaining', 'limit', 'cost', 'todayCost', 'weekCost', 'monthCost', 'expiresAt'])
  }
  // LiteLLM 的 budget 是消费上限，spend 为已用，二者均不是账户余额。
  const info = plain(data.info) ? data.info : data
  if (has(info, 'max_budget') && has(info, 'spend') && !isBusinessFailure(info)) {
    const currency = localCurrency(info, unit)
    add('spent', info.spend, currency)
    add('budget', info.max_budget, currency)
    add('resetAt', info.budget_reset_at)
    add('expiresAt', info.expires)
    return supplement(rows, json, ['spent', 'budget', 'cost', 'resetAt', 'expiresAt'])
  }
  if (billingUsage.test(path) && has(data, 'total_usage')) {
    // 兼容账单的 total_usage 已按站点计价单位放大 100，并非 quota_per_unit 的原始配额。
    // 只在该接口的账单结构明确时处理，不能把普通 total_usage（如 token 数量）除 100。
    const n = decimal(data.total_usage)
    if (n !== null && data.object === 'list') add('cost', n / 100, unit)
    return supplement(rows, json, ['cost'])
  }
  if (serviceCurrency(host, path) && unit && !has(data, 'currency') && !has(data, 'unit')) {
    return discoverMetrics({ ...data, currency: unit })
  }
  return null
}

export function routerBudgetMetrics (data) {
  const { rows, add } = collector()
  if (!plain(data)) return rows
  const budget = data.effective_budget
  if (plain(budget) && !isBusinessFailure(budget)) {
    // 相同的 Key 限额不用在生效预算再列一次，但仍须保留实际的重置时间。
    const repeated = ['key_limit', 'api_key'].includes(budget.scope) &&
      decimal(budget.remaining_usd) === decimal(data.limit_remaining) &&
      decimal(budget.limit_usd) === decimal(data.limit)
    if (!repeated) {
      add('remaining', budget.remaining_usd, 'USD', 'effective')
      add('total', budget.limit_usd, 'USD', 'effective')
      add('spent', budget.spend_usd, 'USD', 'effective')
    }
    add('resetAt', budget.resets_at, '', 'effective')
  }
  for (const [key, name] of [['byok_usage', 'cost'], ['byok_usage_daily', 'todayCost'],
    ['byok_usage_weekly', 'weekCost'], ['byok_usage_monthly', 'monthCost']]) {
    add(name, data[key], 'USD', 'byok')
  }
  return rows
}

// One API 旧版 Go 结构直接导出大驼峰字段。混合站点同时返回两个别名时逐项核对。
const dashboardAliases = {
  prompt_tokens: 'PromptTokens', completion_tokens: 'CompletionTokens', request_count: 'RequestCount',
  token_used: 'TokenUsed', count: 'Count', quota: 'Quota',
  cache_read_tokens: 'CacheReadTokens', cache_creation_tokens: 'CacheCreationTokens',
}

export function relayDashboard (data, path) {
  if (!Array.isArray(data) || !data.length ||
       !/\/api\/(?:data\/self|user\/dashboard)\/?$/i.test(path)) return null
  if (data.length > 5000) return { metrics: [], incomplete: true }
  const { rows, add } = collector()
  let incomplete = false
  const sum = (fields, key, unit) => {
    if (!data.some(item => fields.some(field => has(item, field) || has(item, dashboardAliases[field])))) return
    let total = 0
    for (const item of data) {
      for (const field of fields) {
        const alias = dashboardAliases[field]
        const n = decimal(has(item, field) ? item[field] : item?.[alias])
        if ((has(item, alias) && decimal(item[alias]) !== n) || !Number.isSafeInteger(n) ||
            n < 0 || !Number.isSafeInteger(total + n) || isBusinessFailure(item)) {
          incomplete = true
          return
        }
        total += n
      }
    }
    add(key, total, unit)
  }
  if (/\/api\/data\/self\/?$/i.test(path)) {
    sum(['token_used'], 'tokens', 'tokens')
    sum(['count'], 'requests', 'calls')
    sum(['cache_read_tokens'], 'cachedTokens', 'tokens')
    sum(['cache_creation_tokens'], 'cacheWriteTokens', 'tokens')
  } else {
    sum(['prompt_tokens', 'completion_tokens'], 'tokens', 'tokens')
    sum(['request_count'], 'requests', 'calls')
  }
  sum(['quota'], 'used', 'quota')
  return { metrics: rows, lookup: rows.some(row => row.unit === 'quota'), incomplete }
}

function relaySubscriptions (data, path, now) {
  if (!/\/api\/subscription\/self\/?$/i.test(path) || !Array.isArray(data.subscriptions)) return null
  const { rows, add } = collector()
  const items = data.subscriptions
  let incomplete = items.length > 24
  for (const [i, item] of items.slice(0, 24).entries()) {
    const sub = item?.subscription
    if (!plain(sub) || isBusinessFailure(sub)) {
      incomplete = true
      continue
    }
    if (sub.disabled === true || sub.expired === true ||
        ['pending', 'expired', 'disabled', 'cancelled', 'canceled', 'inactive', 'void'].includes(sub.status)) continue
    const start = sub.start_time == null || decimal(sub.start_time) === 0 ? 0 : timestamp(sub.start_time)
    const end = timestamp(sub.end_time)
    if (start === null || end === null || end <= start || (sub.status != null && sub.status !== 'active')) {
      incomplete = true
      continue
    }
    if (start * 1000 > now || end * 1000 <= now) continue
    const group = items.length === 1 ? 'plan' : 'item' + (i + 1)
    const total = decimal(sub.amount_total)
    const used = decimal(sub.amount_used)
    if (!Number.isSafeInteger(total) || total < 0) {
      incomplete = true
      continue
    }
    const validUsed = Number.isSafeInteger(used) && used >= 0
    if (total === 0) rows.push({ key: 'unlimitedAllowance', group, unit: '', value: true })
    else {
      if (validUsed) add('remaining', total - used, 'quota', group)
      add('total', total, 'quota', group)
    }
    if (validUsed) add('used', used, 'quota', group)
    else if (sub.amount_used != null) incomplete = true
    const reset = timestamp(sub.next_reset_time)
    if (reset !== null && reset <= end) add('resetAt', reset, '', group)
    add('expiresAt', end, '', group)
  }
  incomplete ||= rows.length > 24
  return { metrics: normalizeMetrics(rows), incomplete, empty: !rows.length && !incomplete,
    lookup: rows.some(row => row.unit === 'quota') && !relayCurrencyKeys.some(k => has(data, k)) }
}

/**
 * @returns {{ metrics: Array<object>, lookup?: boolean, incomplete?: boolean, empty?: boolean, unlimitedKey?: boolean, unlimitedPlan?: boolean,
 *   quotaUnit?: {divisor: number, multiplier: number, symbol: string, decimals: number} | null }}
 */
export function automaticBilling (json, url, paths = [], now = Date.now()) {
  if (paths.some(p => typeof p === 'string' && p.trim())) return { metrics: discoverMetrics(json, paths) }
  const cloud = cloudWallet(json)
  if (cloud) return cloud
  const endpoint = parts(url)
  const data = plain(json) && (plain(json.data) || Array.isArray(json.data)) ? json.data : json
  const dashboard = relayDashboard(data, endpoint.path)
  if (dashboard) return dashboard
  if (!plain(data)) return genericBilling(json)
  const subscriptions = relaySubscriptions(data, endpoint.path, now)
  if (subscriptions) return subscriptions
  const relay = relayReport(json, data, endpoint.path)
  if (relay) return relay
  const gateway = (data.mode === 'quota_limited' && (plain(data.quota) || Array.isArray(data.rate_limits))) ||
    (data.mode === 'unrestricted' && (has(data, 'balance') || plain(data.subscription) || has(data, 'remaining')))
  if (gateway) return gatewayUsage(data)
  const rows = wallet(json, data, endpoint)
  if (rows === null) return genericBilling(json)
  const metrics = normalizeMetrics(rows)
  return { metrics, ...(rows.length > 24 ? { incomplete: true } : {}) }
}

function genericBilling (json) {
  const scaled = scaledMetrics(json)
  const regular = discoverMetrics(json)
  const rows = [...scaled.metrics, ...regular]
  const metrics = normalizeMetrics(rows)
  const count = new Set(rows.map(row => [row.key, row.unit, row.group].join('/'))).size
  return { metrics, ...(scaled.incomplete || count > metrics.length ? { incomplete: true } : {}) }
}

// 排除已由专用协议解析的字段。其余同包的钱包、Token 和费用仍要送给统一识别器。
export function outsideWindows (json) {
  if (!plain(json)) return json
  const other = { ...json }
  for (const field of ['rate_limit', 'additional_rate_limits', 'spend_control', 'model_remains', 'limits']) delete other[field]
  if (plain(other.credits) && ['has_credits', 'unlimited', 'monthlyCredits', 'monthlyCreditsGranted', 'windowLimits', 'balance'].some(
    key => has(other.credits, key))) delete other.credits
  if (plain(other.usage)) {
    other.usage = { ...other.usage }
    for (const key of ['rolling', 'weekly', 'monthly']) {
      if (has(other.usage[key], 'percent') || has(other.usage[key], 'resetsAt')) delete other.usage[key]
    }
  }
  if (plain(other.data) && Array.isArray(other.data.limits)) {
    other.data = { ...other.data }
    delete other.data.limits
  }
  return other
}
