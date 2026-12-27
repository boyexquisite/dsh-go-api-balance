// 取数层：构造请求、处理鉴权/超时/取消、解析余额。
import { evalExpression, getByPath, headerNameOf, isExpression, pickNumber } from './extract.js'
import { normalizeDecimals, sanitizeLabel, symbolForCurrency } from './format.js'
import { HTTPS_ONLY_MESSAGE, isSafeUrl } from './url.js'
import { decimal, isBusinessFailure, normalizeMetrics, timestamp } from './discovery.js'
import { automaticBilling, normalizeBillingEnvelope, outsideWindows, relayDashboard, routerBudgetMetrics } from './billing.js'
import { unitFromStatus } from './relay-unit.js'
import { automaticAuth, organizationEndpoint } from './billing-endpoints.js'
import { organizationReport } from './organization.js'
import { windowReport } from './windows.js'
import { rateMetrics } from './rate-headers.js'
import { ACE_APPLICATIONS_URL, ACE_LEGACY_URL, ACE_USAGE_URL, OPENCODE_LEGACY_URL, OPENCODE_USAGE_URL } from './presets.js'

const MAX_BODY = 256 * 1024
const MAX_TEXT_VALUE = 200
const MAX_CURRENCY_CHARS = 16
const MAX_USAGE_ROWS = 5000
// 可选的 /api/status 货币识别最多花这么久，避免把余额请求的共享预算吃光。
const UNIT_BUDGET_MS = 1500
const DEFAULT_TIMEOUT_MS = 12000
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'

// 远端返回的字符串要收口：货币代码/符号、text/date 明细都只留短文本，避免撑大视图和缓存。
function clipText (value, max) {
  return sanitizeLabel(value, max)
}

class QueryError extends Error {}

function validTimeout (value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function httpError (status) {
  if (status === 401) return '密钥或令牌无效'
  if (status === 403) return '没有权限访问这个接口'
  if (status === 404) return '接口不存在，检查地址'
  if (status === 429) return '请求太频繁，稍后再试'
  if (status >= 500 && status <= 599) return `对方服务出错（HTTP ${status}）`
  return `接口返回异常（HTTP ${status}）`
}

function errorMessage (error) {
  if (error instanceof QueryError) return error.message
  if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) return '已取消'
  return '查询失败，稍后再试'
}

function emptyResult (provider, error, fetchedAt) {
  const symbol = provider && typeof provider.symbol === 'string' ? provider.symbol : ''
  return {
    id: provider && provider.id !== undefined && provider.id !== null ? String(provider.id) : '',
    ok: false,
    balance: null,
    currency: symbol,
    symbol,
    decimals: normalizeDecimals(provider ? provider.decimals : undefined),
    details: [],
    usage: [],
    extra: [],
    unit: null,
    error,
    fetchedAt,
  }
}

function reportResult (provider, fetchedAt, report, extra = {}) {
  return {
    ...emptyResult(provider, null, fetchedAt), ok: true, currency: '', symbol: '',
    metrics: normalizeMetrics(report.metrics),
    ...(report.incomplete ? { partial: ['metrics'] } : {}),
    ...extra,
  }
}

function parseHeadersText (text) {
  if (typeof text !== 'string' || text.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const headers = {}
  for (const [name, value] of Object.entries(parsed)) {
    if (name.trim() === '') continue
    headers[name] = typeof value === 'string' ? value : String(value)
  }
  return headers
}

function headerName (value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function hasHeader (headers, name) {
  const target = name.toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === target)
}

function setHeader (headers, name, value) {
  const target = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) delete headers[key]
  }
  headers[name] = value
}

function appendQuery (url, name, value) {
  try {
    const target = new URL(url)
    target.searchParams.set(name, value)
    return target.toString()
  } catch {
    const separator = url.includes('?') ? '&' : '?'
    return `${url}${separator}${encodeURIComponent(name)}=${encodeURIComponent(value)}`
  }
}

function buildRequest (provider, token, overrides = {}) {
  const headers = parseHeadersText(provider.headersText)
  const secret = typeof provider.secret === 'string' ? provider.secret : ''
  let url = typeof overrides.url === 'string'
    ? overrides.url
    : (typeof provider.url === 'string' ? provider.url : '')
  const authType = typeof provider.authType === 'string' ? provider.authType : 'bearer'

  switch (authType) {
    case 'header':
      setHeader(headers, headerName(provider.secretHeader, 'X-API-Key'), secret)
      break
    case 'query':
      url = appendQuery(url, headerName(provider.secretParam, 'key'), secret)
      break
    case 'cookie':
      setHeader(headers, 'Cookie', secret)
      break
    case 'basic': {
      const username = typeof provider.username === 'string' ? provider.username : ''
      const encoded = Buffer.from(`${username}:${secret}`, 'utf8').toString('base64')
      setHeader(headers, 'Authorization', `Basic ${encoded}`)
      break
    }
    case 'login': {
      const prefix = typeof provider.tokenPrefix === 'string' ? provider.tokenPrefix : 'Bearer '
      const value = `${prefix}${token === null || token === undefined ? '' : token}`
      setHeader(headers, headerName(provider.tokenHeader, 'Authorization'), value)
      break
    }
    case 'bearer':
    default:
      setHeader(headers, 'Authorization', `Bearer ${secret}`)
      break
  }

  if (!hasHeader(headers, 'accept')) setHeader(headers, 'Accept', 'application/json')

  const method = overrides.method === 'POST' || (overrides.method === undefined && provider.method === 'POST')
    ? 'POST'
    : 'GET'
  const init = { method, headers }
  const bodyText = typeof overrides.bodyText === 'string'
    ? overrides.bodyText
    : (typeof provider.bodyText === 'string' ? provider.bodyText : '')
  if (method === 'POST' && bodyText.trim() !== '') {
    init.body = bodyText
    if (!hasHeader(headers, 'content-type')) setHeader(headers, 'Content-Type', 'application/json')
  }
  return { url, init }
}

function pickCurrency (json, provider, symbol) {
  const currencyPath = typeof provider.currencyPath === 'string' ? provider.currencyPath : ''
  if (currencyPath === '') return symbol
  const value = getByPath(json, currencyPath)
  if (provider.preset === 'auto') {
    return symbolForCurrency(value) ? value.trim().toUpperCase() : symbol
  }
  return typeof value === 'string' ? clipText(value, MAX_CURRENCY_CHARS) : symbol
}

function needsAggregate (fieldPath) {
  return typeof fieldPath === 'string' && (isExpression(fieldPath) || fieldPath.includes('[]'))
}

function readFieldValue (json, fieldPath) {
  if (typeof fieldPath !== 'string' || fieldPath.trim() === '') return null
  if (needsAggregate(fieldPath)) return evalExpression(json, fieldPath)
  const raw = getByPath(json, fieldPath)
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'number') return raw
  if (typeof raw === 'string') return clipText(raw, MAX_TEXT_VALUE)
  return null
}

function pickDetails (json, provider) {
  const source = Array.isArray(provider.detailPaths) ? provider.detailPaths.slice(0, 6) : []
  return source.map((row) => {
    const label = row && typeof row.label === 'string' ? row.label : ''
    const detailPath = row && typeof row.path === 'string' ? row.path : ''
    const raw = readFieldValue(json, detailPath)
    // 自动模板手工补充的字段也只保留可展示的数字，避免把路径指错时的 token、邮箱等放入缓存。
    const value = provider.preset === 'auto' ? decimal(raw) : raw
    const item = { label, value }
    const kind = row && typeof row.kind === 'string' ? row.kind : 'money'
    if (kind !== 'money') item.kind = kind
    return item
  })
}

