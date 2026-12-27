import { getByPath, validatePath } from './extract.js'
import { CURRENCY_CODES } from './format.js'

// 自动识别只接受固定的账务字段和容器。响应中的任意属性名、路径、标签、
// 错误正文和用户资料都不进入结果。单位未知留空，不推断汇率或额度比例。
const MAX_ROWS = 24
const MAX_DEPTH = 8
const MAX_VISITS = 4096

// 表内顺序也是同组内的展示优先级。不同语义的同名数字在下方按上下文处理。
const metrics = new Map()
const aliases = new Map()

function field (key, zh, en, names, unit = '') {
  metrics.set(key, { zh, en, unit, rank: metrics.size })
  for (const name of names.split(' ')) aliases.set(normalName(name), key)
}

field('available', '可用余额', 'Available balance', 'available_balance total_available_balance available_funds spendable_balance 可用余额')
field('balance', '账户余额', 'Account balance', 'balance total_balance account_balance wallet_balance balance_amount current_balance remaining_balance 余额 账户余额 总余额')
field('points', '剩余积分', 'Points left', 'points remaining_points points_remaining available_points credits_balance 积分 剩余积分', 'points')
field('remaining', '剩余额度', 'Remaining', 'remaining_amount amount_remaining remaining_credits credits_remaining monthly_credits monthly_remaining monthly_remaining_credits remaining_quota_amount credits_left credit_balance 剩余额度')
field('quota', '剩余配额', 'Quota left', 'quota remaining_quota quota_remaining 剩余配额', 'quota')
field('calls', '剩余次数', 'Calls left', 'remaining_requests remaining_calls requests_remaining calls_remaining 剩余次数', 'calls')
field('keyLimitRemaining', '密钥剩余限额', 'Key limit left', 'key_limit_remaining remaining_key_limit')
field('leftPct', '剩余比例', 'Remaining', 'remaining_percent remaining_percentage percent_remaining left_percent remaining_pct left_pct 剩余百分比', '%')
field('usedPct', '已用比例', 'Used', 'used_percent used_percentage percent_used usage_percent used_pct usage_pct 已用百分比', '%')
field('cash', '现金余额', 'Cash balance', 'cash_balance cash 现金余额 现金')
field('topped', '充值余额', 'Top-up balance', 'topped_up_balance recharge_balance top_up_balance paid_balance 充值余额')
field('gift', '赠送余额', 'Gift balance', 'gift_balance granted_balance bonus_balance donated_balance 赠送余额 赠金')
field('voucher', '代金券', 'Vouchers', 'voucher_balance coupon_balance 代金券')
field('monthCost', '本月花费', 'This month', 'monthly_cost month_cost monthly_spend month_spend cost_monthly month_to_date_cost 本月花费')
field('todayCost', '今日花费', 'Today', 'daily_cost today_cost daily_spend today_spend cost_today 今日花费')
field('weekCost', '本周花费', 'This week', 'weekly_cost week_cost weekly_spend week_spend cost_weekly 本周花费')
field('cost', '花费', 'Cost', 'cost spend total_cost total_spend cumulative_cost last_7_days_cost last_7d_cost 花费 累计花费')
field('used', '已用额度', 'Used', 'used_amount amount_used used_credits credits_used spent_amount used_quota quota_used 已用额度')
field('total', '总额度', 'Total allowance', 'amount_total total_quota quota_total total_credits monthly_credits_granted 额度总量 总额度')
field('limit', '消费限额', 'Spend limit', 'spending_limit spend_limit key_limit 消费限额')
field('requests', '请求次数', 'Requests', 'request_count requests call_count num_requests num_model_requests total_requests last_7_days_calls last_7d_calls 请求次数 请求数', 'calls')
field('tokens', 'Token 用量', 'Tokens', 'total_tokens token_used tokens_used token_count', 'tokens')
field('inputTokens', '输入 Token', 'Input tokens', 'input_tokens prompt_tokens total_input_tokens 输入量', 'tokens')
field('outputTokens', '输出 Token', 'Output tokens', 'output_tokens completion_tokens total_output_tokens 输出量', 'tokens')
field('frozen', '冻结金额', 'Frozen', 'frozen_balance frozen_amount 冻结金额')
field('credit', '可用授信', 'Available credit', 'credit_available available_credit 可用授信')
field('resetAt', '重置时间', 'Resets at', 'reset_at resets_at reset_time next_reset_time reset_timestamp 重置时间')
field('expiresAt', '到期时间', 'Expires at', 'expires_at expire_at expiry_time expiration_time 到期时间')
field('resetAfter', '距离重置', 'Resets in', 'reset_after_seconds reset_in_seconds resets_in_seconds')
field('availableFlag', '可用状态', 'Availability', 'is_available available_flag 可用状态')

