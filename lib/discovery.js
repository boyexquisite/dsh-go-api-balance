import { validatePath } from './extract.js'
import { BILLING_UNITS } from './format.js'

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
  for (const name of names.split(' ')) {
    const alias = normalName(name)
    if (alias) aliases.set(alias, key)
  }
}

field('available', '可用余额', 'Available balance', 'available_balance total_available_balance balance_available available_funds spendable_balance spendable_amount usable_balance 可用余额 可用资金 可用金额 可用餘額')
field('balance', '账户余额', 'Account balance', 'balance total_balance account_balance wallet_balance balance_amount current_balance remaining_balance user_balance account_funds 余额 账户余额 帐户余额 总余额 钱包余额 当前余额 剩余余额 餘額 帳戶餘額')
field('points', '剩余积分', 'Points left', 'points point_balance points_balance remaining_points points_remaining available_points points_left 积分 剩余积分 可用积分 积分余额', 'points')
field('remaining', '剩余额度', 'Remaining', 'remaining_amount amount_remaining amount_left remaining_credits credits_remaining monthly_credits monthly_remaining monthly_remaining_credits remaining_quota_amount credits_left credit_balance credits_balance available_credits available_quota_amount 剩余额度 可用额度 剩余金额 剩余点数')
field('quota', '剩余配额', 'Quota left', 'quota remaining_quota quota_remaining quota_left remain_quota available_quota 剩余配额 可用配额', 'quota')
field('calls', '剩余次数', 'Calls left', 'remaining_requests remaining_calls requests_remaining calls_remaining requests_left calls_left available_calls available_requests remaining_times 剩余次数 剩余调用次数 剩余请求数 可用次数', 'calls')
field('tokensLeft', '剩余 Token', 'Tokens left', '', 'tokens')
field('keyLimitRemaining', '密钥剩余限额', 'Key limit left', 'key_limit_remaining remaining_key_limit api_key_limit_remaining')
field('leftPct', '剩余比例', 'Remaining', 'remaining_percent remaining_percentage percent_remaining left_percent remaining_pct left_pct 剩余百分比', '%')
field('usedPct', '已用比例', 'Used', 'used_percent used_percentage percent_used usage_percent usage_percentage used_pct usage_pct 已用百分比 使用百分比', '%')
field('cash', '现金余额', 'Cash balance', 'cash_balance cash cash_amount account_cash_balance 现金余额 现金 现金金额')
field('topped', '充值余额', 'Top-up balance', 'topped_up_balance recharge_balance recharged_balance top_up_balance paid_balance 充值余额 充值金余额')
field('gift', '赠送余额', 'Gift balance', 'gift_balance gifted_balance granted_balance bonus_balance donated_balance promo_balance promotional_balance free_balance 赠送余额 赠金余额 赠金 赠送金余额 奖励余额')
field('voucher', '代金券', 'Vouchers', 'voucher_balance coupon_balance voucher_amount 代金券 代金券余额 优惠券余额')
field('monthCost', '本月花费', 'This month', 'monthly_cost month_cost monthly_spend month_spend cost_monthly month_to_date_cost 本月花费 本月费用 本月消费')
field('todayCost', '今日花费', 'Today', 'daily_cost today_cost daily_spend today_spend cost_today 今日花费 今日费用 今日消费 当日花费')
field('weekCost', '本周花费', 'This week', 'weekly_cost week_cost weekly_spend week_spend cost_weekly 本周花费 本周费用 本周消费')
field('cost', '花费', 'Cost', 'cost spend total_cost total_spend cumulative_cost last_7_days_cost last_7d_cost 花费 累计花费 总花费 总费用 累计消费')
field('used', '已用额度', 'Used', 'used_amount amount_used used_credits credits_used spent_amount used_quota quota_used quota_consumed used_points points_used spent_points 已用额度 已用配额 已用积分 已消耗额度')
field('total', '总额度', 'Total allowance', 'amount_total total_quota quota_total total_credits monthly_credits_granted total_points token_limit call_limit request_limit 额度总量 总额度 总配额 总积分')
field('granted', '累计发放额度', 'Credits granted', 'total_granted credits_granted 累计发放额度')
field('limit', '消费限额', 'Spend limit', 'spending_limit spend_limit key_limit 消费限额')
field('requests', '请求次数', 'Requests', 'request_count requests call_count num_requests num_model_requests total_requests total_calls calls_used used_calls requests_used last_7_days_calls last_7d_calls 请求次数 请求数 累计请求 调用次数 总调用次数 调用数', 'calls')
field('tokens', 'Token 用量', 'Tokens', 'total_tokens token_used tokens_used used_tokens token_count tokens_consumed token用量 总token数', 'tokens')
field('inputTokens', '输入 Token', 'Input tokens', 'input_tokens prompt_tokens total_input_tokens total_prompt_tokens 输入量 输入token 输入token数', 'tokens')
field('outputTokens', '输出 Token', 'Output tokens', 'output_tokens completion_tokens total_output_tokens total_completion_tokens 输出量 输出token 输出token数', 'tokens')
field('cachedTokens', '缓存命中 Token', 'Cached tokens', 'cached_tokens cache_read_input_tokens cache_hit_tokens prompt_cache_hit_tokens 缓存命中token', 'tokens')
field('reasoningTokens', '推理 Token', 'Reasoning tokens', 'reasoning_tokens thinking_tokens 推理token', 'tokens')
field('toolTokens', '工具输入 Token', 'Tool prompt tokens', '', 'tokens')
field('frozen', '冻结金额', 'Frozen', 'frozen_balance frozen_amount locked_balance 冻结金额 冻结余额 冻结资金')
field('credit', '可用授信', 'Available credit', 'credit_available available_credit available_credit_limit 可用授信 可用授信额度')
field('creditLimit', '授信总额', 'Credit limit', 'credit_limit 授信总额 授信额度')
field('resetAt', '重置时间', 'Resets at', 'reset_at resets_at reset_time next_reset_time next_reset_at reset_timestamp 重置时间 下次重置时间')
field('expiresAt', '到期时间', 'Expires at', 'expires_at expire_at expire_time expiry_time expiration_time expiration_at valid_until 到期时间 过期时间')
field('resetAfter', '距离重置', 'Resets in', 'reset_after_seconds reset_in_seconds resets_in_seconds seconds_until_reset')
field('availableFlag', '可用状态', 'Availability', 'is_available available_flag 可用状态 是否可用')