// 结构化结果只携带可显示的金额和固定代号。远端原始记录、账户标识、凭据摘要不写缓存。
function readWallets (json, preset, partial) {
  const list = json?.balance_infos
  if (json?.is_available === false && (list == null || (Array.isArray(list) && list.length === 0))) return []
  if (!Array.isArray(list)) throw new QueryError('没有返回钱包明细')
  const wallets = []
  for (const row of list) {
    if (wallets.length >= 8) {
      partial.add('wallets')
      break
    }
    const currency = typeof row?.currency === 'string' ? row.currency.trim().toUpperCase() : ''
    if (currency !== 'CNY' && currency !== 'USD') {
      partial.add('wallets')
      continue
    }
    const cash = decimal(row.cash_balance)
    const gift = decimal(row.gift_balance)
    // MiMo 的 total_available 含授信，只有现金和赠金齐全时才给本金合计。
    const balance = preset === 'deepseek'
      ? decimal(row.total_balance)
      : (cash === null || gift === null ? null : decimal(cash + gift))
    if (balance === null) partial.add('wallets')
    const details = preset === 'deepseek'
      ? { topped: decimal(row.topped_up_balance), gift: decimal(row.granted_balance) }
      : { cash, gift, frozen: decimal(row.frozen_balance), credit: decimal(row.credit_available),
          creditLimit: decimal(row.credit_limit), includingCredit: decimal(row.total_available) }
    const wallet = { currency, balance }
    for (const [key, value] of Object.entries(details)) {
      if (value !== null) wallet[key] = value
    }
    // 不猜总金额，但保留实际给出的充值、赠送、现金等分项。
    if (balance === null && Object.values(details).every((value) => value === null)) continue
    wallets.push(wallet)
  }
  if (!wallets.length && json?.is_available !== false) throw new QueryError('没有可确认金额和币种的钱包')
  return wallets
}

function walletDetails (provider, wallet) {
  if (!wallet) return []
  return pickDetails({ balance_infos: [{
    total_balance: wallet.balance, currency: wallet.currency, topped_up_balance: wallet.topped,
    cash_balance: wallet.cash, granted_balance: wallet.gift, gift_balance: wallet.gift,
    frozen_balance: wallet.frozen, credit_available: wallet.credit,
  }] }, provider)
}

function aceUnit (unit) {
  if (typeof unit !== 'string') return ''
  const name = unit.trim().toLowerCase()
  if (['credit', 'credits', 'point', 'points', '积分'].includes(name)) return 'points'
  if (['call', 'calls', 'request', 'requests', '次'].includes(name)) return 'calls'
  if (['token', 'tokens'].includes(name)) return 'tokens'
  return ''
}

// null/缺省表示未给截止时间；出现无法识别的非空时间时，不把它当永久有效。
function deadlineSeconds (raw) {
  return raw == null || decimal(raw) === 0 ? Infinity : timestamp(raw)
}

function applicationUuid (value) {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
    ? value.toLowerCase() : ''
}

function officialApplicationList (provider) {
  return provider.preset === 'acedata' && (provider.url === ACE_LEGACY_URL || provider.url === ACE_APPLICATIONS_URL)
}

function readApplications (json, now, partial) {
  if (!Array.isArray(json?.items)) throw new QueryError('没有返回应用列表')
  const applications = []
  const count = decimal(json.count)
  if (count !== json.items.length) partial.add('applications')
  const ids = new Set()
  let owner = ''
  for (const row of json.items) {
    if (applications.length >= 24) {
      partial.add('applications')
      break
    }
    const status = typeof row?.status === 'string' ? row.status.trim().toLowerCase() : ''
    if (row?.disabled === true || row?.expired === true || row?.enabled === false ||
        row?.type === 'Period' || ['disabled', 'expired', 'inactive'].includes(status)) continue
    const expires = deadlineSeconds(row?.expired_at ?? row?.expires_at)
    if (expires !== null && expires * 1000 <= now) continue
    const id = applicationUuid(row?.id)
    const user = applicationUuid(row?.user_id)
    if (user && owner && user !== owner) throw new QueryError('应用分属不同账户，请核对查询范围')
    if (user) owner = user
    const remaining = decimal(row?.remaining_amount)
    if (expires === null || remaining === null || (row?.type != null && row.type !== 'Usage') ||
        (row?.user_id != null && !user) || ids.has(id) ||
        (row?.disabled != null && row.disabled !== false) || (row?.expired != null && row.expired !== false)) {
      partial.add('applications')
      continue
    }
    // 通用应用的 service 可以是 null。保留接口明确返回的范围和原值，
    // 没有 service.unit 时不补积分、币种或换算系数。
    const global = row.scope === 'Global' && row.service == null
    const unit = aceUnit(row.service?.unit)
    const used = decimal(row.used_amount)
    if (!unit && !global) partial.add('unit')
    applications.push({
      unit, remaining, ...(global ? { global: true } : {}),
      ...(used !== null && used >= 0 ? { used } : {}),
    })
    if (id) ids.add(id)
  }
  // 多个应用即使单位相同，也可能分属专用额度和共享池，不能默认相加。
  const single = applications.length === 1 && !partial.has('applications') ? applications[0] : null
  // ID 仅给同站的聚合查询收窄范围，绝不交给视图或缓存。
  return { applications, single, ids }
}

function applicationDetails (provider, ace, partial) {
  const rows = []
  const fields = Array.isArray(provider.detailPaths) ? provider.detailPaths.slice(0, 6) : []
  for (const field of fields) {
    if (field?.path === 'count' && !partial.has('applications')) {
      rows.push({ label: '应用数', kind: 'count', value: ace.applications.length })
    } else if (field?.path === 'items[].used_amount' && ace.single?.used !== undefined) {
      rows.push({ label: field.label, value: ace.single.used })
    }
  }
  return rows
}

const DAY_MS = 86400000
const SHANGHAI_OFFSET = 8 * 3600000
function shanghaiWeekStart (now) {
  return (Math.floor((now + SHANGHAI_OFFSET) / DAY_MS) - 6) * DAY_MS - SHANGHAI_OFFSET
}

// 聚合接口按日期、API 分行。缺任何一天都不补零，只有七天齐全且合计对得上才画趋势。
function aceDailySpend (json, now) {
  const total = decimal(json?.total)
  if (total === null || total < 0 || !Array.isArray(json.items) || json.items.length > MAX_USAGE_ROWS) return null
  const first = shanghaiWeekStart(now) + SHANGHAI_OFFSET
  const days = new Map()
  const groups = new Set()
  for (let i = 0; i < 7; i++) days.set(new Date(first + i * DAY_MS).toISOString().slice(0, 10), null)
  for (const row of json.items) {
    const value = decimal(row?.amount)
    if (value === null || value < 0 || !days.has(row.date)) return null
    if (row.api_id != null && typeof row.api_id !== 'string' && !Number.isSafeInteger(row.api_id)) return null
    const group = row.date + '/' + (row.api_id ?? '')
    if (groups.has(group)) return null
    groups.add(group)
    const sum = (days.get(row.date) ?? 0) + value
    if (!Number.isFinite(sum)) return null
    days.set(row.date, sum)
  }
  const values = [...days.values()]
  if (values.includes(null)) return null
  const sum = values.reduce((a, b) => a + b, 0)
  return Math.abs(sum - total) <= Math.max(sum, total) * 1e-10 ? values : null
}

// new-api 的套餐额度用 0 表示无限制（文档口径），减法算式会得出负数。
// 2026-11-28（审查 P2-1）：必须用严格数字判断——Number(null)/Number('')/Number(false)
// 都是 0，字段缺失或空值会被当成「无限制」，反而把真额度藏起来。
// 2026-11-28（复审 P2-6）：只有**所有**能读到的订阅额度都是 0 才算整体无限制。
// 原来「任一为 0 即无限」，一个历史/已过期的 0 额度套餐会把还有 10000 的套餐盖成
// 「无限制」，用户会一直用到被停服。
function hasUnlimitedSubscription (json) {
  const list = getByPath(json, 'data.subscriptions')
  if (!Array.isArray(list)) return false
  let seenZero = false
  for (const row of list) {
    const sub = row && typeof row === 'object' ? row.subscription : null
    if (!sub || typeof sub !== 'object') continue
    const total = pickNumber(sub.amount_total)
    if (total === null) continue
    if (total !== 0) return false
    seenZero = true
  }
  return seenZero
}

function pickExtra (json, provider) {
  const source = Array.isArray(provider.extraFields) ? provider.extraFields.slice(0, 4) : []
  const rows = []
  for (const row of source) {
    const label = row && typeof row.label === 'string' ? row.label : ''
    const fieldPath = row && typeof row.path === 'string' ? row.path : ''
    if (label === '') continue
    const kind = row && typeof row.kind === 'string' ? row.kind : 'money'
    if (row && row.zeroIsUnlimited === true && hasUnlimitedSubscription(json)) {
      rows.push({ label, value: '无限制', kind: 'text' })
      continue
    }
    let value
    if (kind === 'text' || kind === 'date' || kind === 'datetime') {
      // text/date/datetime 只取普通路径，允许字符串/数字；对象、数组这类结构不收。
      // 2026-11-28（审查 P2-3）：datetime 之前漏在这一支外面，被当成数值表达式解析，
      // RFC3339 字符串取不到数就被静默丢弃，重置时间整行消失。
      const raw = getByPath(json, fieldPath)
      if (typeof raw === 'number') value = raw
      else if (typeof raw === 'string') value = clipText(raw, MAX_TEXT_VALUE)
      else continue
    } else {
      value = evalExpression(json, fieldPath)
    }
    if (value === null || value === undefined || value === '') continue
    rows.push({ label, value, kind })
  }
  return rows
}