const currencies = new Set(CURRENCY_CODES)
const monetaryKeys = new Set([
  'available', 'balance', 'cash', 'topped', 'gift', 'voucher', 'frozen', 'credit',
  'monthCost', 'todayCost', 'weekCost', 'cost', 'keyLimitRemaining', 'limit',
])
const units = new Set(['', ...currencies, 'points', 'calls', 'tokens', 'quota', '%'])
const unitAliases = new Map([
  ['US$', 'USD'], ['CN¥', 'CNY'], ['JP¥', 'JPY'], ['€', 'EUR'], ['£', 'GBP'],
  ['RMB', 'CNY'], ['人民币', 'CNY'], ['美元', 'USD'], ['欧元', 'EUR'],
  ['英镑', 'GBP'], ['日元', 'JPY'], ['港元', 'HKD'], ['港币', 'HKD'],
  ['CREDIT', 'points'], ['CREDITS', 'points'], ['POINT', 'points'], ['积分', 'points'],
  ['REQUEST', 'calls'], ['REQUESTS', 'calls'], ['CALL', 'calls'], ['次', 'calls'],
  ['TOKEN', 'tokens'], ['配额', 'quota'], ['PERCENT', '%'],
])
for (const unit of units) unitAliases.set(unit.toUpperCase(), unit)

const windows = new Map([
  ['primarywindow', 'primary'], ['secondarywindow', 'secondary'], ['rolling', 'primary'],
  ['fivehour', '5h'], ['fivehours', '5h'], ['5h', '5h'], ['7d', '7d'],
  ['daily', 'day'], ['today', 'day'], ['weekly', 'week'], ['monthly', 'month'],
])
const groups = new Set(['', ...windows.values(), ...Array.from({ length: MAX_ROWS }, (_, i) => 'item' + (i + 1))])
const wrappers = new Set([
  'data', 'payload', 'response', 'result', 'results', 'body', 'report', 'summary', 'info',
  'balanceinfos', 'balanceinfo', 'balances', 'wallet', 'wallets', 'walletinfo', 'account', 'accounts',
  'accountinfo', 'funds', 'billing', 'billinginfo', 'credits', 'quotas', 'items', 'application', 'applications',
  'financial', 'financials', 'metrics', 'stats', 'spending', 'costsummary',
  'usage', 'usagesummary', 'costs', 'costreport', 'subscription', 'subscriptions',
  'ratelimit', 'ratelimits', 'windows', 'window', 'windowlimits', 'limits', 'breakdown',
  '数据', '用量', '订阅',
])

export function metricLabel (key, locale = 'zh') {
  const spec = metrics.get(key)
  if (!spec) return ''
  return typeof locale === 'string' && /^en(?:[-_]|$)/i.test(locale) ? spec.en : spec.zh
}

// 不跟随继承属性或访问器。网络输入本应来自 JSON.parse。
function own (obj, key) {
  const property = Object.getOwnPropertyDescriptor(obj, key)
  return property && Object.hasOwn(property, 'value') ? property.value : undefined
}

function isObject (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function normalName (name) {
  return name.length <= 54 && /^[a-z0-9\u3400-\u9fff][a-z0-9_\-\u3400-\u9fff]*$/i.test(name)
    ? name.replace(/[_-]/g, '').toLowerCase()
    : ''
}

export function decimal (raw) {
  if (typeof raw === 'string') {
    if (raw.length > 64) return null
    const text = raw.trim()
    if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d{1,3})?$/.test(text)) return null
    raw = Number(text)
    if (raw === 0 && /[1-9]/.test(text.split(/[eE]/)[0])) return null // 下溢不是余额归零
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || Math.abs(raw) > Number.MAX_SAFE_INTEGER) return null
  return raw === 0 ? 0 : raw
}

function statusText (v) {
  return typeof v === 'string' && v.length <= 64 ? v.trim().toLowerCase() : ''
}