// 供已确认协议的适配器使用。通用扫描不把同名的原始字段直接映射到这些键。
field('spent', '实际扣费', 'Charged', '')
field('keyLimit', '密钥限额', 'Key limit', '')
field('walletTotal', '总余额', 'Total balance', '')
field('budget', '预算', 'Budget', '')
field('estimatedCost', '标价用量', 'List cost', '')
field('cacheWriteTokens', '缓存写入 Token', 'Cache write tokens', 'cache_creation_input_tokens cache_creation_tokens cache_write_tokens input_cache_write_tokens 缓存写入token', 'tokens')
field('includingCredit', '含授信可用额', 'Available including credit', '')
field('otherBalance', '其他余额', 'Other balance', '')
field('overdue', '欠费金额', 'Overdue amount', 'arrears_balance owe_amount overdue_amount 欠费金额')
field('income', '收益转入余额', 'Transferred income', '')
field('temporaryCredit', '临时信用额度', 'Temporary credit', '')
field('creditBeforeFreeze', '冻结前可用授信', 'Credit before holds', '')
field('bankCredit', '网商银行信用额度', 'MYbank credit limit', '')
field('quotaLimit', 'Quota 限额', 'Quota limit', '')
field('earmarked', '专款余额', 'Earmarked funds', '')
field('reward', '奖励余额', 'Rewards', '')
field('deposit', '保证金', 'Deposit', '')
field('allocatable', '可拨款余额', 'Allocatable funds', '')
field('unlimitedAllowance', '订阅额度', 'Subscription allowance', '')

