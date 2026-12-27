// 展示层格式化：金额、时间、用量。纯函数，不联网。

/** 控制字符（含 C0/C1、换行、U+2028/2029、双向控制符与 BOM）；显示前统一收口。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g

/**
 * 单行、空白折叠、限长的展示文本。口径与 dsh-go-token-usage/lib/view.js 的
 * sanitizeLabel 一致：远端返回的 detail/usage 文本与用户配置的 name 不能带控制符/
 * 双向覆盖符进原生视图。
 */
export function sanitizeLabel (value, max) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  const cleaned = text.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim()
  if (!Number.isFinite(max) || max <= 0) return cleaned
  const chars = [...cleaned]
  return chars.length <= max ? cleaned : chars.slice(0, max).join('')
}

// 旧版缓存只保证结果带布尔 ok。损坏的单位不能拿来参与换算，
// 也不能因为隐式数值转换抛错而挡住同一面板里的其他服务。
export function validCachedUnit (unit) {
  if (unit == null) return true
  if (typeof unit !== 'object' || Array.isArray(unit)) return false
  for (const factor of [unit.divisor, unit.multiplier]) {
    if (factor != null && (!Number.isFinite(factor) || factor <= 0)) return false
  }
  return (unit.decimals == null || (Number.isInteger(unit.decimals) && unit.decimals >= 0 && unit.decimals <= 4)) &&
    (unit.symbol == null || (typeof unit.symbol === 'string' && unit.symbol === sanitizeLabel(unit.symbol, 8)))
}

function positiveFactor (value) {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) && number > 0 ? number : 1
}

// 0–4 位小数，非法值回落（查询结果/展示用；不接受小数输入——`3.7` 位小数没有意义）。
// 注意：config.js 里另有一份同名函数，**故意不合并**。那一份是保存路径的输入收口：
// 会把 `3.7` 取整成 4、把超范围的 `4.9` 报成错误、把 `null` 当「没填」回落 2。
// 换成本函数的话 `4.9` 会从「报错」变成「静默存成 2」、`0.4` 从「存 0」变成「存 2」、
// `true` 从「报错」变成「存 1」——全是保存行为的变化。两处口径各自被测试钉住，见
// test/config.test.js「decimals 两层口径」。这里只保证「显示用的位数」永远合法。
export function normalizeDecimals (value, fallback = 2) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 0 || number > 4) return fallback
  return number
}

function pad2 (value) {
  return value < 10 ? `0${value}` : String(value)
}

const numberFormats = new Map()
function numericFormat (min, max) {
  const key = min + '/' + max
  let format = numberFormats.get(key)
  if (!format) {
    format = new Intl.NumberFormat('en-US', { minimumFractionDigits: min, maximumFractionDigits: max })
    numberFormats.set(key, format)
  }
  return format
}

function groupDigits (value, decimals) {
  // -0 归一成 0，避免显示 -¥0.00。
  const number = Object.is(value, -0) ? 0 : value
  const abs = Math.abs(number)
  // toFixed 在 >=1e21 时返回科学计数法（没有小数点），单独处理避免拼出 undefined。
  if (abs >= 1e21) {
    const text = abs.toExponential(decimals)
    return number < 0 ? `-${text}` : text
  }
  // Intl 按十进制金额四舍五入。1.005 用二进制 toFixed 会变成 1.00。
  const digits = numericFormat(decimals, decimals).format(abs)
  return number < 0 && /[1-9]/.test(digits) ? '-' + digits : digits
}

// 自动识别没有用户指定的小数位。保留接口返回的微单位，低于百万分之一也不抹成零。
export function formatMeasured (number, unit) {
  if (!Number.isFinite(number)) return '—'
  const symbol = symbolForCurrency(unit)
  const min = currencyDecimals(unit)
  const abs = Math.abs(number)
  const digits = smallAmount(abs, 6) ?? numericFormat(min, 6).format(abs)
  const gap = /^[A-Z]{3,4}$/.test(symbol) ? ' ' : ''
  return (number < 0 ? '-' : '') + symbol + gap + digits
}