function failedResponse (json, nested) {
  if (!isObject(json)) return false
  let explicitSuccess = false
  for (const k of ['success', 'Success', 'ok', 'OK']) {
    const v = own(json, k)
    if (v === false || v === 0 || ['false', '0'].includes(statusText(v))) return true
    if (v === true || v === 1 || ['true', '1'].includes(statusText(v))) explicitSuccess = true
  }
  for (const k of ['error', 'Error', 'errors', 'Errors']) {
    const v = own(json, k)
    if (typeof v === 'string' && v.trim() && v.trim() !== '0') return true
    if (v === true || (typeof v === 'number' && v !== 0)) return true
    if (v && typeof v === 'object' && Object.keys(v).length > 0) return true
  }
  for (const name of ['status', 'Status', 'status_code', 'statusCode', 'StatusCode', 'code', 'Code', 'error_code', 'errorCode', 'ErrorCode']) {
    const v = own(json, name)
    if (v == null) continue
    const k = normalName(name)
    const n = decimal(v)
    if (n !== null) {
      if (n === 0 || (n === 1 && (k === 'status' || (k === 'code' && explicitSuccess)))) continue
      // 账户或应用自己的状态枚举不等于接口的 HTTP 状态。
      if (nested && k === 'status' && Number.isInteger(n) && n > 0 && n < 100) continue
      if (!Number.isInteger(n) || n < 200 || n >= 300 || k.startsWith('error')) return true
    } else {
      const text = statusText(v)
      if (/^(?:http\s+)?[45]\d\d(?:\s|$)/.test(text)) return true
      if (/^(?:err(?:or)?|fail(?:ed|ure)?|unauth(?:orized)?|forbidden|denied|invalid|insufficient|not[_ -]?found|bad[_ -]?request|rate[_ -]?limit(?:ed)?)(?:$|[_ -])/.test(text)) return true
      if (nested && k === 'code') {
        // 账户类型、钱包代号等文本不参与展示。明确的业务错误仍要拦下。
        if (/(?:^|[_ -])(?:expired|error|denied|failed|invalid|revoked|blocked|rejected|unauthorized|forbidden)(?:$|[_ -])/.test(text)) return true
        continue
      }
      if ((k === 'code' || k.startsWith('error')) && text && !['ok', 'success', 'succeeded', 'no_error'].includes(text)) return true
    }
  }
  return false
}

// 200 也可能返回业务错误。包装层检查明确的失败标志、错误对象或错误码，
// 避免把 data.status 中的用户状态或 data.code 中的业务名称当成 HTTP 码。
export function isBusinessFailure (json) {
  if (!isObject(json)) return false
  if (failedResponse(json, false)) return true
  return ['data', 'payload', 'result', 'response'].some(key => failedResponse(own(json, key), true))
}

export function timestamp (raw) {
  let seconds = decimal(raw)
  if (seconds === null && typeof raw === 'string' && raw.length <= 40) {
    const m = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)$/.exec(raw)
    if (!m) return null
    const midnight = new Date(m[1])
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== m[1]) return null
    seconds = Math.floor(Date.parse(raw) / 1000)
  }
  if (!Number.isSafeInteger(seconds)) return null
  if (seconds >= 946684800000) seconds = Math.floor(seconds / 1000)
  // 无单位的短数字、相对时间和无限期哨兵不展示成 1970 年的日期。
  return seconds >= 946684800 && seconds < 7258118400 ? seconds : null
}

function validValue (key, raw, unit, fromCache) {
  if (key === 'availableFlag') return typeof raw === 'boolean' ? raw : null
  if (fromCache && typeof raw !== 'number') return null
  if (key === 'expiresAt' || key === 'resetAt') return timestamp(raw)
  const n = decimal(raw)
  if (n === null) return null
  if (unit === '%' && (n < 0 || n > 100)) return null
  if ((unit === 'calls' || unit === 'tokens' || key === 'resetAfter') && (!Number.isInteger(n) || n < 0)) return null
  return n
}

// 缓存仍然是不受信任的输入。重建四个字段，不能直接把整行数据透传给 App。
export function normalizeMetrics (rows) {
  if (!Array.isArray(rows)) return []
  const out = []
  const seen = new Set()
  for (let i = 0; i < Math.min(rows.length, MAX_ROWS); i++) {
    const row = own(rows, String(i))
    if (!isObject(row)) continue
    const key = own(row, 'key')
    const spec = metrics.get(key)
    if (!spec) continue
    const group = own(row, 'group') ?? ''
    const unit = own(row, 'unit') ?? spec.unit
    if (!groups.has(group) || !units.has(unit) || (spec.unit && unit !== spec.unit)) continue
    if (['availableFlag', 'resetAt', 'resetAfter', 'expiresAt'].includes(key) && unit !== '') continue
    if (!spec.unit && unit === '%') continue
    const value = validValue(key, own(row, 'value'), unit, true)
    if (value === null) continue
    const id = group + '/' + key + '/' + unit
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ key, value, unit, group })
  }
  return out
}