const currencies = new Set(BILLING_UNITS)
const monetaryKeys = new Set([
  'available', 'balance', 'cash', 'topped', 'gift', 'voucher', 'frozen', 'credit',
  'monthCost', 'todayCost', 'weekCost', 'cost', 'keyLimitRemaining', 'limit', 'creditLimit',
])
const units = new Set(['', ...currencies, 'points', 'calls', 'tokens', 'quota', '%'])
const unitAliases = new Map([
  ['US$', 'USD'], ['CN¥', 'CNY'], ['CN￥', 'CNY'], ['JP¥', 'JPY'], ['JP￥', 'JPY'], ['€', 'EUR'], ['£', 'GBP'],
  ['HK$', 'HKD'], ['NT$', 'TWD'], ['S$', 'SGD'], ['CA$', 'CAD'], ['AU$', 'AUD'], ['₽', 'RUB'], ['₹', 'INR'],
  ['RMB', 'CNY'], ['元', 'CNY'], ['人民币', 'CNY'], ['人民币元', 'CNY'], ['美元', 'USD'], ['美金', 'USD'], ['欧元', 'EUR'],
  ['英镑', 'GBP'], ['日元', 'JPY'], ['日圆', 'JPY'], ['港元', 'HKD'], ['港币', 'HKD'], ['新台币', 'TWD'],
  ['新加坡元', 'SGD'], ['韩元', 'KRW'], ['印度卢比', 'INR'], ['加拿大元', 'CAD'], ['澳元', 'AUD'],
  ['CREDIT', 'points'], ['CREDITS', 'points'], ['POINT', 'points'], ['PTS', 'points'], ['积分', 'points'], ['点数', 'points'],
  ['REQUEST', 'calls'], ['REQUESTS', 'calls'], ['CALL', 'calls'], ['次', 'calls'], ['次数', 'calls'],
  ['请求', 'calls'], ['请求数', 'calls'], ['调用次数', 'calls'], ['请求次数', 'calls'], ['调用', 'calls'],
  ['TOKEN', 'tokens'], ['TOKEN数', 'tokens'], ['令牌', 'tokens'], ['配额', 'quota'], ['PERCENT', '%'], ['百分比', '%'],
])
for (const unit of units) unitAliases.set(unit.toUpperCase(), unit)