// 单次 API 用量经常低于一分钱。小额多保留有效位，避免把欠费或
// 尚有余量显示成 0。更小的数保留科学计数法，避免出现很长的零串。
function smallAmount (value, places) {
  if (value === 0 || Math.abs(value) >= 10 ** -places) return null
  const needed = Math.max(places, Math.min(8, 2 - Math.floor(Math.log10(Math.abs(value)))))
  if (Math.abs(value) < 1e-8) return trimZeros(value.toExponential(2))
  const digits = trimZeros(value.toFixed(needed))
  return digits === '0' ? trimZeros(value.toExponential(2)) : digits
}

function asDate (value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || number <= 0) return null
  const date = new Date(number)
  return Number.isNaN(date.getTime()) ? null : date
}

function referenceDate (now) {
  if (now instanceof Date) return now
  if (typeof now === 'function') {
    const value = now()
    return value instanceof Date ? value : asDate(value) || new Date()
  }
  return asDate(now) || new Date()
}

// 原始值按 provider 的除数/乘数换算；非法值返回 null。
export function scaledAmount (provider, value) {
  const source = provider && typeof provider === 'object' ? provider : {}
  let raw
  if (typeof value === 'number') raw = value
  else if (typeof value === 'string' && value.trim() !== '') raw = Number(value)
  else return null
  if (!Number.isFinite(raw)) return null
  const scaled = (raw / positiveFactor(source.divisor)) * positiveFactor(source.multiplier)
  return Number.isFinite(scaled) && (scaled !== 0 || raw === 0) ? scaled : null
}

// 金额：symbol + 千分位 + decimals 位小数；symbol 为空时是纯数字。
export function formatAmount (provider, value) {
  const number = scaledAmount(provider, value)
  if (number === null) return '—'
  const source = provider && typeof provider === 'object' ? provider : {}
  const symbol = typeof source.symbol === 'string' ? source.symbol : ''
  // 小数位只解析一次：百分比分支和千分位分支用的是同一个值。
  const places = normalizeDecimals(source.decimals)
  // 百分比习惯后置（48%），其余货币符号仍前置。
  // decimals=0 的百分比余额也有边界问题（99.96 → 100、0.04 → 0，审查 P2-4 同一处），
  // 用和 usage 一样的 <0.1 / >99.9 收口。
  if (symbol === '%') {
    const shown = formatPercentBoundary(number, places)
    return shown.startsWith('-') ? `-${shown.slice(1)}%` : `${shown}%`
  }
  const digits = smallAmount(number, places) ?? groupDigits(number, places)
  if (digits.startsWith('-')) return `-${symbol}${digits.slice(1)}`
  return `${symbol}${digits}`
}

// 已知币种代码 → 符号；不认识返回空串（表示沿用用户填的符号）。
const CURRENCY_SYMBOLS = Object.freeze({
  CNY: '¥',
  RMB: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  HKD: 'HK$',
  TWD: 'NT$',
  SGD: 'S$',
  KRW: '₩',
  INR: '₹',
  CAD: 'C$',
  AUD: 'A$',
  CHF: 'CHF',
  RUB: '₽',
  BRL: 'R$',
})

// 使用宿主 ICU 的有效货币清单。没有预设符号的币种直接显示标准代码，绝不按美元汇率换算。
const iso = new Set([...Object.keys(CURRENCY_SYMBOLS), ...Intl.supportedValuesOf('currency')])
iso.delete('RMB')
export const CURRENCY_CODES = Object.freeze([...iso])
export const BILLING_UNITS = Object.freeze([...iso, 'USDT', 'USDC'])
const minimumPlaces = new Map()
export function currencyDecimals (code) {
  if (!iso.has(code)) return 0
  if (!minimumPlaces.has(code)) {
    const fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: code })
    minimumPlaces.set(code, fmt.resolvedOptions().minimumFractionDigits)
  }
  return minimumPlaces.get(code)
}

export function symbolForCurrency (value) {
  if (typeof value !== 'string') return ''
  const code = value.trim().toUpperCase()
  if (Object.hasOwn(CURRENCY_SYMBOLS, code)) return CURRENCY_SYMBOLS[code]
  return iso.has(code) || code === 'USDT' || code === 'USDC' ? code : ''
}

