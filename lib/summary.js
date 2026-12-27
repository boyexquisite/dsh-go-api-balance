// 统一的卡片内容模型。保留每条指标的单位、所属账户/窗口和原值，
// 仅在同一组、同一单位且数值吻合时展示比例。禁止把多个余额相加。
import { decimal, metricLabel, normalizeMetrics } from './discovery.js'
import { formatAmount, formatDayTime, formatDetailValue, formatUsage, sanitizeLabel, symbolForCurrency } from './format.js'

function english (locale) {
  return /^en/i.test(locale)
}

function groupLabel (group, locale) {
  if (!group) return ''
  if (group.startsWith('item')) return '#' + group.slice(4)
  const labels = english(locale)
    ? { '5h': '5h', '7d': '7d', day: 'Daily', week: 'Weekly', month: 'Monthly', primary: 'Primary', secondary: 'Secondary' }
    : { '5h': '5 小时', '7d': '7 天', day: '每日', week: '每周', month: '每月', primary: '主窗口', secondary: '次窗口' }
  return labels[group] || ''
}

function unitsLabel (unit, locale) {
  if (typeof unit !== 'string') return ''
  const labels = english(locale)
    ? { points: 'pts', calls: 'calls', tokens: 'tokens', quota: 'quota' }
    : { points: '积分', calls: '次', tokens: 'Token', quota: '配额' }
  return Object.hasOwn(labels, unit) ? labels[unit] : ''
}

function withUnit (number, unit, locale) {
  const symbol = symbolForCurrency(unit)
  if (symbol) return formatAmount({ symbol, decimals: 2 }, number)
  const figure = formatAmount({ decimals: Number.isInteger(number) ? 0 : 4 }, number)
  const exact = figure.includes('.') && !/e/i.test(figure) ? figure.replace(/0+$/, '').replace(/\.$/, '') : figure
  const suffix = unitsLabel(unit, locale)
  return suffix ? exact + ' ' + suffix : exact
}

function availabilityLabel (available, locale) {
  if (english(locale)) return available ? 'Available' : 'Unavailable'
  return available ? '可用' : '不可用'
}

function automaticField (item, result, locale) {
  const { key, unit, group, value: raw } = item
  const name = metricLabel(key, locale)
  const groupName = groupLabel(group, locale)
  let label = groupName ? groupName + ' · ' + name : name
  let value
  if (key === 'availableFlag') {
    value = availabilityLabel(raw, locale)
  } else if (key === 'resetAt' || key === 'expiresAt') {
    value = formatDayTime(raw)
  } else if (key === 'resetAfter') {
    // 用采集时间作为相对秒数的锚点，不能让缓存每次显示时都向后推迟重置。
    if (Number.isFinite(result.fetchedAt) && result.fetchedAt > 0) {
      label = (groupName ? groupName + ' · ' : '') + metricLabel('resetAt', locale)
      value = formatDayTime(result.fetchedAt + raw * 1000)
    } else {
      value = raw + (english(locale) ? ' s' : ' 秒')
    }
  } else if (unit === '%') {
    value = formatAmount({ symbol: '%', decimals: 1 }, raw)
  } else {
    value = withUnit(raw, unit, locale)
    if (unit === 'JPY' || unit === 'CNY') label += ' · ' + unit
  }
  return { key, unit, group, label, value, raw }
}

function nativeLabel (provider, result, locale) {
  const en = english(locale)
  switch (provider.preset) {
    case 'openrouter': return metricLabel('keyLimitRemaining', locale)
    case 'acedata': {
      const unit = result.applications?.[0]?.unit
      if (result.applications?.[0]?.global === true) return en ? 'Global balance' : '通用余额'
      if (unit === 'calls') return metricLabel('calls', locale)
      if (unit === 'tokens') return en ? 'Tokens left' : '剩余 Token'
      if (unit === 'points') return metricLabel('points', locale)
      return metricLabel('remaining', locale)
    }
    case 'newapi':
    case 'oneapi':
      if ((Array.isArray(result.partial) && result.partial.includes('unit')) ||
          (result.unit?.symbol === '' && result.unit?.decimals === 0)) return en ? 'Raw quota' : '原始配额'
      break
    case 'commandcode': return en ? 'Monthly credits left' : '本月剩余额度'
    case 'mimo': return en ? 'Cash + gifts' : '现金与赠送余额'
    case 'custom':
      if (/^@header:x-openkodo-credits-remaining-micros$/i.test(provider.balancePath) &&
          /^https:\/\/api\.openkodo\.dev(?::443)?\//i.test(provider.url)) {
        return en ? 'Monthly credits left' : '本月剩余额度'
      }
      break
  }
  return metricLabel('available', locale)
}

function detailFields (list, unit, limit) {
  const fields = []
  if (!Array.isArray(list)) return fields
  for (const item of list.slice(0, limit)) {
    if (!item || typeof item.label !== 'string' || item.value == null ||
        !['string', 'number', 'boolean'].includes(typeof item.value)) continue
    const label = sanitizeLabel(item.label, 48)
    if (!label || (typeof item.value === 'string' && !item.value.trim())) continue
    const value = sanitizeLabel(formatDetailValue(unit, item.value, item.kind), 80)
    if (!value || value === '—') continue
    fields.push({ label, value, raw: decimal(item.value), kind: item.kind })
  }
  return fields
}