const windows = new Map([
  ['primarywindow', 'primary'], ['secondarywindow', 'secondary'], ['rolling', 'primary'],
  ['fivehour', '5h'], ['fivehours', '5h'], ['5h', '5h'], ['fivehourwindow', '5h'], ['5小时', '5h'],
  ['7d', '7d'], ['sevendays', '7d'], ['7days', '7d'], ['7天', '7d'], ['30d', '30d'], ['30days', '30d'], ['30天', '30d'],
  ['daily', 'day'], ['today', 'day'], ['weekly', 'week'], ['monthly', 'month'],
  ['每日', 'day'], ['本周', 'week'], ['本月', 'month'],
])
const groups = new Set([
  '', 'account', 'key', 'today', 'total', '1d', '30d', 'plan', 'paygo', 'effective', 'byok', 'individual', ...windows.values(),
  'rateRequests', 'rateTokens', 'rateProject', 'rateClaudeTokens', 'rateInput', 'rateOutput',
  ...Array.from({ length: MAX_ROWS }, (_, i) => 'item' + (i + 1)),
])
const wallets = new Set([
  'wallet', 'wallets', 'walletinfo', 'balanceinfos', 'balanceinfo', 'balances', 'funds', '钱包', '账户资金',
])
const rateLimits = new Set(['ratelimit', 'ratelimits', 'ratelimitinfo'])
const windowLists = new Set([...rateLimits, 'window', 'windows', 'windowlimits', 'quotawindows'])
const tokenDetails = new Set(['prompttokensdetails', 'completiontokensdetails', 'inputtokensdetails', 'outputtokensdetails'])
const wrappers = new Set([
  ...wallets, ...windowLists, ...tokenDetails,
  'data', 'payload', 'response', 'result', 'results', 'body', 'report', 'summary', 'info',
  'account', 'accounts', 'accountinfo', 'billing', 'billinginfo', 'billingsummary', 'credits', 'creditgrants',
  'creditsummary', 'quotas', 'quotainfo', 'items', 'application', 'applications', 'billingaccount',
  'financial', 'financials', 'metrics', 'stats', 'spending', 'costsummary',
  'usage', 'usagemetadata', 'usagesummary', 'usagestats', 'costs', 'costreport', 'subscription', 'subscriptions',
  'limits', 'breakdown', '数据', '用量', '订阅', '账单', '额度', '配额', '用量统计', '账户信息',
])
const walletFields = new Map([
  ['total', 'balance'], ['amount', 'balance'], ['value', 'balance'], ['总额', 'balance'], ['金额', 'balance'],
  ['gift', 'gift'], ['bonus', 'gift'], ['赠送', 'gift'], ['奖励', 'gift'], ['frozen', 'frozen'], ['冻结', 'frozen'],
  ['recharge', 'topped'], ['topup', 'topped'], ['topped', 'topped'], ['充值', 'topped'],
  ['voucher', 'voucher'], ['coupon', 'voucher'], ['优惠券', 'voucher'], ['可用', 'available'],
])
const intrinsicUnits = new Map([
  ['usedquota', 'quota'], ['totalquota', 'quota'], ['quotaused', 'quota'], ['quotatotal', 'quota'],
  ['quotaconsumed', 'quota'], ['已用配额', 'quota'], ['总配额', 'quota'], ['tokenlimit', 'tokens'],
  ['usedpoints', 'points'], ['pointsused', 'points'], ['spentpoints', 'points'], ['totalpoints', 'points'],
  ['已用积分', 'points'], ['总积分', 'points'], ['calllimit', 'calls'], ['requestlimit', 'calls'],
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

// 比较十进制有效位和数量级，拒绝 Number() 舍入后才变成整数、零或其它数值的字符串。
// 忽略无意义的前导/尾随零，接受小额科学计数法和安全整数。
function significant (text) {
  const [base, exponent = '0'] = text.replace(/^[+-]/, '').split(/[eE]/)
  const digits = base.replace('.', '').replace(/^0+/, '')
  if (!digits) return ''
  const places = base.includes('.') ? base.length - base.indexOf('.') - 1 : 0
  return digits.replace(/0+$/, '') + 'e' + (Number(exponent) + digits.length - places)
}

export function decimal (raw) {
  if (typeof raw === 'string') {
    if (raw.length > 64) return null
    const text = raw.trim()
    if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d{1,3})?$/.test(text)) return null
    raw = Number(text)
    if (!Number.isFinite(raw) || significant(text) !== significant(String(raw))) return null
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
    if (!nested && (k === 'status' || k === 'code') && (v === false || statusText(v) === 'false')) return true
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
  return ['data', 'payload', 'result', 'response', 'Data', 'Response', 'Result', 'ResponseMetadata'].some(key => failedResponse(own(json, key), true))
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

const moneyOnly = new Set([
  'cash', 'topped', 'gift', 'voucher', 'frozen', 'credit', 'creditLimit', 'includingCredit', 'otherBalance',
])
const minorKeys = new Set(['available', 'cash', 'income', 'gift', 'frozen', 'overdue', 'creditLimit', 'credit',
  'temporaryCredit', 'creditBeforeFreeze'])
const costKeys = new Set(['cost', 'todayCost', 'weekCost', 'monthCost', 'spent', 'estimatedCost'])
const metadata = new Set(['availableFlag', 'unlimitedAllowance', 'resetAt', 'resetAfter', 'expiresAt'])

function validUnit (key, unit) {
  const spec = metrics.get(key)
  if (unit === 'minor') return minorKeys.has(key)
  if (!spec || !units.has(unit)) return false
  if (spec.unit) return unit === spec.unit
  if (metadata.has(key)) return unit === ''
  if (unit === '%') return false
  if (!unit || currencies.has(unit)) return true
  if (moneyOnly.has(key)) return false
  if (costKeys.has(key)) return unit === 'points' || unit === 'quota'
  return true
}

function validValue (key, raw, unit, fromCache) {
  if (key === 'unlimitedAllowance') return raw === true ? true : null
  if (key === 'availableFlag') return typeof raw === 'boolean' ? raw : null
  if (fromCache && typeof raw !== 'number') return null
  if (key === 'expiresAt' || key === 'resetAt') return timestamp(raw)
  const n = decimal(raw)
  if (n === null) return null
  if (unit === '%' && (n < 0 || n > 100)) return null
  if ((unit === 'calls' || unit === 'tokens' || key === 'resetAfter') && (!Number.isSafeInteger(n) || n < 0)) return null
  if (key === 'resetAfter' && n >= 7258118400) return null
  return n
}

// 缓存仍然是不受信任的输入。重建四个字段，不能直接把整行数据透传给 App。
export function normalizeMetrics (rows) {
  if (!Array.isArray(rows)) return []
  const out = []
  const seen = new Map()
  const conflicts = new Set()
  for (let i = 0; i < Math.min(rows.length, MAX_ROWS); i++) {
    const row = own(rows, String(i))
    if (!isObject(row)) continue
    const key = own(row, 'key')
    const spec = metrics.get(key)
    if (!spec) continue
    const group = own(row, 'group') ?? ''
    const unit = own(row, 'unit') ?? spec.unit
    if (!groups.has(group) || !validUnit(key, unit)) continue
    if (group.startsWith('rate') && key !== 'resetAt' &&
        (!['remaining', 'total'].includes(key) || unit !== (group === 'rateRequests' ? 'calls' : 'tokens'))) continue
    const value = validValue(key, own(row, 'value'), unit, true)
    if (value === null) continue
    const id = group + '/' + key + '/' + unit
    if (seen.has(id)) {
      if (seen.get(id).value !== value) conflicts.add(seen.get(id))
      continue
    }
    const entry = { key, value, unit, group }
    seen.set(id, entry)
    out.push(entry)
  }
  return out.filter(row => !conflicts.has(row))
}

// 已知单位返回标准代号。未知单位保留无单位的原值，已知缩放单位返回 null，
// 由能确认协议比例的适配器处理，通用层不折算。
export function unitOf (value) {
  if (typeof value !== 'string' || value.length > 48) return ''
  const text = value.trim().toUpperCase()
  const known = unitAliases.get(text)
  if (known !== undefined) return known
  if (/^(?:CNY[_ -]?)?FEN$/.test(text)) return null
  return /MICRO|MILLI|MILLS?|NANO|CENT|SUBUNIT|MINOR|[Μµ¢]|^U?USD[0-9]|^U?USD[_ -]?(K|M)$|^UUSD$|^MUSD$|分|角|厘|微|毫/.test(text) ? null : ''
}

const scaling = ['scale', 'amountscale', 'currencyscale', 'divisor', 'multiplier']
const amountUnits = ['unit', 'currency', 'currencycode', 'currencyunit', 'moneyunit', 'amountunit', 'billingcurrency', '币种', '货币', '单位', '金额单位']
const scaleFlags = ['iscents', 'isminorunit', 'inminorunits', 'inmicros', 'ismicros']

function mergeUnit (found, candidate) {
  if (found === undefined || found === candidate) return candidate
  return null
}

function declaredUnit (value) {
  if (!isObject(value)) return value === undefined ? null : unitOf(value)
  // 有些服务用 currency: { code: 'USD' }，内部说明等其它字段不能作为金额来源。
  if (['scale', 'divisor', 'multiplier'].some(key => own(value, key) !== undefined && decimal(own(value, key)) !== 1)) return null
  let found
  for (const key of ['code', 'unit', 'currency', 'currency_code', 'currencyCode']) {
    const raw = own(value, key)
    if (raw !== undefined) found = mergeUnit(found, unitOf(raw))
  }
  return found === undefined ? '' : found
}

function localUnit (node, inherited, rate) {
  // 上层明确声明缩放或冲突时，子对象内单独一个 currency 不能把原始量变成元。
  if (inherited === null) return null
  // 子项自带未知单位时，不能沿用外层的货币。service 只读 unit，不遍历其它资料。
  if (scaling.some(key => node.has(key) && decimal(node.get(key)) !== 1)) return null
  if (scaleFlags.some(key => node.has(key) && node.get(key) !== false && decimal(node.get(key)) !== 0)) return null
  const service = node.get('service')
  let found
  if (isObject(service) && own(service, 'unit') !== undefined) found = declaredUnit(own(service, 'unit'))
  for (const key of amountUnits) {
    if (node.has(key)) found = mergeUnit(found, declaredUnit(node.get(key)))
  }
  for (const key of ['currencysymbol', 'symbol']) {
    const symbol = unitOf(node.get(key))
    if (symbol !== '') found = mergeUnit(found, symbol)
  }
  if (rate) {
    for (const key of ['type', 'resource', 'metric', 'limittype']) {
      const resource = unitOf(node.get(key))
      if (resource === 'calls' || resource === 'tokens') found = mergeUnit(found, resource)
    }
  }
  return found === undefined ? inherited : found
}

const windowSeconds = new Map([[18000, '5h'], [604800, '7d'], [86400, 'day'], [2592000, '30d']])
function windowGroup (node, fallback) {
  const seconds = decimal(node.get('limitwindowseconds') ?? node.get('windowseconds') ?? node.get('periodseconds'))
  let group = windowSeconds.get(seconds)
  for (const key of ['window', 'windowtype', 'period', 'interval', 'duration']) {
    const text = statusText(node.get(key))
    const named = windows.get(normalName(text)) || (['day', 'week', 'month', '1d'].includes(text) ? text : '')
    if (named) {
      if (group && group !== named) return fallback
      group = named
    }
  }
  return group || fallback
}

const pagers = ['page', 'pages', 'offset', 'pagesize', 'perpage', 'cursor', 'nextcursor', 'items', 'hasmore']
const quotaContainers = new Set(['subscription', 'subscriptions', 'quota', 'quotas', 'quotainfo', 'limits', '额度', '配额', '订阅'])
const creditContainers = new Set(['credits', 'creditsummary', 'creditgrants'])
const usageContainers = new Set(['usage', 'usagesummary', 'usagestats', '用量', '用量统计'])
const tokenBalances = new Set(['remainingtokens', 'tokensremaining', 'tokensleft', 'availabletokens', 'tokenbalance', '剩余token', '可用token'])
const authFields = ['accesstoken', 'refreshtoken', 'token', 'authtoken', 'apikey', 'bearer', 'authorization', 'sessiontoken']

function isWallet (container) {
  return wallets.has(container) || aliases.get(container) === 'balance'
}

// Gemini 的 usageMetadata 独立于模型输出，不能遍历 candidates、提示词或工具参数。
// totalTokenCount 已是总量，思考和缓存字段只分列，不再相加。
const geminiTokens = new Map([
  ['totaltokencount', 'tokens'], ['prompttokencount', 'inputTokens'], ['candidatestokencount', 'outputTokens'],
  ['cachedcontenttokencount', 'cachedTokens'], ['thoughtstokencount', 'reasoningTokens'], ['tooluseprompttokencount', 'toolTokens'],
])

function fieldKey (name, container, node, unit, rate) {
  if (container === 'usagemetadata') return geminiTokens.get(name)
  const key = aliases.get(name)
  if (tokenDetails.has(container)) return key === 'cachedTokens' || key === 'reasoningTokens' ? key : undefined
  if (key) {
    if (key === 'expiresAt' && authFields.some(field => node.has(field))) return undefined
    if (key === 'availableFlag' && rate) return undefined
    return key
  }
  const paged = pagers.some(field => node.has(field))
  const grants = creditContainers.has(container) || node.has('totalgranted') ||
    (node.has('totalused') && node.has('totalavailable')) || node.get('object') === 'credit_summary'
  const typed = rate || grants || quotaContainers.has(container) || windows.has(container) || windowLists.has(container) ||
    (unit && node.has('remaining') && node.has('used'))
  const wallet = isWallet(container)
  if (name === 'totalavailable' && grants) return 'remaining'
  if (name === 'totalused' && (grants || quotaContainers.has(container))) return 'used'
  if (tokenBalances.has(name)) return 'tokensLeft'
  if (name === 'available') {
    if (typeof node.get(name) === 'boolean') return rate ? undefined : 'availableFlag'
    if (typed || (unit && !currencies.has(unit))) return 'remaining'
    if (wallet || unit || node.has('balance') || node.has('cashbalance')) return 'available'
  }
  if (wallet && walletFields.has(name) && !(name === 'total' && paged)) return walletFields.get(name)
  if (name === 'amount' || name === 'value' || name === '金额') {
    if (tokenBalances.has(container)) return 'tokensLeft'
    if (container === 'quota' && unit && unit !== 'quota') return 'remaining'
    return aliases.get(container)
  }
  if (name === 'tokens' && usageContainers.has(container)) return 'tokens'
  if (name === 'calls' && usageContainers.has(container)) return 'requests'
  if (name === 'endtime' && (container === 'subscription' || container === '订阅')) return 'expiresAt'
  // 频率限制不是密钥消费限额。分页/总数不参与额度判断。
  if (paged) return undefined
  if (name === 'limitremaining') return rate || windowLists.has(container) ? 'remaining' : 'keyLimitRemaining'
  if (name === 'limit' && (rate || windowLists.has(container) || container === 'limits')) return 'total'
  if (name === 'limit' && (node.has('limitremaining') || node.has('limitreset'))) return 'limit'
  if (name === 'remaining' && (typed || unit)) return 'remaining'
  if (name === 'used' && (typed || (unit && node.has('remaining')))) return 'used'
  if (name === 'cap' && typed) return rate ? 'total' : 'limit'
  if (name === 'total' && typed) return 'total'
  if (name === 'totalamount' && (typed || node.has('usedamount') || node.has('remainingamount'))) return 'total'
  if (!rate && (node.has('limitremaining') || node.has('limitreset') || currencies.has(unit))) {
    if (name === 'usagedaily') return 'todayCost'
    if (name === 'usageweekly') return 'weekCost'
    if (name === 'usagemonthly') return 'monthCost'
    if (name === 'usage') return 'cost'
  }
  return undefined
}

function metricUnit (key, name, unit, node, boxed) {
  if (metadata.has(key)) return ''
  const intrinsic = intrinsicUnits.get(name) || metrics.get(key).unit
  if (intrinsic) {
    if (intrinsic === 'points' && (unit === null ||
        [name + 'unit', name + 'currency'].some(field => node.has(field) && declaredUnit(node.get(field)) !== 'points') ||
        [name + 'scale', name + 'divisor', name + 'multiplier'].some(field => node.has(field) && decimal(node.get(field)) !== 1))) return null
    // 同一响应可以同时有美元和 Token；单个数值盒内的显式单位必须与字段匹配。
    if (boxed && amountUnits.some(field => node.has(field)) && unit !== intrinsic) return null
    return intrinsic
  }
  const kind = costKeys.has(key) ? 'cost' : key === 'balance' || key === 'available' || moneyOnly.has(key) ? 'balance' : name
  for (const prefix of new Set([kind, name])) {
    for (const suffix of ['scale', 'divisor', 'multiplier']) {
      if (node.has(prefix + suffix) && decimal(node.get(prefix + suffix)) !== 1) return null
    }
    for (const field of [prefix + 'unit', prefix + 'currency']) {
      if (node.has(field)) unit = mergeUnit(unit === '' ? undefined : unit, declaredUnit(node.get(field)))
    }
  }
  return unit
}

// 用响应对象和字段名定位手动映射的源，避免同一笔钱既按自定义除数换算，
// 又以原始单位出现在卡片上。值相同但来源不同的两笔资金不能互相抵消。
function mappedNumbers (json, paths) {
  const mapped = new WeakMap()
  for (const path of paths) {
    if (!validatePath(path)) continue
    const parts = path.replace(/^\$\./, '').replace(/\[(\d+)\]/g, '.$1').split('.')
    const leaf = parts.pop()
    let owner = json
    for (const part of parts) {
      if (!owner || typeof owner !== 'object') break
      owner = own(owner, /^\d+$/.test(part) ? String(Number(part)) : part)
    }
    if (!isObject(owner) || decimal(own(owner, leaf)) === null) continue
    if (!mapped.has(owner)) mapped.set(owner, new Set())
    mapped.get(owner).add(normalName(leaf))
  }
  return mapped
}

const walletBoxes = new Map([
  ['available', 'availablebalance'], ['balance', 'balance'], ['gift', 'giftbalance'],
  ['topped', 'toppedupbalance'], ['voucher', 'voucherbalance'], ['frozen', 'frozenbalance'],
])

// 单一窗口有明确周期才替换数组序号，重复周期的两项不能共用重置时间。
function orderRows (rows, windowItems) {
  const reserved = new Set(rows.map(row => row.group))
  const counts = new Map()
  for (const value of windowItems.values()) counts.set(value, (counts.get(value) || 0) + 1)
  const order = new Map([['', 0]])
  const main = new Set()
  for (const row of rows) {
    const window = windowItems.get(row.group)
    if (window && counts.get(window) === 1 && !reserved.has(window)) row.group = window
    if (!order.has(row.group)) order.set(row.group, order.size)
    if (row.key === 'available' || row.key === 'balance') main.add(row.group)
  }
  // 先排账户余额所在组，再按组内字段优先级截断，避免前面的统计字段挤掉主金额。
  return rows.sort((a, b) => Number(main.has(b.group)) - Number(main.has(a.group)) ||
    order.get(a.group) - order.get(b.group) || metrics.get(a.key).rank - metrics.get(b.key).rank).slice(0, MAX_ROWS)
}

export function discoverMetrics (json, paths = []) {
  const mapped = Array.isArray(paths) && paths.length ? mappedNumbers(json, paths.slice(0, MAX_ROWS)) : null
  const records = []
  const seen = new Map()
  const conflicts = new Set()
  const windowItems = new Map()
  let budget = MAX_VISITS
  let itemCount = 0

  function record (key, value, unit, group) {
    if (value === null) return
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

  function walk (value, container, inherited, parentGroup, depth, parentRate = false, locked = false, arrayWindow = false) {
    if (depth > MAX_DEPTH || budget <= 0) return
    if (Array.isArray(value)) {
      const windowList = windowLists.has(container) && !parentGroup.startsWith('item')
      for (let i = 0; i < value.length && budget > 0; i++) {
        budget--
        const item = own(value, String(i))
        if (!isObject(item)) continue
        let group = parentGroup
        if (value.length > 1) {
          if (itemCount >= MAX_ROWS) break
          group = 'item' + (++itemCount)
        }
        walk(item, container, inherited, group, depth + 1, parentRate, locked, windowList)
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
      const raw = own(value, key)
      node.set(name, node.has(name) && node.get(name) !== raw ? undefined : raw)
    }
    if (node.get('disabled') === true || node.get('expired') === true) return
    const rate = parentRate || rateLimits.has(container) ||
      (node.has('limit') && (node.has('remaining') || node.has('limitremaining')) && ['calls', 'tokens'].includes(unitOf(node.get('unit'))))
    const fallback = ['quota', 'quotas', '配额'].includes(container) ? 'quota' : rate && !parentRate ? '' : inherited
    const unit = localUnit(node, fallback, rate)
    if (locked && unit !== inherited) return
    const item = parentGroup.startsWith('item')
    const period = windowGroup(node, windows.get(container) || '')
    if (arrayWindow && item && period) windowItems.set(parentGroup, period)
    const group = item ? parentGroup : period || parentGroup
    const wallet = isWallet(container)
    const boxed = (aliases.has(container) && !wallet && container !== 'quota') || tokenBalances.has(container)
    const branches = []
    for (const [name, raw] of node) {
      if (raw == null || ignored?.has(name)) continue
      if (container === 'usagemetadata' && !geminiTokens.has(name)) continue
      const amountField = name === 'amount' || name === 'value' || name === '金额'
      if (boxed && !amountField) continue
      // 只在钱包容器内读取币种字典，不会将汇率表当作余额。
      if (wallet && currencies.has(name.toUpperCase())) {
        const currency = name.toUpperCase()
        // all 和 try 也可能是“全部”或试用字段，字典键只认这两个代码的大写形式。
        if (['ALL', 'TRY'].includes(currency) && !Object.hasOwn(value, currency)) continue
        if (unit === null || (unit && unit !== currency)) continue
        if (isObject(raw)) branches.push(['balance', raw, currency, true])
        else record('balance', decimal(raw), currency, group)
        continue
      }
      if (typeof raw === 'object') {
        if (tokenDetails.has(container) || (name === 'body' && container && container !== 'response')) continue
        if (aliases.get(name) === 'expiresAt' && authFields.some(field => node.has(field))) continue
        if (amountField && isObject(raw) && (boxed || wallet || container === 'quota')) {
          // 数值盒可以再套 amount/value，但不能借 requests.body 等路径访问请求快照。
          branches.push([wallet ? 'balance' : container, raw, unit, unit !== ''])
        } else if (name === 'amount' && node.get('object') === 'organization.costs.result' && isObject(raw)) {
          branches.push(['cost', raw, unit])
        } else if (rate && ['tokens', 'requests', 'calls'].includes(name) && isObject(raw)) {
          branches.push(['ratelimit', raw, unitOf(name), true])
        } else if (wallet && walletFields.has(name) && isObject(raw)) {
          branches.push([walletBoxes.get(walletFields.get(name)), raw, unit])
        } else if (name === 'available' && (wallet || currencies.has(unit)) && isObject(raw)) {
          branches.push(['availablebalance', raw, unit])
        } else if (wrappers.has(name) || windows.has(name) || (tokenBalances.has(name) && isObject(raw)) ||
                   (aliases.has(name) && (isObject(raw) || isWallet(name)))) {
          const declared = aliases.get(name)
          const direction = declared && !metadata.has(declared) && !metrics.get(declared)?.unit
            ? metricUnit(declared, name, unit, node, false) : unit
          if (declared === 'points' && metricUnit(declared, name, unit, node, false) === null) continue
          branches.push([name, raw, direction])
        }
        continue
      }
      let key = fieldKey(name, container, node, unit, rate)
      let fieldName = boxed ? container : name
      let fieldUnit = unit
      if (!key) {
        if (tokenDetails.has(container)) continue
        const code = name.slice(/usd[tc]$/.test(name) ? -4 : -3).toUpperCase()
        if (code === 'ALL' || code === 'TRY') continue
        if (!currencies.has(code) || unit === null || (unit && unit !== code)) continue
        fieldName = name.slice(0, -code.length)
        key = aliases.get(fieldName)
        if (!monetaryKeys.has(key)) continue
        fieldUnit = code
      }
      fieldUnit = metricUnit(key, fieldName, fieldUnit, node, boxed)
      if (!validUnit(key, fieldUnit)) continue
      const lastWeek = fieldName.startsWith('last7d')
      if (lastWeek && group && group !== '7d') continue
      record(key, validValue(key, raw, fieldUnit, false), fieldUnit, lastWeek ? '7d' : group)
    }
    for (const [name, child, childUnit, fixed] of branches) {
      walk(child, name, childUnit, group, depth + 1, rate, fixed)
      if (budget <= 0) break
    }
  }

  walk(json, '', '', '', 0)
  return orderRows(records.filter(row => !conflicts.has(row)), windowItems)
}