function localDay (year, month, day) {
  const date = new Date(year, month - 1, day)
  if (Number.isNaN(date.getTime())) return null
  // 防止 2026-02-31 被 Date 自动滚到下个月。
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
  return date
}

function epochDay (number) {
  if (!Number.isFinite(number) || number <= 0) return null
  // 秒（~1.7e9）与毫秒（~1.7e12）用 1e11 分界，2001 年前的毫秒也不会被当秒。
  return asDate(number >= 1e11 ? number : number * 1000)
}

// 时间戳（秒/毫秒）、YYYY-MM-DD、YYYYMMDD 或 RFC3339 → Date；非法值 null。
function resolveDate (value) {
  let date = null
  if (typeof value === 'string') {
    const text = value.trim()
    if (text !== '') {
      const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
      if (dateOnly !== null) {
        // 纯日期按本地日历处理，避免 new Date('YYYY-MM-DD') 的 UTC 解析在负时区差一天。
        date = localDay(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]))
      } else if (/^\d{8}$/.test(text)) {
        date = localDay(Number(text.slice(0, 4)), Number(text.slice(4, 6)), Number(text.slice(6, 8)))
      } else if (/^\d+$/.test(text)) {
        // 10 位按秒、13 位按毫秒；其他位数不猜（避免 '2026' 被当成 1970）。
        const number = Number(text)
        if (text.length === 13) date = epochDay(number)
        else if (text.length === 10) date = epochDay(number)
        else date = null
      } else {
        const parsed = new Date(text)
        date = Number.isNaN(parsed.getTime()) ? null : parsed
      }
    }
  } else if (typeof value === 'number') {
    date = epochDay(value)
  }
  return date
}