function usageFields (list, unit, locale) {
  if (!Array.isArray(list)) return []
  const fields = []
  for (const item of list.slice(0, 4)) {
    if (!item || typeof item.label !== 'string') continue
    const label = sanitizeLabel(item.label, 48)
    const raw = decimal(item.value)
    if (!label || raw === null) continue
    const figure = formatUsage(unit, item, locale)
    if (figure === '—') continue
    const percent = item.kind === 'percent' || (unit.symbol === '%' && item.kind == null)
    fields.push({
      label: percent ? label.replace(/[%％]+$/, '').trim() : label,
      value: percent && !figure.endsWith('%') ? figure + '%' : figure,
      raw, percent, kind: item.kind,
    })
  }
  return fields
}

function agrees (a, b) {
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 1e-9
}

function funding (total, rows) {
  if (!total || !(total.raw > 0)) return null
  const same = rows.filter((row) => row.group === total.group && row.unit === total.unit)
  const paid = same.find((row) => row.key === 'topped' || row.key === 'cash')
  const gift = same.find((row) => row.key === 'gift')
  if (!paid || !gift || !(paid.raw >= 0) || !(gift.raw >= 0) || !agrees(paid.raw + gift.raw, total.raw)) return null
  return { paid, gift, percentage: Math.min(100, paid.raw / total.raw * 100) }
}

function makeQuota (row, reset, used) {
  return {
    label: row.label, value: row.value,
    progress: row.raw >= 0 && row.raw <= 100 ? row.raw : null,
    reset: reset?.value || '', used,
  }
}

function assignAutomatic (summary, metrics, result, locale) {
  const fields = metrics.map((row) => automaticField(row, result, locale)).filter((row) => row.value !== '—')
  const metadata = new Set(['resetAt', 'resetAfter', 'expiresAt', 'availableFlag'])
  const flag = fields.find((row) => row.key === 'availableFlag' && !row.group)
  if (flag) summary.available = flag.raw
  const consumed = new Set([flag])
  for (const row of fields.filter((field) => field.unit === '%')) {
    const reset = fields.find((field) => (field.key === 'resetAt' || field.key === 'resetAfter') && field.group === row.group)
    summary.windows.push(makeQuota(row, reset, row.key === 'usedPct'))
    consumed.add(row)
    if (reset) consumed.add(reset)
  }
  const figures = fields.filter((field) => !consumed.has(field) && !metadata.has(field.key))
  const lead = figures.find((field) => ['balance', 'available', 'points', 'remaining', 'keyLimitRemaining', 'calls', 'quota'].includes(field.key)) || figures[0]
  if (lead && !summary.main) {
    summary.main = lead
    consumed.add(lead)
    if (['available', 'balance'].includes(lead.key) && symbolForCurrency(lead.unit)) {
      summary.funding = funding(lead, figures)
    }
  }
  for (const field of fields) {
    if (!consumed.has(field)) summary.fields.push(field)
  }
  if (summary.main?.unit === 'points') summary.theme = 'points'
  else if (summary.windows.length) summary.theme = 'window'
  else if (['remaining', 'keyLimitRemaining', 'quota'].includes(summary.main?.key)) summary.theme = 'limit'
}

function wallets (summary, result, unit, locale, details) {
  const multi = Array.isArray(result.wallets) && result.wallets.length > 1
  if (multi) {
    // 同币种也可能有两个不同钱包，保留序号。
    const grouped = []
    const parts = []
    for (const [index, wallet] of result.wallets.slice(0, 8).entries()) {
      if (!wallet || !['CNY', 'USD'].includes(wallet.currency)) continue
      const currency = wallet.currency
      const title = '#' + (index + 1) + ' · ' + currency
      const group = { ...unit, symbol: symbolForCurrency(currency) }
      if (Number.isFinite(wallet.balance)) grouped.push({ label: title, value: formatAmount(group, wallet.balance) })
      for (const key of ['topped', 'cash', 'gift', 'frozen', 'credit']) {
        if (!Number.isFinite(wallet[key])) continue
        parts.push({ label: title + ' · ' + metricLabel(key, locale), value: formatAmount(group, wallet[key]) })
      }
    }
    if (grouped.length || parts.length) {
      summary.main = null
      summary.fields.push(...grouped, ...parts)
      return
    }
  }
  // 旧缓存只有已配置的明细，可沿用已知的充值和赠送标签。
  const known = new Map([['充值余额', 'topped'], ['赠送余额', 'gift'], ['现金', 'cash'], ['赠送', 'gift']])
  const rows = details.map((row) => ({ ...row, key: known.get(row.label) }))
  summary.funding = funding(summary.main, rows)
  summary.fields.push(...rows)
}

