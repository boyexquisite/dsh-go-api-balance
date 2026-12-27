import { timestamp } from './discovery.js'

// 只读本次成功响应的公开限流头。它们描述速率窗口，并不表示钱包余额，
// 也不能用 Retry-After 或供应商私有的重置格式来补位。
const limits = [
  ['requests', 'rateRequests', 'calls'],
  ['tokens', 'rateTokens', 'tokens'],
  ['project-tokens', 'rateProject', 'tokens'],
  ['requests', 'rateRequests', 'calls', true],
  ['tokens', 'rateClaudeTokens', 'tokens', true],
  ['input-tokens', 'rateInput', 'tokens', true],
  ['output-tokens', 'rateOutput', 'tokens', true],
].map(([scope, group, unit, claude]) => {
  const name = field => claude ? 'anthropic-ratelimit-' + scope + '-' + field : 'x-ratelimit-' + field + '-' + scope
  return { group, unit, claude, remaining: name('remaining'), total: name('limit'), reset: name('reset') }
})
const allowed = new Set(limits.flatMap(item => [item.remaining, item.total, item.reset]))
const invalid = Symbol('invalid')

function reader (headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return null
  if (headers instanceof Headers) return name => Headers.prototype.get.call(headers, name)
  const get = Object.getOwnPropertyDescriptor(headers, 'get')?.value
  if (typeof get === 'function') return name => get.call(headers, name)
  // 兼容普通对象。只读取白名单内的自有数据属性，不执行访问器；
  // 大小写不同的重复键也视为歧义，不用最后一个悄悄覆盖前一个。
  const values = new Map()
  for (const key of Object.keys(headers)) {
    const name = key.toLowerCase()
    if (!allowed.has(name)) continue
    const prop = Object.getOwnPropertyDescriptor(headers, key)
    values.set(name, values.has(name) || !prop || !Object.hasOwn(prop, 'value') ? invalid : prop.value)
  }
  return name => values.get(name)
}

function count (raw) {
  const value = typeof raw === 'string' && /^\d{1,16}$/.test(raw) ? Number(raw) : raw
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

// OpenAI 的 1s、6m0s 等是相对时长。固定单位、顺序和精度，裸数字没有
// 秒/毫秒语义。以抓取时刻为锚点，缓存回放时不会重新开始倒计时。
function resetAfter (raw, now) {
  if (typeof raw !== 'string' || !raw || !Number.isSafeInteger(now) || now < 946684800000) return null
  const parts = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)(?:\.(\d{1,3}))?s)?(?:(\d+)ms)?$/.exec(raw)
  if (!parts || (parts[5] && parts[6])) return null
  const [, days = '0', hours = '0', minutes = '0', seconds = '0', fraction = '', millis = '0'] = parts
  const ms = Number(days) * 86400000 + Number(hours) * 3600000 + Number(minutes) * 60000 +
    Number(seconds) * 1000 + Number(fraction.padEnd(3, '0')) + Number(millis)
  return Number.isSafeInteger(ms) ? timestamp(now + ms) : null
}

function resetDate (raw) {
  if (typeof raw !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/i.test(raw)) return null
  return timestamp(raw.toUpperCase())
}

export function rateMetrics (headers, now) {
  const get = reader(headers)
  const metrics = []
  if (!get) return { metrics }
  let incomplete = false
  function read (name, parse) {
    let raw
    try { raw = get(name) } catch { raw = invalid }
    if (raw == null) return null
    // Fetch 会用逗号合并重复的头。不要拆分或从带单位的文本中截取首个数字。
    if (typeof raw === 'string') {
      raw = raw.length <= 64 && !/[,\r\n]/.test(raw) ? raw.replace(/^[ \t]+|[ \t]+$/g, '') : invalid
    }
    const value = raw === invalid ? null : parse(raw, now)
    if (value === null) incomplete = true
    return value
  }
  const groups = new Map()
  for (const item of limits) {
    const { group, unit, claude } = item
    const remaining = read(item.remaining, count)
    const total = read(item.total, count)
    if (remaining === null && total === null) continue
    const reset = read(item.reset, claude ? resetDate : resetAfter)
    const previous = groups.get(group)
    // 两种协议都可能返回请求次数；不能把一个来源的余量和另一个来源的
    // 上限或重置拼在一起。完全相同仅显示一次，有冲突的组整体省略。
    if ((remaining !== null && total !== null && remaining > total) ||
        (previous && (previous.remaining !== remaining || previous.total !== total || previous.reset !== reset))) {
      incomplete = true
      groups.set(group, null)
    } else if (!groups.has(group)) groups.set(group, { unit, remaining, total, reset })
  }
  for (const [group, values] of groups) {
    if (!values) continue
    const { unit, remaining, total, reset } = values
    if (remaining !== null) metrics.push({ group, key: 'remaining', unit, value: remaining })
    if (total !== null) metrics.push({ group, key: 'total', unit, value: total })
    if (reset !== null) metrics.push({ group, key: 'resetAt', unit: '', value: reset })
  }
  return incomplete ? { metrics, incomplete } : { metrics }
}