function subscriptionExtra (json, provider, now, partial) {
  const subscriptions = json?.data?.subscriptions
  if (!Array.isArray(subscriptions)) {
    if (subscriptions != null) partial.add('extra')
    return []
  }
  const limited = []
  const unlimited = []
  for (const row of subscriptions) {
    const sub = row?.subscription
    if (sub?.disabled === true || sub?.expired === true) continue
    const status = typeof sub?.status === 'string' ? sub.status.trim().toLowerCase() : ''
    if (['expired', 'cancelled', 'canceled', 'disabled', 'inactive', 'void', 'pending'].includes(status)) continue
    const end = deadlineSeconds(sub?.end_time)
    const start = sub?.start_time == null || decimal(sub.start_time) === 0 ? 0 : timestamp(sub.start_time)
    if ((end !== null && end * 1000 <= now) || (start !== null && start * 1000 > now)) continue
    const total = decimal(sub?.amount_total)
    if (total === null || total < 0 || end === null || start === null ||
        (sub.status != null && status !== 'active')) {
      // 统计范围都无法判断时，不能把其余套餐的小计冒充完整余额。
      partial.add('extra')
      return []
    }
    const used = decimal(sub.amount_used)
    const list = total === 0 ? unlimited : limited
    list.push({ ...row, subscription: {
      ...sub, amount_total: total,
      amount_used: used !== null && used >= 0 ? used : null,
      end_time: Number.isFinite(end) ? end : null,
    } })
  }
  // 无限套餐的已用量不能抵扣限额套餐，且到期日应和显示的额度对应。
  const active = limited.length ? limited : unlimited
  active.sort((a, b) => (a.subscription.end_time ?? Infinity) - (b.subscription.end_time ?? Infinity))
  const fields = provider.extraFields.filter((field) => limited.length || field?.zeroIsUnlimited ||
    (typeof field?.path === 'string' && !field.path.includes('subscription.amount_total')))
  const result = pickExtra({ ...json, data: { ...json.data, subscriptions: active } },
    { ...provider, extraFields: fields })
  if (limited.length && unlimited.length) {
    for (const item of result) {
      if (item.label.startsWith('订阅')) item.label = '限额套餐' + item.label.slice(2)
    }
    result.splice(1, 0, { label: '不限量套餐', value: unlimited.length, kind: 'count' })
  }
  return result
}

function timestampOf (now) {
  const value = typeof now === 'function' ? now() : now instanceof Date ? now.getTime() : Number(now)
  return Number.isFinite(value) ? value : Date.now()
}

function localMidnight (at) {
  const day = new Date(at)
  day.setHours(0, 0, 0, 0)
  return day.getTime()
}

function localMonthStart (at) {
  const month = new Date(at)
  month.setDate(1)
  month.setHours(0, 0, 0, 0)
  return month.getTime()
}

function isoUtc (at) {
  return new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

// URL 占位符：{now}/{today}/{7d}/{month_start} 为本地时区 epoch 秒；
// {now_iso}/{today_iso}/{7d_iso}/{month_start_iso} 为 RFC3339 UTC。
// *_utc_iso 系列按 UTC 切边界：日桶按 UTC 对齐、且只返回结束时间早于 ending_at 的桶，
// 用「本地月初转 UTC」会错位（UTC+8 下是上月末 16:00），当日未完成的桶也不在结果里。
// 占位符只在真正出现时才计算：模板里通常只有 2 个占位符，没必要算满 10 个值。
// 一次正则替换（原来是 10 趟 replace），替换值里不含 { }，互不干扰。
const TEMPLATE_TOKEN_RE = /\{(today_utc_iso|month_start_utc_iso|now_iso|today_iso|7d_iso|month_start_iso|now|today|7d|month_start)\}/g

function resolveUrlTemplate (template, now) {
  const text = typeof template === 'string' ? template : ''
  if (text === '') return ''
  const at = timestampOf(now)
  // 懒算：同一轮里多个占位符共用一份边界值，算过就不重复算。
  const values = new Map()
  const valueOf = (token) => {
    const cached = values.get(token)
    if (cached !== undefined) return cached
    const day = new Date(at)
    const seconds = (ms) => String(Math.floor(ms / 1000))
    let value
    switch (token) {
      case 'now': value = seconds(at); break
      case 'today': value = seconds(localMidnight(at)); break
      case '7d': value = seconds(at - 7 * 86400 * 1000); break
      case 'month_start': value = seconds(localMonthStart(at)); break
      case 'now_iso': value = isoUtc(at); break
      case 'today_iso': value = isoUtc(localMidnight(at)); break
      case '7d_iso': value = isoUtc(at - 7 * 86400 * 1000); break
      case 'month_start_iso': value = isoUtc(localMonthStart(at)); break
      case 'today_utc_iso':
        value = isoUtc(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate())); break
      default:
        value = isoUtc(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1)); break
    }
    values.set(token, value)
    return value
  }
  return text.replace(TEMPLATE_TOKEN_RE, (match, token) => valueOf(token))
}

export function resolveUsageUrl (provider, now) {
  const template = provider && typeof provider.usageUrl === 'string' ? provider.usageUrl.trim() : ''
  return resolveUrlTemplate(template, now)
}

function usageRows (json, arrayPath) {
  const value = getByPath(json, arrayPath)
  // 数组太大时不截断求和（避免财务数据静默少算），直接放弃这次用量解析。
  if (Array.isArray(value)) return value.length > MAX_USAGE_ROWS ? null : value
  if (value !== null && value !== undefined && typeof value === 'object') return [value]
  return null
}

// usageArrayPath 为空时的旧版「自动取数组」兜底：顶层数组 → data 数组 → 第一个数组。
// v1.9 起空路径优先把字段当整份 JSON 的表达式（支持 data[].x）；两者都兼容。
function autoUsageRows (json) {
  if (Array.isArray(json)) return json.length > MAX_USAGE_ROWS ? null : json
  if (!json || typeof json !== 'object') return null
  if (Array.isArray(json.data)) return json.data.length > MAX_USAGE_ROWS ? null : json.data
  for (const value of Object.values(json)) {
    if (Array.isArray(value)) return value.length > MAX_USAGE_ROWS ? null : value
  }
  return null
}

// 逐行求和：任何一行取不到数，整笔就按未知返回（2026-11-28 审查 P1-5）。
// 原来跳过取不到的行求和，把 [{token_used:100,count:2},{count:3}] 的 Token 显示成 100，
// 相当于把漏算的数字当成完整合计。空数组仍然返回 null（没有数据 ≠ 0）。
function sumRowsByPath (rows, fieldPath) {
  if (!Array.isArray(rows) || rows.length === 0) return null
  let sum = 0
  for (const row of rows) {
    const number = evalExpression(row, fieldPath)
    if (number === null) return null
    sum += number
  }
  return Number.isFinite(sum) ? sum : null
}

function parseUsageFromJson (json, provider) {
  const fields = Array.isArray(provider.usageFields) ? provider.usageFields.slice(0, 4) : []
  if (fields.length === 0) return []
  const arrayPath = typeof provider.usageArrayPath === 'string' ? provider.usageArrayPath.trim() : ''
  const rows = arrayPath === '' ? null : usageRows(json, arrayPath)
  // 配了数组路径却取不到数组（路径写错/数组过大）：整块不可解析，按「没有用量」处理。
  // 单个字段取不到数时缓存保留 value=null，展示层跳过该项。
  if (arrayPath !== '' && rows === null) return []
  const usage = []
  for (const field of fields) {
    const label = field && typeof field.label === 'string' ? field.label : ''
    const fieldPath = field && typeof field.path === 'string' ? field.path : ''
    if (label === '' || fieldPath === '') continue
    let value = null
    if (rows === null) {
      // usageArrayPath 为空：先对整份 JSON 求表达式（支持 [] 通配与 + / -）。
      value = evalExpression(json, fieldPath)
      // 普通路径取不到时，回退到旧版「自动找数组再逐项求和」，兼容 v1.1 配置。
      if (value === null && !needsAggregate(fieldPath)) {
        const autoRows = autoUsageRows(json)
        if (autoRows !== null && autoRows.length > 0) value = sumRowsByPath(autoRows, fieldPath)
      }
    } else {
      value = sumRowsByPath(rows, fieldPath)
    }
    // 精度元数据跟着数值一起走：kind=amount 的 6.74 不能在展示层按整数变成 7。
    const item = { label, value }
    if (field.kind === 'count' || field.kind === 'amount' || field.kind === 'percent') item.kind = field.kind
    if (Number.isInteger(field.decimals)) item.decimals = field.decimals
    usage.push(item)
  }
  return usage
}