function aceSummary (summary, result, locale, details, usage) {
  const en = english(locale)
  const items = Array.isArray(result.applications) ? result.applications.slice(0, 24) : []
  if (items.length > 1 || (items.length && Array.isArray(result.partial) && result.partial.includes('applications'))) {
    summary.main = null
    const spent = []
    items.forEach((app, i) => {
      if (!app || !Number.isFinite(app.remaining)) return
      const title = (app.global === true ? (en ? 'Global ' : '通用应用 ') : (en ? 'App ' : '应用 ')) + (i + 1)
      summary.fields.push({
        label: title + (en ? ' left' : ' 剩余'),
        value: withUnit(app.remaining, app.unit, locale),
      })
      if (Number.isFinite(app.used)) {
        spent.push({ label: title + (en ? ' used' : ' 已用'), value: withUnit(app.used, app.unit, locale) })
      }
    })
    summary.fields.push(...usage, ...spent, ...details)
    return
  }
  const trend = result.dailySpend
  const amount = usage.find((row) => row.kind === 'amount')
  if (amount && items[0]?.unit === 'points' && Array.isArray(trend) && trend.length === 7 &&
      trend.every((value) => Number.isFinite(value) && value >= 0) &&
      agrees(trend.reduce((sum, value) => sum + value, 0), amount.raw)) {
    amount.trend = trend.slice()
  }
  for (const row of usage) {
    if (row.kind === 'amount' && items[0]?.unit === 'points') {
      row.value += en ? ' pts' : ' 积分'
    }
    if (row.kind === 'count') row.value += en ? ' calls' : ' 次'
  }
  summary.fields.push(...usage.sort((a, b) => Number(b.kind === 'amount') - Number(a.kind === 'amount')), ...details)
}

function subscription (summary, provider, result, details, usage, locale) {
  const isGo = provider.preset === 'opencode-go'
  let rows = usage.slice()
  if (summary.main && (isGo || rows.length === 0)) {
    const label = english(locale) ? '5h left' : '5 小时剩余'
    rows.unshift({ ...summary.main, label, percent: true })
  }
  summary.main = null
  const consumed = new Set()
  for (const row of rows) {
    if (!row.percent) {
      summary.fields.push(row)
      continue
    }
    // 按窗口名称匹配，不用下标。主窗口缺失时周重置时间仍归周窗口。
    const pattern = /5\s*(?:小时|h)/i.test(row.label) ? /5\s*(?:小时|h)/i
      : /周|7\s*(?:天|d)|week/i.test(row.label) ? /周|7\s*(?:天|d)|week/i
        : /月|month/i.test(row.label) ? /月|month/i : null
    const reset = pattern && details.find((field) => field.kind === 'datetime' && pattern.test(field.label))
    if (reset) consumed.add(reset)
    summary.windows.push(makeQuota(row, reset, false))
  }
  summary.fields.push(...details.filter((field) => !consumed.has(field)))
}

export function serviceName (provider, fallback) {
  const name = sanitizeLabel(provider.name, 24)
  return provider.preset === 'acedata' && name === 'Ace Data Cloud（积分）' ? 'Ace Data Cloud' : name || fallback
}

export function financialSummary (provider, result, unit, locale) {
  const preset = provider.preset
  const theme = preset === 'acedata' ? 'points' : ['opencode-go', 'openai-codex'].includes(preset) ? 'window'
    : ['openai-cost', 'anthropic-cost'].includes(preset) ? 'spend'
      : ['openrouter', 'commandcode'].includes(preset) || /^@header:/i.test(provider.balancePath) ? 'limit' : 'wallet'
  const summary = { main: null, available: undefined, fields: [], windows: [], funding: null, theme }
  if (!result || provider.enabled === false) return summary
  const ok = result.ok === true
  const extra = detailFields(result.extra, unit, 4)
  const details = ok ? detailFields(result.details, unit, 6) : []
  const usage = usageFields(result.usage, unit, locale)
  const raw = ok ? decimal(result.balance) : null
  if (raw !== null) {
    const amountUnit = preset === 'acedata' ? { ...unit, decimals: Math.max(unit.decimals || 0, 4) } : unit
    const value = formatAmount(amountUnit, raw)
    if (value !== '—') summary.main = { label: nativeLabel(provider, result, locale), raw, value }
  }
  if (ok && typeof result.availableFlag === 'boolean') summary.available = result.availableFlag
  if (preset === 'auto' && ok) {
    assignAutomatic(summary, normalizeMetrics(result.metrics), result, locale)
    summary.fields.push(...details, ...usage, ...extra)
  } else if (ok && (preset === 'deepseek' || preset === 'mimo')) {
    summary.fields.push(...usage, ...extra)
    wallets(summary, result, unit, locale, details)
  } else if (ok && preset === 'acedata') {
    aceSummary(summary, result, locale, details, usage)
    summary.fields.push(...extra)
  } else if (ok && theme === 'window') {
    subscription(summary, provider, result, details, usage, locale)
    summary.fields.push(...extra)
  } else {
    if (ok && !summary.main && usage.length) summary.main = usage.shift()
    summary.fields.push(...usage, ...extra, ...details)
  }
  return summary
}

export function firstFigure (summary) {
  return summary.main || summary.windows[0] || summary.fields[0]
}
