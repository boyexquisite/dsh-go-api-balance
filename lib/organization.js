// 组织报表的 data 是时间桶，results 是同一时间段按项目、模型等分组后的记录。
// https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage
// https://platform.claude.com/docs/en/manage-claude/usage-cost-api
import { decimal, isBusinessFailure, timestamp } from './discovery.js'
import { CURRENCY_CODES } from './format.js'

const MAX_ROWS = 5000
const currencies = new Set(CURRENCY_CODES)

function own (object, key) {
  return Object.getOwnPropertyDescriptor(object, key)?.value
}

function record (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !isBusinessFailure(value)
}

function incompleteReport () {
  return { metrics: [], incomplete: true }
}

function reportRows (json, vendor) {
  if (!record(json)) return null
  if (Object.hasOwn(json, 'has_more') && own(json, 'has_more') !== false) return null
  const next = own(json, 'next_page')
  if (next != null && next !== '') return null
  const buckets = own(json, 'data')
  if (!Array.isArray(buckets) || buckets.length > MAX_ROWS) return null
  const rows = []
  const periods = []
  for (let i = 0; i < buckets.length; i++) {
    const bucket = own(buckets, String(i))
    if (!record(bucket)) return null
    const results = own(bucket, 'results')
    if (!Array.isArray(results) || rows.length + results.length > MAX_ROWS) return null
    const start = own(bucket, vendor === 'openai' ? 'start_time' : 'starting_at')
    const end = own(bucket, vendor === 'openai' ? 'end_time' : 'ending_at')
    if (start !== undefined || end !== undefined) {
      const from = timestamp(start)
      const to = timestamp(end)
      if (from === null || to === null || from >= to) return null
      periods.push({ from, to })
    }
    for (let j = 0; j < results.length; j++) {
      const item = own(results, String(j))
      if (!record(item)) return null
      rows.push(item)
    }
  }
  // 允许旧格式不带时间。明确提供了时间时，跳过任意一个重叠的桶也无法保证合计正确。
  if (periods.length && periods.length !== buckets.length) return null
  periods.sort((a, b) => a.from - b.from)
  if (periods.some((period, i) => i && period.from < periods[i - 1].to)) return null
  return rows
}

// 先按相同的十进制位数累加，再将最终金额转换一次。保留带符号的账单调整和小数美分。
function addAmount (sum, value) {
  const [base, exponent = '0'] = String(value).split('e')
  const [integer, fraction = ''] = base.split('.')
  const scale = fraction.length - Number(exponent)
  const digits = Math.max(scale, sum.scale)
  sum.amount *= 10n ** BigInt(digits - sum.scale)
  sum.amount += BigInt(integer + fraction) * 10n ** BigInt(digits - scale)
  sum.scale = digits
}

function currencyCode (value) {
  return typeof value === 'string' && value.length <= 12 ? value.trim().toUpperCase() : ''
}

function costs (rows, vendor) {
  const byCurrency = new Map()
  const claude = vendor === 'anthropic'
  let incomplete = false
  for (const row of rows) {
    const amount = own(row, 'amount')
    if (!claude && !record(amount)) return incompleteReport()
    // Claude cost_report 的 amount 是美元的美分字符串。OpenAI 的币种跟随每笔 amount。
    const currency = own(claude ? row : amount, 'currency')
    const code = claude && currency === undefined ? 'USD' : currencyCode(currency)
    // 未知所属币种的漏项可能属于任一组，不能把其他条目合计当成完整报表。
    if (!/^[A-Z]{3}$/.test(code)) return incompleteReport()
    if (!claude && ((Object.hasOwn(row, 'currency') && currencyCode(own(row, 'currency')) !== code) ||
        (Object.hasOwn(amount, 'unit') && currencyCode(own(amount, 'unit')) !== code))) return incompleteReport()
    if (!currencies.has(code) || (claude && code !== 'USD')) {
      incomplete = true
      continue
    }
    if (!byCurrency.has(code)) byCurrency.set(code, { amount: 0n, scale: 0, valid: true })
    const sum = byCurrency.get(code)
    const value = decimal(claude ? amount : own(amount, 'value'))
    if (value === null) sum.valid = false
    else addAmount(sum, value)
  }
  const metrics = []
  for (const [unit, sum] of byCurrency) {
    const value = decimal(String(sum.amount) + 'e-' + (sum.scale + (claude ? 2 : 0)))
    if (!sum.valid || value === null) incomplete = true
    else metrics.push({ key: 'cost', unit, group: '', value })
  }
  return { metrics, incomplete }
}