function mapFetchError (error, { timedOut, canceled, signal }) {
  if (timedOut) return new QueryError('请求超时')
  if (canceled || (signal && signal.aborted)) return new QueryError('已取消')
  if (error && (error.name === 'AbortError' || error.name === 'TimeoutError' || error.code === 'ABORT_ERR')) {
    return new QueryError('请求超时')
  }
  // fetch 对非法 header 名/值抛 TypeError；报「连不上接口」会让人误查网络。
  if (error && typeof error.message === 'string' && /invalid header|ByteString/i.test(error.message)) {
    return new QueryError('请求头或令牌格式不合法，检查自定义请求头')
  }
  return new QueryError('连不上接口，检查地址或网络')
}

// 这一组（readOnce / raceSignal / fetchWithAbort / awaitWithCallerSignal）看着像同一个
// 「Promise 跟 signal 竞速」套四遍，但四份都**不能合并**：骨架相同（done 闸 + finish +
// 摘监听 + 已中止时短路），差别全在历史修复点各自的语义上——
//
//   | 适配器 | 竞速对象 | 已中止时 | 中止副作用 | 取消错误 | 额外清理 |
//   |---|---|---|---|---|---|
//   | readOnce | reader.read() 单次 | 先 cancel(reader) 再 reject | 取消 reader | Error('aborted') | 每次读取单独挂/摘监听（见下方 68 MiB 事故） |
//   | raceSignal | response.text() | 直接 reject | 无 | 已取消 | — |
//   | fetchWithAbort | fetch() | 先排「迟到响应丢弃 body」再 reject | 丢弃 body | 已取消 | 迟到 resolve 分支也要丢 body |
//   | awaitWithCallerSignal | 共享登录 Promise | reject，共享任务继续跑 | 无 | 已取消 / 请求超时 | 自己的 timer；无 signal 但有预算时也要包一层 |
//
// 合并成一个带 3 个钩子的通用函数在行为上写得等价，但会把三条独立的修复（P1-4 fetch
// 永不 settle、68 MiB 监听累积、共享登录不能被单个等待者取消）压进同一组参数，往后
// 谁改动其中一条都要重新推理另外两条。所以保留四份，语义各自被 query/header-balance/
// r1-r3 的用例钉住；差异见上表。

// 响应体按字节上限读取：流式读到超限立刻取消，避免 gzip 炸弹把宿主内存撑爆。
// 用预分配缓冲区逐块拷贝，避免 1 字节 chunk 造成大量小 Buffer。
// 每次读取独立挂一次 abort 监听并及时摘掉——早期实现是反复 race 同一个长期 pending 的
// abort Promise，服务端把响应拆成大量小 chunk 时回调会持续堆在它上面（10 万个 1 字节
// chunk 实测涨约 68 MiB）。单次读取自己管监听，就没有可累积的宿主。
function readOnce (reader, signal) {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (fn, value) => {
      if (done) return
      done = true
      if (signal) signal.removeEventListener('abort', onAbort)
      fn(value)
    }
    function onAbort () {
      try {
        Promise.resolve(reader.cancel()).catch(() => {})
      } catch {
        // 取消失败不阻塞
      }
      finish(reject, new Error('aborted'))
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      Promise.resolve(reader.read()).then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      )
    } catch (error) {
      finish(reject, error)
    }
  })
}

// 让一个 Promise 跟着 signal 结束：宿主不理会取消时，调用者这边仍能按时退出。
// （与 readOnce/fetchWithAbort 的差别见上面那张表：这里没有中止副作用。）
function raceSignal (promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (fn, value) => {
      if (done) return
      done = true
      signal.removeEventListener('abort', onAbort)
      fn(value)
    }
    function onAbort () {
      finish(reject, new QueryError('已取消'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    )
  })
}

async function readBodyLimited (response, limit, signal) {
  const body = response && response.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const buffer = Buffer.allocUnsafe(limit)
    let offset = 0
    try {
      for (;;) {
        const { done, value } = await readOnce(reader, signal)
        if (done) break
        if (!value) continue
        if (offset + value.byteLength > limit) {
          // 只发起取消、不等它：某些实现的 cancel() 永不 resolve，等下去会把超时和
          // 外部取消一起堵死（真正要保证的是「尽快报错并释放引用」）。
          try {
            Promise.resolve(reader.cancel()).catch(() => {})
          } catch {
            // 取消失败不影响报错
          }
          throw new QueryError('响应太大')
        }
        buffer.set(value, offset)
        offset += value.byteLength
      }
    } finally {
      try {
        if (typeof reader.releaseLock === 'function') reader.releaseLock()
      } catch {
        // 已取消/已释放
      }
    }
    return buffer.subarray(0, offset).toString('utf8')
  }
  // 测试替身或没有流式 body 的宿主：退回 text()，按字节数兜底。
  // 注意：这条路径无法在读取过程中限流，文档里已注明只有真实 fetch（有 body 流）受 256KiB 保护。
  if (typeof response.text === 'function') {
    let declared = NaN
    try {
      declared = Number(response && response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('content-length')
        : NaN)
    } catch {
      declared = NaN
    }
    if (Number.isFinite(declared) && declared > limit) throw new QueryError('响应太大')
    const text = await raceSignal(Promise.resolve().then(() => response.text()), signal)
    if (typeof text !== 'string') return ''
    if (Buffer.byteLength(text) > limit) throw new QueryError('响应太大')
    return text
  }
  return ''
}

// 丢弃响应体：只发起取消、不等待。某些实现的 cancel() 永远不 resolve
// （审查 P1-4 实测 302 分支 20ms 预算后 100ms 仍未返回），await 会把超时和
// 用户取消一起堵死；这里要的只是「尽快释放连接引用」，不是等它完成。
function discardBody (response) {
  try {
    const body = response && response.body
    if (body && typeof body.cancel === 'function') Promise.resolve(body.cancel()).catch(() => {})
  } catch {
    // 丢弃失败不影响错误处理
  }
}

// 宿主/网络层不配合取消时（审查 P1-4 实测：fetch 收到 abort 仍永不 settle），
// 调用方会一直挂着——刷新永久 pending，后台在途标记不清。这里再给 fetch 套一层
// abort 竞速：超时/取消照常返回，迟到的响应只安全丢弃 body，不再等它的 cancel。
// （与 raceSignal 的差别见上面那张表：多一条「迟到 resolve 丢 body」。）
function fetchWithAbort (promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (fn, value) => {
      if (done) return
      done = true
      signal.removeEventListener('abort', onAbort)
      fn(value)
    }
    function onAbort () {
      finish(reject, new QueryError('已取消'))
    }
    if (signal.aborted) {
      Promise.resolve(promise).then((response) => discardBody(response), () => {})
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (response) => {
        if (done) {
          discardBody(response)
          return
        }
        finish(resolve, response)
      },
      (error) => finish(reject, error),
    )
  })
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 3

function sameOrigin (left, right) {
  try {
    const a = new URL(left)
    const b = new URL(right)
    return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port
  } catch {
    return false
  }
}

function redirectTarget (currentUrl, response) {
  let location = null
  try {
    location = response && response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('location')
      : null
  } catch {
    location = null
  }
  if (typeof location !== 'string' || location.trim() === '') return null
  try {
    return new URL(location, currentUrl).toString()
  } catch {
    return null
  }
}