// 时间戳（秒/毫秒）、YYYY-MM-DD、YYYYMMDD 或 RFC3339 → 'YYYY-MM-DD'；非法值 '—'。
export function formatDay (value) {
  const date = resolveDate(value)
  if (date === null) return '—'
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

// 带时分：订阅配额的重置时间在同一天里也要能分辨（5 小时窗口按日期显示等于没显示）。
export function formatDayTime (value) {
  const date = resolveDate(value)
  if (date === null) return '—'
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

// 明细/附加信息：kind=money 金额换算；count 计数；date 日期；datetime 日期+时分；text 原样。
export function formatDetailValue (provider, value, kind = 'money') {
  if (kind === 'date') {
    return formatDay(value)
  }
  if (kind === 'datetime') {
    return formatDayTime(value)
  }
  if (kind === 'count') {
    if (typeof value === 'boolean' || value === null || value === undefined) return '—'
    const number = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(number) ? groupDigits(number, 0) : '—'
  }
  if (kind === 'text') {
    return value === null || value === undefined ? '—' : String(value)
  }
  if (typeof value === 'number') return formatAmount(provider, value)
  if (typeof value === 'string') {
    const number = Number(value)
    if (value.trim() !== '' && Number.isFinite(number)) return formatAmount(provider, number)
    return value
  }
  return '—'
}

// 时间：同一天只给 HH:mm，否则 MM-DD HH:mm。
export function formatClock (value) {
  const date = asDate(value)
  if (date === null) return '—'
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export function formatDateTime (value, now = Date.now()) {
  const date = asDate(value)
  if (date === null) return '—'
  const reference = referenceDate(now)
  const sameDay = date.getFullYear() === reference.getFullYear() &&
    date.getMonth() === reference.getMonth() &&
    date.getDate() === reference.getDate()
  if (sameDay) return formatClock(value)
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function compactNumber (value, locale) {
  const english = String(locale || '').toLowerCase().startsWith('en')
  const abs = Math.abs(value)
  if (english) {
    if (abs >= 1e9) return `${(value / 1e9).toFixed(1)}B`
    if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M`
    if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`
    return groupDigits(value, 0)
  }
  if (abs >= 1e8) return `${(value / 1e8).toFixed(1)}亿`
  if (abs >= 1e4) return `${(value / 1e4).toFixed(1)}万`
  return groupDigits(value, 0)
}

// 用量数值：usageScale=true 按余额单位格式化；否则原始计数（万/亿、B/M/K）。
// 精度按字段自身类型走：kind='amount' 保留小数（积分/金额），kind/单位是百分比则一位小数，
// 其余仍按整数计数——此前一律整数化，把 6.74 积分显示成 7、99.6% 显示成 100%。
export function formatUsage (provider, field, locale = 'zh') {
  const source = provider && typeof provider === 'object' ? provider : {}
  const value = field && typeof field === 'object' ? field.value : field
  let number
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value)
  else return '—'
  if (!Number.isFinite(number)) return '—'
  if (source.usageScale === true) return formatAmount(source, number)
  const kind = field && typeof field === 'object' ? field.kind : undefined
  // 字段自己声明的类型优先；只有没声明时才用服务余额单位（symbol）兜底推断。
  // 之前 symbol='%' 会把该服务的所有用量（金额、计数）都按一位小数百分比格式化。
  // 2026-11-28（审查 P2-4）：一位小数会把 99.96% 舍成 100%、0.04% 舍成 0%，
  // 「还没满」看着像满额、「还有一点」看着像归零。非精确边界的值用 <0.1 / >99.9 表示。
  // 明确声明的调用次数保留精确整数，避免 10,001 次和 10,000 次都显示成 1 万。
  if (kind === 'count' && Number.isSafeInteger(number)) return groupDigits(number, 0)
  if (kind === 'percent') return formatPercentBoundary(number)
  if (kind === 'amount') {
    const places = Number.isInteger(field.decimals) ? Math.min(4, Math.max(0, field.decimals)) : 2
    return smallAmount(number, places) ?? trimZeros(number.toFixed(places))
  }
  // 2026-11-28（第三轮复审 R3-5）：老配置的用量字段没有 kind，只能靠 symbol 推断，
  // 这一支之前仍直接 toFixed(1)，99.96 又变回 100、0.04 变回 0。统一走边界收口。
  if (kind === undefined && source.symbol === '%') return formatPercentBoundary(number, 1)
  // 整数省掉 '.0'：100万 而不是 100.0万；有小数才保留 1 位。
  return compactNumber(number, locale).replace(/\.0(?=\D|$)/, '')
}

// 去掉小数部分无意义的尾零：7.50 → 7.5、100.0 → 100。
// 只动尾数的小数位：toFixed 对 |x| ≥ 1e21 会给科学计数法，
// 沿整个字符串删尾零会把指数里的 0 也吃掉（1.23e+30 → 1.23e+3）。
// 百分比按显示精度收口，别把「接近边界」的值舍成整 0 / 整 100。
// 2026-11-28（复审 N8）：原来只按一位小数写死，decimals=1 的余额
// （99.96 → 100.0%、0.04 → 0.0%）照样误导；现在按 places 生成 <0.1 / >99.9、
// <0.01 / >99.99 …
function formatPercentBoundary (number, places = 1) {
  // 边界哨兵至少留一位小数：decimals=0 时 99.96 也要显示成 >99.9 而不是 >99。
  const digits = Math.min(4, Math.max(1, Number.isInteger(places) ? places : 1))
  const step = 10 ** -digits
  const rounded = Number(number.toFixed(digits))
  if (number > 0 && rounded === 0) return `<${step.toFixed(digits)}`
  if (number > 0 && number < 100 && rounded === 100) return `>${(100 - step).toFixed(digits)}`
  // 负方向同一套边界：`100 - used_percent` 在超额一点点时是 -0.04，
  // 按精度舍成 -0 会显示成「-0%」——既看不懂也丢掉了「只超了一点点」这个信息。
  if (number < 0 && rounded === 0) return `>-${step.toFixed(digits)}`
  return trimZeros(number.toFixed(digits))
}

function trimZeros (fixed) {
  // `-0.00` / `-0` 归一成 `0`：舍入后就是零，负号只会让人以为「欠着点什么」。
  if (/^-0(?:\.0+)?$/.test(fixed)) return '0'
  const match = /^(-?\d+)\.(\d+)(e[+-]?\d+)?$/i.exec(fixed)
  if (match === null) return fixed
  const fraction = match[2].replace(/0+$/, '')
  const exponent = match[3] || ''
  return fraction === '' ? `${match[1]}${exponent}` : `${match[1]}.${fraction}${exponent}`
}