function unitOf (value) {
  if (typeof value !== 'string' || value.length > 32) return ''
  const text = value.trim().toUpperCase()
  const known = unitAliases.get(text)
  if (known !== undefined) return known
  // 缩放单位不能按基础币种标示，也不擅自折算。
  return /MICRO|MILLI|NANO|CENT|SUBUNIT|MINOR|分|厘|微/.test(text) ? null : ''
}

function localUnit (node, inherited) {
  // 子项自带未知单位时，不能沿用外层的货币。service 只读 unit，不遍历其它资料。
  const service = node.get('service')
  let found
  if (isObject(service) && own(service, 'unit') !== undefined) found = unitOf(own(service, 'unit'))
  for (const key of ['unit', 'currency', 'currencycode', 'currencyunit', 'amountunit', 'balanceunit', 'costunit', '币种', '单位']) {
    if (!node.has(key)) continue
    const candidate = unitOf(node.get(key))
    if (found !== undefined && found !== candidate) return null
    found = candidate
  }
  return found === undefined ? inherited : found
}

function windowGroup (node, fallback) {
  const seconds = decimal(node.get('limitwindowseconds') ?? node.get('windowseconds'))
  if (seconds === 18000) return '5h'
  if (seconds === 604800) return '7d'
  if (seconds === 86400) return 'day'
  return fallback
}

function fieldKey (name, container, node, unit) {
  const key = aliases.get(name)
  if (key) {
    if (key === 'expiresAt' && (node.has('accesstoken') || node.has('refreshtoken') || node.has('token'))) return undefined
    return key
  }
  if (name === 'amount' || name === 'value') return aliases.get(container)
  if (name === 'tokens' && (container === 'usage' || container === 'usagesummary')) return 'tokens'
  if (name === 'calls' && (container === 'usage' || container === 'usagesummary')) return 'requests'
  if (name === 'available') return typeof node.get(name) === 'boolean' ? 'availableFlag' : 'available'
  if (name === 'limitremaining') return 'keyLimitRemaining'
  if (name === 'limit' && (node.has('limitremaining') || node.has('limitreset'))) return 'limit'
  if (name === 'endtime' && container === 'subscription') return 'expiresAt'
  const typedContainer = windows.has(container) || ['subscription', 'credits', 'quota', 'limits', 'quotas'].includes(container)
  if (name === 'remaining' && (typedContainer || unit)) return 'remaining'
  if (name === 'used' && (typedContainer || node.has('remaining'))) return 'used'
  if (name === 'cap' && typedContainer) return 'limit'
  // total/count/limit 常常只是分页参数，根节点即便带 currency 也不能据此解释成金额。
  if (name === 'total' && typedContainer && !node.has('items') && !node.has('offset')) return 'total'
  if (name === 'totalamount' && (typedContainer || node.has('usedamount') || node.has('remainingamount'))) return 'total'
  // 不把用量、Token 或剩余次数自动乘上美元符号。
  if (node.has('limitremaining') || node.has('limitreset') || currencies.has(unit)) {
    if (name === 'usagedaily') return 'todayCost'
    if (name === 'usageweekly') return 'weekCost'
    if (name === 'usagemonthly') return 'monthCost'
    if (name === 'usage') return 'cost'
  }
  return undefined
}

function metricUnit (key, name, unit) {
  if (['availableFlag', 'resetAt', 'resetAfter', 'expiresAt'].includes(key)) return ''
  if (['usedquota', 'totalquota', 'quotaused', 'quotatotal'].includes(name)) return 'quota'
  return metrics.get(key).unit || unit
}

// 用响应对象和字段名定位手动映射的源，避免同一笔钱既按自定义除数换算，
// 又以原始单位出现在卡片上。值相同但来源不同的两笔资金不能互相抵消。
function mappedNumbers (json, paths) {
  const mapped = new WeakMap()
  for (const path of paths) {
    if (!validatePath(path)) continue
    const body = path.replace(/^\$\./, '')
    const dot = body.lastIndexOf('.')
    const owner = dot < 0 ? json : getByPath(json, body.slice(0, dot))
    const leaf = body.slice(dot + 1)
    if (!isObject(owner) || decimal(own(owner, leaf)) === null) continue
    if (!mapped.has(owner)) mapped.set(owner, new Set())
    mapped.get(owner).add(normalName(leaf))
  }
  return mapped
}