async function rawRequest (fetchJson, request, { signal, timeoutMs, headersOnly = false, preserveQuery = false, fixedPath = false }) {
  if (signal && signal.aborted) throw new QueryError('已取消')
  const controller = new AbortController()
  let timedOut = false
  let canceled = false
  const onExternalAbort = () => {
    canceled = true
    controller.abort()
  }
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    // 自动跟随跳转会把自定义鉴权头带到目标站；这里手动跟随，只允许同源，
    // 跨域跳转直接停止（防密钥被跳到第三方）。
    let currentUrl = request.url
    let currentInit = { ...request.init, redirect: 'manual' }
    let response
    for (let hop = 0; ; hop++) {
      try {
        response = await fetchWithAbort(
          fetchJson(currentUrl, { ...currentInit, signal: controller.signal }),
          controller.signal,
        )
      } catch (error) {
        throw mapFetchError(error, { timedOut, canceled, signal })
      }
      if (timedOut) throw new QueryError('请求超时')
      if (signal && signal.aborted) throw new QueryError('已取消')

      if (response && response.redirected === true) {
        await discardBody(response)
        throw new QueryError('接口跳转异常，已停止')
      }
      const code = Number(response && response.status)
      if (!REDIRECT_STATUSES.has(code)) break
      const target = redirectTarget(currentUrl, response)
      if (target === null) {
        // 3xx 但没有可用 Location：不读 body，按 HTTP 错误处理。
        await discardBody(response)
        throw new QueryError(httpError(code))
      }
      if (hop >= MAX_REDIRECTS) {
        await discardBody(response)
        throw new QueryError('接口跳转次数过多')
      }
      if (!sameOrigin(currentUrl, target)) {
        await discardBody(response)
        throw new QueryError('接口跳转到其它域名，为防密钥泄露已停止')
      }
      if (!isSafeUrl(target)) {
        await discardBody(response)
        throw new QueryError(HTTPS_ONLY_MESSAGE)
      }
      if (fixedPath && new URL(target).pathname.replace(/\/$/, '') !== new URL(currentUrl).pathname.replace(/\/$/, '')) {
        discardBody(response)
        throw new QueryError('接口跳转改变了账务地址，已停止')
      }
      if (preserveQuery && new URL(target).searchParams.toString() !== new URL(currentUrl).searchParams.toString()) {
        discardBody(response)
        throw new QueryError('接口跳转改变了查询范围，已停止')
      }
      const method = String(currentInit.method || 'GET').toUpperCase()
      const nextMethod = code === 303 || ((code === 301 || code === 302) && method === 'POST') ? 'GET' : method
      // 307/308 要求重发原始请求体。即使同域也可能重复计费或再次提交口令。
      if (nextMethod === 'POST') {
        discardBody(response)
        throw new QueryError('为避免重复提交，已停止 POST 跳转，请填写最终接口地址')
      }
      currentInit = { ...currentInit, method: nextMethod }
      if (nextMethod === 'GET') delete currentInit.body
      currentUrl = target
      await discardBody(response)
    }

    if (headersOnly) {
      // 响应头模式下，正文可能是无限 SSE 或大文件。拿到头就释放，不让正文占用预算。
      discardBody(response)
    } else {
      try {
        const declared = Number(response && response.headers && typeof response.headers.get === 'function'
          ? response.headers.get('content-length')
          : NaN)
        if (Number.isFinite(declared) && declared > MAX_BODY) {
          // 直接拒绝时也把 body 关掉（同样不等待 cancel，见 discardBody）。
          discardBody(response)
          throw new QueryError('响应太大')
        }
      } catch (error) {
        if (error instanceof QueryError) throw error
      }
    }
    let text = ''
    try {
      if (!headersOnly) text = await readBodyLimited(response, MAX_BODY, controller.signal)
    } catch (error) {
      if (error instanceof QueryError) throw error
      throw mapFetchError(error, { timedOut, canceled, signal })
    }
    if (timedOut) throw new QueryError('请求超时')
    if (signal && signal.aborted) throw new QueryError('已取消')

    const status = Number(response.status)
    const statusCode = Number.isFinite(status) ? status : 0
    return {
      status: statusCode,
      ok: statusCode >= 200 && statusCode < 300,
      text,
      // 2026-12-06：余额有可能只在响应头里（见 extract.js 的 headerNameOf）。只交出
      // Headers 句柄供取值，调用方拿到的结果对象里不存它——响应头可能带 set-cookie，
      // 不能跟着 result 进 results.json。mock 的 fetch 未必有 headers，缺了就是 null。
      headers: response && response.headers && typeof response.headers.get === 'function' ? response.headers : null,
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onExternalAbort)
  }
}

// ---------- 自动站点货币（v1.7） ----------

const UNIT_TTL_MS = 10 * 60 * 1000