// undefined 表示根本没提供这一项，null 表示给了但不可信。
function count (raw) {
  if (raw == null) return undefined
  const value = decimal(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function cacheWrites (row, claude) {
  const source = claude ? own(row, 'cache_creation') : row
  if (source == null) return undefined
  if (!record(source)) return null
  const total = claude ? undefined : count(own(row, 'input_cache_write_tokens'))
  const short = count(own(source, claude ? 'ephemeral_5m_input_tokens' : 'input_cache_write_30m_tokens'))
  const long = count(own(source, claude ? 'ephemeral_1h_input_tokens' : 'input_cache_write_12h_tokens'))
  if (short === null || long === null || total === null) return null
  if (short !== undefined && long !== undefined) {
    const sum = short + long
    return Number.isSafeInteger(sum) && (total === undefined || total === sum) ? sum : null
  }
  if (claude) return null
  const part = short ?? long
  if (part !== undefined && (total === undefined || total < part)) return null
  return total
}

function usage (rows, vendor) {
  const claude = vendor === 'anthropic'
  const columns = rows.map((row) => {
    const inputTokens = count(own(row, claude ? 'uncached_input_tokens' : 'input_tokens'))
    let cachedTokens = count(own(row, claude ? 'cache_read_input_tokens' : 'input_cached_tokens'))
    let cacheWriteTokens = cacheWrites(row, claude)
    // OpenAI 的 input_tokens 已包含缓存命中和写入。Claude 的 uncached_input_tokens 与两者独立。
    if (!claude && inputTokens != null) {
      if (cachedTokens > inputTokens) cachedTokens = null
      if (cacheWriteTokens > inputTokens) cacheWriteTokens = null
      if ((cachedTokens ?? 0) + (cacheWriteTokens ?? 0) > inputTokens) cachedTokens = cacheWriteTokens = null
    }
    return {
      inputTokens, outputTokens: count(own(row, 'output_tokens')), cachedTokens, cacheWriteTokens,
      // Claude 的 web_search_requests 是工具调用次数，不能当成模型请求数。
      requests: claude ? undefined : count(own(row, 'num_model_requests')),
    }
  })
  const metrics = []
  let incomplete = false
  for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'requests']) {
    if (columns.every((row) => row[key] === undefined)) continue
    let value = 0
    for (const row of columns) {
      if (row[key] == null || !Number.isSafeInteger(value + row[key])) {
        incomplete = true
        value = null
        break
      }
      value += row[key]
    }
    if (value !== null) metrics.push({ key, unit: key === 'requests' ? 'calls' : 'tokens', group: '', value })
  }
  return { metrics, incomplete: incomplete || !metrics.length }
}

export function organizationReport (json, vendor, type) {
  if (!['openai', 'anthropic'].includes(vendor) || !['cost', 'usage'].includes(type)) return incompleteReport()
  const rows = reportRows(json, vendor)
  if (!rows) return incompleteReport()
  // 没有时间桶或所有桶均无记录，不凭空填一行 0。明确的零值由下方各列独立保留。
  if (!rows.length) return { metrics: [], incomplete: false }
  return type === 'cost' ? costs(rows, vendor) : usage(rows, vendor)
}