export function discoverMetrics (json, paths = []) {
  const mapped = paths.length ? mappedNumbers(json, paths) : null
  const records = []
  const seen = new Map()
  const conflicts = new Set()
  let budget = MAX_VISITS
  let itemCount = 0

  function record (key, value, unit, group) {
    if (value === null || records.length >= MAX_ROWS) return
    const id = group + '/' + key + '/' + unit
    const prior = seen.get(id)
    if (prior) {
      if (prior.value !== value) conflicts.add(prior)
      return
    }
    const entry = { key, value, unit, group }
    seen.set(id, entry)
    records.push(entry)
  }

  function walk (value, container, inherited, parentGroup, depth, currencyKey = false) {
    if (depth > MAX_DEPTH || budget <= 0 || records.length >= MAX_ROWS) return
    if (Array.isArray(value)) {
      // 保留每个应用和币种的独立归属。绝不汇总可能分属不同单位的值。
      for (let i = 0; i < value.length && records.length < MAX_ROWS && budget > 0; i++) {
        budget--
        const item = own(value, String(i))
        if (!isObject(item)) continue
        let group = parentGroup
        if (value.length > 1) {
          if (itemCount >= MAX_ROWS) break
          group = 'item' + (++itemCount)
        }
        walk(item, container, inherited, group, depth + 1)
      }
      return
    }
    if (!isObject(value)) return
    const keys = Object.keys(value)
    budget -= keys.length + 1
    if (budget < 0 || (depth === 0 ? isBusinessFailure(value) : failedResponse(value, true))) return
    const node = new Map()
    const ignored = mapped?.get(value)
    for (const key of keys) {
      const name = normalName(key)
      if (name === '') continue
      // 同时出现 camelCase 和 snake_case 且值冲突时，不选择其中任意一项。
      const raw = own(value, key)
      node.set(name, node.has(name) && node.get(name) !== raw ? undefined : raw)
    }
    if (node.get('disabled') === true || node.get('expired') === true) return
    const unit = localUnit(node, container === 'quota' || container === 'quotas' ? 'quota' : inherited)
    if (currencyKey && unit !== inherited) return
    const group = parentGroup.startsWith('item') ? parentGroup : windowGroup(node, windows.get(container) || parentGroup)
    const branches = []
    // 仅余额和配额有多项组成，其余单值对象只读取 { value, currency } 这类包装。
    // 例如 requests.body 中的请求快照不属于响应的余额。
    const boxed = aliases.has(container) && container !== 'balance' && container !== 'quota'
    for (const [name, raw] of node) {
      if (raw == null || ignored?.has(name)) continue
      if (boxed && (typeof raw === 'object' || (name !== 'amount' && name !== 'value'))) continue
      // 有些钱包以币种代码作字典键。只在余额容器内识别，避免把汇率表当成资金。
      if (['balance', 'balances', 'wallet'].includes(container) && currencies.has(name.toUpperCase())) {
        const currency = name.toUpperCase()
        if (unit === null || (unit && unit !== currency)) continue
        if (isObject(raw)) walk(raw, 'balance', currency, group, depth + 1, true)
        else record('balance', decimal(raw), currency, group)
        continue
      }
      if (typeof raw === 'object') {
        if (name === 'amount' && node.get('object') === 'organization.costs.result' && isObject(raw)) {
          branches.push(['cost', raw])
        } else if (wrappers.has(name) || windows.has(name) ||
            (aliases.has(name) && isObject(raw))) branches.push([name, raw])
        continue
      }
      let key = fieldKey(name, container, node, unit)
      let fieldName = boxed ? container : name
      let fieldUnit = unit
      if (!key) {
        // 字段自带明确的 ISO 币种后缀（如 balance_usd），只接受已知金额名称。
        const code = name.slice(-3).toUpperCase()
        if (!currencies.has(code) || unit === null || (unit && unit !== code)) continue
        fieldName = name.slice(0, -3)
        key = aliases.get(fieldName)
        if (!monetaryKeys.has(key)) continue
        fieldUnit = code
      }
      fieldUnit = metricUnit(key, fieldName, fieldUnit)
      if (fieldUnit === null || (fieldUnit === '%' && !metrics.get(key).unit)) continue
      const lastWeek = fieldName.startsWith('last7d')
      if (lastWeek && group && group !== '7d') continue
      record(key, validValue(key, raw, fieldUnit, false), fieldUnit, lastWeek ? '7d' : group)
      if (records.length === MAX_ROWS) return
    }
    for (const [name, child] of branches) {
      walk(child, name, unit, group, depth + 1)
      if (budget <= 0 || records.length === MAX_ROWS) break
    }
  }

  walk(json, '', '', '', 0)
  const order = new Map([['', 0]])
  for (const row of records) {
    if (!order.has(row.group)) order.set(row.group, order.size)
  }
  return records.filter(row => !conflicts.has(row)).sort((a, b) =>
    order.get(a.group) - order.get(b.group) || metrics.get(a.key).rank - metrics.get(b.key).rank)
}