function siteRoot (provider) {
  const url = provider && typeof provider.url === 'string' ? provider.url.trim() : ''
  if (url === '') return ''
  try {
    const u = new URL(url)
    const suffix = /\/api\/(?:user\/self|usage\/token|user\/dashboard|data\/self|subscription\/self)\/*$/i
    const prefix = suffix.test(u.pathname) ? u.pathname.replace(suffix, '').replace(/\/+$/, '') : ''
    return u.origin + prefix
  } catch {
    return ''
  }
}

function makeUnitResolver ({ sendRequest, now, cache, defaultTimeoutMs }) {
  /** @param {{ signal?: AbortSignal | null, timeoutMs?: number }} [options] */
  return async function resolveUnit (provider, options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return null
    const root = siteRoot(provider)
    if (root === '') return null
    const signal = opts.signal || null
    const timeoutMs = validTimeout(opts.timeoutMs, defaultTimeoutMs)
    const at = now()
    const cached = cache.get(root)
    if (cached && at - cached.at >= 0 && at - cached.at < UNIT_TTL_MS) return cached.unit
    if (signal && signal.aborted) return null
    const statusUrl = `${root}/api/status`
    if (!isSafeUrl(statusUrl)) return null
    try {
      const response = await sendRequest({
        url: statusUrl,
        init: { method: 'GET', headers: { Accept: 'application/json' } },
      }, { signal, timeoutMs, fixedPath: true, preserveQuery: true })
      if (!response.ok) return null
      let json
      try {
        json = JSON.parse(response.text)
      } catch {
        return null
      }
      const unit = unitFromStatus(json)
      if (unit !== null) cache.set(root, { at, unit })
      return unit
    } catch {
      return null
    }
  }
}

const defaultUnitCache = new Map()

/**
 * @param {any} provider
 * @param {{ signal?: AbortSignal | null, timeoutMs?: number, fetchImpl?: typeof fetch, now?: () => number }} [options]
 */
export async function resolveUnit (provider, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const timeout = validTimeout(opts.timeoutMs, DEFAULT_TIMEOUT_MS)
  const sendRequest = (request, context) => rawRequest(fetchImpl, request, context)
  return makeUnitResolver({
    sendRequest,
    now,
    cache: defaultUnitCache,
    defaultTimeoutMs: timeout,
  })(provider, opts)
}

/**
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   defaultTimeoutMs?: number,
 *   resolveCodexCredential?: ((provider?: any) => Promise<any>) | null,
 * }} [options]
 */
export function createRunner ({ fetchImpl = globalThis.fetch, now = Date.now, defaultTimeoutMs = DEFAULT_TIMEOUT_MS, resolveCodexCredential } = {}) {
  const fetchJson = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  const clock = typeof now === 'function' ? now : Date.now
  const fallbackTimeout = validTimeout(defaultTimeoutMs, DEFAULT_TIMEOUT_MS)
  const getCodexCredential = typeof resolveCodexCredential === 'function' ? resolveCodexCredential : null
  const tokenCache = new Map()
  const unitCache = new Map()

  function cacheKey (provider) {
    // secret 也进 key：改密码/换账号后旧 token 不会再被复用。
    const secret = typeof provider.secret === 'string' ? provider.secret : ''
    return [
      provider.id === undefined || provider.id === null ? '' : provider.id,
      provider.loginUrl || '',
      provider.username || '',
      provider.loginUserField || '',
      provider.tokenPath || '',
      provider.tokenHeader || '',
      provider.tokenPrefix || '',
      secret,
    ].join('\u0000')
  }

  const sendRequest = (request, context) => rawRequest(fetchJson, request, context)
  const resolveUnit = makeUnitResolver({
    sendRequest,
    now: clock,
    cache: unitCache,
    defaultTimeoutMs: fallbackTimeout,
  })

  async function loginForToken (provider, context) {
    const loginUrl = typeof provider.loginUrl === 'string' ? provider.loginUrl : ''
    if (!isSafeUrl(loginUrl)) throw new QueryError(HTTPS_ONLY_MESSAGE)
    // 大多数站点的登录字段是 username；Ace Data Cloud 用 email。
    // 只认这两个值，避免把配置里的任意字符串拼进请求体。
    const userField = provider.loginUserField === 'email' ? 'email' : 'username'
    const payload = JSON.stringify({
      [userField]: typeof provider.username === 'string' ? provider.username : '',
      password: typeof provider.secret === 'string' ? provider.secret : '',
    })
    let response
    try {
      response = await sendRequest({
        url: loginUrl,
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: payload,
        },
      }, context)
    } catch (error) {
      // 保留跳转/协议/响应过大等真实原因；只有凭据本身出错才提示检查账号密码。
      if (error instanceof QueryError) throw error
      throw new QueryError('登录失败，检查账号密码')
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new QueryError('登录失败，检查账号密码')
      }
      throw new QueryError(httpError(response.status))
    }

    let json
    try {
      json = JSON.parse(response.text)
    } catch {
      throw new QueryError('登录失败，检查账号密码')
    }
    if (isBusinessFailure(json)) throw new QueryError('登录失败，检查账号密码')
    const tokenPath = typeof provider.tokenPath === 'string' && provider.tokenPath !== '' ? provider.tokenPath : 'data.token'
    const token = getByPath(json, tokenPath)
    if (typeof token !== 'string' || token.trim() === '') throw new QueryError('登录失败，检查账号密码')
    return token.trim()
  }

  // 同一账号的登录要合并：后台刷新和手动刷新会同时触发，各自登录一次的话，
  // 服务端可能让后一次登录把前一次的 token 作废，两边轮流 401。
  const pendingLogins = new Map()
  let tokenGeneration = 0

  // 等一个共享 Promise，但只让调用者自己的 signal 决定它这次是否放弃：
  // 共享登录本身不绑任何单个调用者的 signal，否则一个人取消会把其他等待者一起拖下水。
  // （与顶层三个的差别见文件上方那张表：这里有 timer，且无 signal 也可能要包一层。）
  function awaitWithCallerSignal (promise, context) {
    const signal = context && context.signal
    const budget = context && Number.isFinite(context.timeoutMs) ? context.timeoutMs : null
    if (!signal && budget === null) return promise
    return new Promise((resolve, reject) => {
      let done = false
      let timer = null
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer)
        timer = null
        if (signal) signal.removeEventListener('abort', onAbort)
      }
      const settle = (fn, value) => {
        if (done) return
        done = true
        cleanup()
        fn(value)
      }
      function onAbort () {
        // 共享登录本身继续跑（别的等待者还要用），只让这个调用者退出。
        settle(reject, new QueryError('已取消'))
      }
      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      // 每个等待者按**自己的**剩余预算收尾：不能因为首个调用者的短超时把别人拖下水，
      // 也不能让后来者超出自己声明的超时还在等。
      if (budget !== null && budget > 0) {
        timer = setTimeout(() => settle(reject, new QueryError('请求超时')), budget)
      }
      promise.then(
        (value) => settle(resolve, value),
        (error) => settle(reject, error),
      )
    })
  }

  async function tokenFor (provider, context) {
    const key = cacheKey(provider)
    const cached = tokenCache.get(key)
    if (typeof cached === 'string' && cached !== '') return cached
    const existing = pendingLogins.get(key)
    if (existing !== undefined) return awaitWithCallerSignal(existing, context)
    const generation = tokenGeneration
    // 共享登录不绑任何单个调用者的 signal，也不继承他的短预算：等待者各自按自己的
    // 剩余时间退出，登录本身继续跑（成功就进缓存），否则首个调用者的 30ms 会把
    // 预算 500ms 的后来者一起判成超时。
    // 传真实超时（不是 null）：rawRequest 用 setTimeout(fn, timeoutMs)，null 会被当成 0
    // 立刻中止。共享登录用插件默认预算，各等待者按自己的剩余时间退出。
    const sharedContext = { signal: null, timeoutMs: fallbackTimeout }
    let pending = null
    pending = (async () => {
      try {
        const token = await loginForToken(provider, sharedContext)
        // 期间要是被 clearTokenCache 清过，就别把旧一轮的登录结果写回去。
        if (generation === tokenGeneration) tokenCache.set(key, token)
        return token
      } finally {
        // 只清理仍然指向自己的那一项：clearTokenCache 之后可能已经有新一代登录占了同一个 key。
        if (pendingLogins.get(key) === pending) pendingLogins.delete(key)
      }
    })()
    pendingLogins.set(key, pending)
    return awaitWithCallerSignal(pending, context)
  }

  // 次要接口的 HTTP、业务、网络和解析错误标记为部分失败，不覆盖主余额。
  async function readJsonWithAuth (provider, url, method, context) {
    if (!isSafeUrl(url) || context.signal?.aborted) return null
    try {
      const token = provider.authType === 'login' ? await tokenFor(provider, context) : null
      const request = buildRequest(provider, token, { url, method, bodyText: '' })
      const response = await sendRequest(request, context)
      if (!response.ok) return null
      const json = JSON.parse(response.text)
      return json && typeof json === 'object' && !isBusinessFailure(json) ? json : null
    } catch {
      return null
    }
  }

  async function fetchUsage (provider, context, ace, result, partial) {
    const at = clock()
    const official = provider.preset === 'acedata' && provider.usageUrl === ACE_USAGE_URL
    let url
    if (official) {
      // 默认聚合不带范围时，管理员会收到全站统计。只按本次完整、同站的应用清单查询。
      if (!ace) return []
      const key = provider.authType === 'query' ? headerName(provider.secretParam, 'key') : ''
      if (partial.has('applications') || ace.ids.size !== ace.applications.length ||
          ['application_id', 'user_id', 'timezone', 'created_at_from', 'created_at_to'].includes(key) ||
          !officialApplicationList(provider)) {
        partial.add('usage')
        return []
      }
      if (ace.ids.size === 0) return []
      // 上海时区的今天及前六个自然日。application_id 可重复，绝不带给自定义地址。
      const target = new URL(resolveUrlTemplate(ACE_USAGE_URL.replace('{7d_iso}', isoUtc(shanghaiWeekStart(at))), at))
      for (const id of ace.ids) target.searchParams.append('application_id', id)
      url = target.toString()
    } else {
      url = resolveUsageUrl(provider, at)
    }
    const method = provider.usageMethod === 'POST' ? 'POST' : 'GET'
    const json = await readJsonWithAuth(provider, url, method, { ...context, preserveQuery: official })
    if (json === null) {
      partial.add('usage')
      return []
    }
    if (['oneapi', 'newapi'].includes(provider.preset) && provider.usageArrayPath === 'data' &&
        provider.usageFields.length === 2 && ['prompt_tokens + completion_tokens', 'token_used'].includes(provider.usageFields[0]?.path) &&
        ['request_count', 'count'].includes(provider.usageFields[1]?.path)) {
      const dashboard = relayDashboard(json.data, new URL(url).pathname)
      if (dashboard) {
        if (dashboard.incomplete) partial.add('usage')
        const output = []
        for (const row of dashboard.metrics) {
          if (row.key === 'tokens' || row.key === 'requests') {
            output.push({ label: provider.usageFields[row.key === 'tokens' ? 0 : 1].label, value: row.value })
          } else if (row.key === 'cachedTokens' || row.key === 'cacheWriteTokens') {
            output.push({ label: row.key === 'cachedTokens' ? '近7天缓存读 Token' : '近7天缓存写 Token', value: row.value, kind: 'count' })
          }
        }
        return output
      }
    }
    if (!ace) return parseUsageFromJson(json, provider)
    // 多应用的 total 可能合并了不同单位。单一通用应用仅展示返回的原始扣减量。
    const points = official && ace.single?.unit === 'points'
    const useTotal = points || (official && ace.single?.global === true)
    const fields = provider.usageFields.filter((row) => row?.path !== 'total' || useTotal)
    if (!official) return parseUsageFromJson(json, { ...provider, usageFields: fields })
    const requests = decimal(json.requests)
    const total = decimal(json.total)
    const report = {
      requests: Number.isSafeInteger(requests) && requests >= 0 ? requests : null,
      total: total !== null && total >= 0 ? total : null,
    }
    if (points) {
      const daily = aceDailySpend(json, at)
      if (daily !== null) result.dailySpend = daily
    }
    return parseUsageFromJson(report, { ...provider, usageFields: fields })
  }

  /** @param {{ signal?: AbortSignal | null, timeoutMs?: number }} [options] */
  async function queryProvider (provider, options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    const timeoutMs = validTimeout(opts.timeoutMs, fallbackTimeout)
    const signal = opts.signal || null
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
      return emptyResult(null, '服务配置有误', clock())
    }
    // 整个 provider 的多次请求共享一个总截止时间：单家最坏也就 timeoutMs，不会 3–4 段各拖满。
    const deadline = clock() + timeoutMs
    const remaining = () => Math.max(1, deadline - clock())
    const context = () => ({ signal, timeoutMs: remaining() })
    const wantUnit = provider.autoUnit === true && (provider.preset === 'newapi' || provider.preset === 'oneapi')
    // 可选的状态接口不能把余额请求的预算吃光：至少给余额留 2s（或总预算的 3/4）。
    const balanceReserve = Math.max(2000, Math.floor(timeoutMs / 4))
    const unitBudget = Math.max(1, Math.min(remaining(), UNIT_BUDGET_MS, remaining() - balanceReserve))
    const unit = wantUnit ? await resolveUnit(provider, { signal, timeoutMs: unitBudget }) : null
    const partial = new Set()
    if (wantUnit && unit === null) partial.add('unit')
    let loginReady = provider.authType !== 'login'
    let balanceJson = null
    let extraWindows = null
    let ledger = null
    let ace = null
    let result
    try {
      let requestProvider = provider
      if (provider.preset === 'openai-codex') {
        if (!getCodexCredential) throw new QueryError('主机没有可读取的 Codex 登录凭据')
        let payload
        try { payload = await getCodexCredential() } catch { throw new QueryError('读取 Codex 登录凭据失败') }
        const access = payload && typeof payload.access === 'string' ? payload.access : ''
        const accountId = payload && typeof payload.accountId === 'string' ? payload.accountId : ''
        if (access === '' || accountId === '') throw new QueryError('未找到 Codex 登录，请先在 DSH 登录 Codex')
        // 2026-11-27：令牌/账号 ID 是外部存储内容，换行/控制字符会让 fetch 抛 TypeError，
        // 被归成「请求头格式不合法」，用户根本看不到是哪个字段坏了。
        if (!/^[\x21-\x7e]+$/.test(access)) throw new QueryError('Codex 登录凭据格式异常，请重新登录')
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(accountId)) throw new QueryError('Codex 账号 ID 格式异常，请重新登录')
        const expires = Number(payload.expires)
        if (Number.isFinite(expires) && expires > 0 && expires <= clock()) {
          throw new QueryError('Codex 登录已过期，先用 Codex 发一条消息再刷新')
        }
        requestProvider = {
          ...provider,
          url: CODEX_USAGE_URL,
          method: 'GET',
          authType: 'bearer',
          secret: access,
          headersText: JSON.stringify({ 'ChatGPT-Account-Id': accountId }),
          bodyText: '',
        }
      }
      const isLogin = requestProvider.authType === 'login'
      let token = null
      if (isLogin) token = await tokenFor(requestProvider, context())
      const official = officialApplicationList(requestProvider)
      if (official && requestProvider.authType === 'query' &&
          ['type', 'limit', 'user_id'].includes(headerName(requestProvider.secretParam, 'key'))) {
        throw new QueryError('密钥参数与应用查询条件冲突，请更换参数名')
      }
      const at = clock()
      let mainUrl = official ? ACE_APPLICATIONS_URL : requestProvider.url
      if (provider.preset === 'opencode-go' && provider.method !== 'POST' && mainUrl === OPENCODE_LEGACY_URL) {
        mainUrl = OPENCODE_USAGE_URL
      }
      const balanceUrl = resolveUrlTemplate(mainUrl, at)
      if (!isSafeUrl(balanceUrl)) throw new QueryError(HTTPS_ONLY_MESSAGE)

      const balancePath = typeof provider.balancePath === 'string' ? provider.balancePath.trim() : ''
      const automatic = provider.preset === 'auto' && !balancePath && !provider.detailPaths?.length &&
        !provider.usageFields?.length && !provider.extraFields?.length
      const withAuth = automaticAuth(requestProvider, balanceUrl)
      const autoHeader = withAuth !== requestProvider
      requestProvider = withAuth
      ledger = organizationEndpoint(provider, balanceUrl, automatic)
      if (ledger?.emptyRange) {
        return reportResult(provider, at, { metrics: [] }, {
          ledger: ledger.vendor, monthly: true, notice: 'period-not-started',
        })
      }
      const balanceHeader = headerNameOf(balancePath)
      const fetchBalance = () => sendRequest(buildRequest(requestProvider, token, { url: balanceUrl }), {
        ...context(), headersOnly: balanceHeader !== null, preserveQuery: official || !!ledger || autoHeader,
        fixedPath: !!ledger || autoHeader || provider.preset === 'openai-codex',
      })
      let response = await fetchBalance()
      if (isLogin && (response.status === 401 || response.status === 403)) {
        // 只清掉仍是被拒的那个 token；并发登录刚换到的新 token 不能被顺手删掉。
        const staleKey = cacheKey(requestProvider)
        if (tokenCache.get(staleKey) === token) tokenCache.delete(staleKey)
        if (requestProvider.method === 'POST') throw new QueryError('登录已失效，未自动重发 POST，重新确认后再试')
        token = await tokenFor(requestProvider, context())
        response = await fetchBalance()
      }
      if (!response.ok) {
        if (provider.preset === 'openai-codex' && (response.status === 401 || response.status === 403)) {
          throw new QueryError('Codex 登录失效或无权访问额度接口，先用 Codex 发一条消息刷新登录状态')
        }
        throw new QueryError(httpError(response.status))
      }
      loginReady = true

      let json = null
      // 响应头模式不解析 body：余额只在头里，body 可能是 SSE、空体或者根本不是 JSON，
      // 拿它当「返回的不是 JSON」抛出去会把这个本来能用的服务挡在门外。
      if (balanceHeader === null) {
        try {
          json = JSON.parse(response.text)
        } catch {
          throw new QueryError('返回的不是 JSON')
        }
        if (provider.preset === 'auto') json = normalizeBillingEnvelope(json)
        if (isBusinessFailure(json)) throw new QueryError('接口返回业务错误，请检查账户状态或凭据')
        if (ledger) {
          const { vendor, type, monthly } = ledger
          const statement = organizationReport(json, vendor, type)
          const info = { ledger: vendor, monthly }
          if (statement.incomplete) partial.add('metrics')
          // 两份报表固定使用同一轮采集的起止时间，跨月时不会混入下一期数据。
          if (!automatic && provider.extraUrl?.trim() && provider.extraFields?.length) {
            const url = resolveUrlTemplate(provider.extraUrl.trim(), at)
            const route = sameOrigin(balanceUrl, url) && organizationEndpoint(provider, url, true)
            const usage = remaining() > 1 && route?.type === 'usage' && route.vendor === vendor
              ? await readJsonWithAuth(requestProvider, url, 'GET', { ...context(), preserveQuery: true, fixedPath: true }) : null
            const additional = organizationReport(usage, vendor, 'usage')
            if (additional.incomplete) partial.add('extra')
            statement.metrics.push(...additional.metrics)
          }
          if (partial.size) info.partial = [...partial]
          else if (!statement.metrics.length) info.notice = 'no-records'
          return reportResult(provider, at, statement, info)
        }
        const windows = automatic || ['openai-codex', 'opencode-go', 'commandcode'].includes(provider.preset)
          ? windowReport(json, provider.preset, balanceUrl, clock()) : null
        if (windows) {
          if (windows.error) throw new QueryError(windows.error)
          if (!automatic && !windows.windows.length && !windows.metrics.length) throw new QueryError('未返回可识别的额度或用量窗口')
          const plan = json?.plan_type
          const details = (provider.preset === 'openai-codex' || json?.rate_limit) &&
            typeof plan === 'string' && /^(?:free|go|plus|pro|prolite|team|business|enterprise|edu)$/i.test(plan)
            ? [{ label: '套餐', value: plan.toLowerCase(), kind: 'text' }] : []
          if (!automatic) return reportResult(provider, clock(), windows, { windows: windows.windows, details })
          extraWindows = { ...windows, details }
        }
        balanceJson = extraWindows ? outsideWindows(json) : json
      }

      const report = provider.preset === 'auto' ? automaticBilling(balanceJson, balanceUrl, [
        balancePath,
        ...(Array.isArray(provider.detailPaths) ? provider.detailPaths.slice(0, 6).map((row) => row?.path) : []),
      ], at) : null
      if (report?.empty && !extraWindows) return reportResult(provider, at, report, { notice: 'no-records' })
      if (report && extraWindows) {
        if (extraWindows.incomplete || extraWindows.metrics.length + report.metrics.length > 24) partial.add('metrics')
        report.metrics.push(...extraWindows.metrics)
      }
      if (automatic && report) {
        // 响应头只补充当前请求的速率限制。账务字段优先，不额外探测模型接口。
        const limits = rateMetrics(response.headers, clock())
        if (limits.incomplete || limits.metrics.length + report.metrics.length > 24) partial.add('limits')
        report.metrics.push(...limits.metrics)
      }
      // 公开状态查询是无凭证的 GET，只在明确的原始中转配额响应出现时执行。
      if (report?.lookup && !signal?.aborted && remaining() > 1) {
        report.quotaUnit = await resolveUnit(provider, { signal, timeoutMs: Math.min(remaining(), UNIT_BUDGET_MS) })
      }
      if (report?.incomplete) partial.add('metrics')
      const metrics = report ? normalizeMetrics(report.metrics) : null
      const optional = provider.balanceOptional === true || (metrics !== null && metrics.length > 0)
      let wallets = null
      let firstWallet = null
      let balance = null
      if (balanceHeader !== null) {
        if (!response.headers || typeof response.headers.get !== 'function') {
          if (!optional) throw new QueryError('这个接口没有返回响应头')
        } else {
          const parsedHeader = pickNumber(response.headers.get(balanceHeader))
          if (parsedHeader !== null) balance = parsedHeader
          else if (!optional) throw new QueryError('返回头里没有这个字段，检查取值路径')
        }
      } else if ((provider.preset === 'deepseek' && balancePath === 'balance_infos[0].total_balance') ||
                 (provider.preset === 'mimo' && balancePath === 'balance_infos[0].cash_balance + balance_infos[0].gift_balance')) {
        wallets = readWallets(json, provider.preset, partial)
        firstWallet = wallets.find((wallet) => wallet.balance !== null) || wallets[0]
        balance = firstWallet?.balance ?? null
      } else if (provider.preset === 'acedata' && balancePath === 'items[].remaining_amount') {
        ace = readApplications(json, clock(), partial)
        balance = ace.single?.remaining ?? null
      } else if (balancePath !== '') {
        if (needsAggregate(balancePath)) {
          const computed = evalExpression(json, balancePath)
          if (computed !== null) balance = computed
          else if (!optional) throw new QueryError('解析不到余额字段，检查取值路径')
        } else {
          const rawBalance = getByPath(json, balancePath)
          if (rawBalance === undefined) {
            if (!optional) throw new QueryError('解析不到余额字段，检查取值路径')
          } else {
            const parsedBalance = provider.preset === 'auto' ? decimal(rawBalance) : pickNumber(rawBalance)
            if (parsedBalance !== null) balance = parsedBalance
            else if (!(optional && (rawBalance === null || metrics !== null))) {
              throw new QueryError('余额不是数字')
            }
          }
        }
      }

      const symbol = typeof provider.symbol === 'string' ? provider.symbol : ''
      result = {
        id: String(provider.id === undefined || provider.id === null ? '' : provider.id),
        ok: true,
        balance,
        currency: wallets ? firstWallet?.currency ?? '' : pickCurrency(json, provider, symbol),
        symbol,
        decimals: normalizeDecimals(provider.decimals),
        details: ace ? applicationDetails(provider, ace, partial)
          : wallets ? walletDetails(provider, firstWallet) : pickDetails(json, provider),
        usage: [],
        extra: [],
        unit: null,
        error: null,
        fetchedAt: clock(),
      }
      if (metrics !== null) {
        result.metrics = metrics
        if (extraWindows) {
          result.windows = extraWindows.windows
          result.details = extraWindows.details
        }
        if (report.quotaUnit) result.quotaUnit = report.quotaUnit
        if (report.unlimitedKey) result.unlimitedKey = true
        if (report.unlimitedPlan) result.unlimitedPlan = true
      }
      if (wallets) {
        result.wallets = wallets
        if (typeof json.is_available === 'boolean') result.availableFlag = json.is_available
      }
      if (ace) result.applications = ace.applications
      if (provider.preset === 'openrouter') {
        const caps = normalizeMetrics(routerBudgetMetrics(json?.data))
        if (caps.length) result.metrics = caps
      }
    } catch (error) {
      result = emptyResult(provider, errorMessage(error), clock())
      if (ledger) return result
    }

    // 用量：有 usageUrl 走独立请求；否则有 usageFields 时从余额响应同解析。
    const usageUrl = typeof provider.usageUrl === 'string' ? provider.usageUrl.trim() : ''
    const hasUsageFields = Array.isArray(provider.usageFields) && provider.usageFields.length > 0
    // 登录失败时不要为每个可选接口重试一次密码。
    if (loginReady && usageUrl !== '' && hasUsageFields) {
      result.usage = await fetchUsage(provider, context(), ace, result, partial)
    } else if (hasUsageFields && balanceJson !== null) {
      result.usage = parseUsageFromJson(balanceJson, provider)
    } else {
      result.usage = []
    }
    const hasExtra = typeof provider.extraUrl === 'string' && provider.extraUrl.trim() !== '' &&
      Array.isArray(provider.extraFields) && provider.extraFields.length > 0
    if (loginReady && hasExtra) {
      const url = resolveUrlTemplate(provider.extraUrl.trim(), clock())
      const json = await readJsonWithAuth(provider, url, 'GET', context())
      if (json === null) partial.add('extra')
      else if (provider.preset === 'newapi' && provider.extraFields.some((field) =>
        typeof field?.path === 'string' && field.path.startsWith('data.subscriptions['))) {
        result.extra = subscriptionExtra(json, provider, clock(), partial)
      } else result.extra = pickExtra(json, provider)
    }
    if (result.ok && !result.unlimitedKey && !result.unlimitedPlan && !result.windows?.length && result.metrics?.length === 0 && result.balance === null &&
        (extraWindows || ![...result.details, ...result.usage, ...result.extra].some((row) => row.value != null && row.value !== ''))) {
      result = emptyResult(provider, '接口未返回可识别的余额或用量字段，请检查接口地址或手动填写取值路径', clock())
    }
    if (partial.size) result.partial = [...partial]
    result.unit = unit
    return result
  }

  /** @param {{ signal?: AbortSignal | null, timeoutMs?: number, totalTimeoutMs?: number, limit?: number }} [options] */
  async function queryAll (providers, options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    const list = Array.isArray(providers) ? providers.slice() : []
    const rawLimit = Number(opts.limit)
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 3
    const results = new Array(list.length)
    if (list.length === 0) return results
    // 可选的总预算：24 家慢站时也要在用户可接受的时间内收尾（每家仍受 timeoutMs 约束）。
    const rawTotal = Number(opts.totalTimeoutMs)
    const deadline = Number.isFinite(rawTotal) && rawTotal > 0 ? clock() + rawTotal : Infinity

    // 每家服务的超时预算不随取号变化，循环里每个 worker 各算一遍纯属重复。
    const perProvider = validTimeout(opts.timeoutMs, fallbackTimeout)
    let cursor = 0
    const worker = async () => {
      while (cursor < list.length) {
        const index = cursor
        cursor += 1
        // 总预算已经用完：不再对剩余服务发请求（否则 24 家最坏白建 24 个「发起即取消」的连接），
        // 直接按真超时同结构的失败结果收尾，返回给 UI 的文案仍是「请求超时」。
        // 临界 5ms 内也不再发起：这次请求必然在预算内超时，还避免「到期瞬间又建一个 1ms 连接」
        // 让调用方以为预算边界后仍在发请求（2026-11-18 发布流水线抖动：偶发多 1 个请求）。
        const left = Number.isFinite(deadline) ? deadline - clock() : Infinity
        if (left <= 5) {
          results[index] = emptyResult(list[index], '请求超时', clock())
          continue
        }
        const remaining = Number.isFinite(deadline) ? Math.max(1, left) : Infinity
        results[index] = await queryProvider(list[index], {
          ...opts,
          timeoutMs: Math.min(perProvider, remaining),
        })
      }
    }
    const workers = []
    for (let index = 0; index < Math.min(limit, list.length); index++) workers.push(worker())
    await Promise.all(workers)
    return results
  }

  function clearTokenCache () {
    tokenGeneration += 1
    tokenCache.clear()
    pendingLogins.clear()
  }

  return { queryProvider, queryAll, clearTokenCache, resolveUnit }
}
