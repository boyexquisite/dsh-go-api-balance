// 统一的卡片内容模型。保留每条指标的单位、所属账户/窗口和原值，
// 仅在同一组、同一单位且数值吻合时展示比例。禁止把多个余额相加。
import { decimal, metricLabel, normalizeMetrics } from './discovery.js'
import { normalizeWindows } from './windows.js'
import { formatAmount, formatDayTime, formatDetailValue, formatMeasured, formatUsage, sanitizeLabel, symbolForCurrency, validCachedUnit } from './format.js'

function english (locale) {
  return /^en/i.test(locale)
}

function groupLabel (group, locale) {
  if (!group) return ''
  if (group.startsWith('item')) return '#' + group.slice(4)
  const labels = english(locale)
    ? { '5h': '5h', '1d': '24h', '7d': '7d', '30d': '30d', day: 'Daily', week: 'Weekly', month: 'Monthly',
        rateRequests: 'Request rate', rateTokens: 'Token rate', rateProject: 'Project token rate',
        rateClaudeTokens: 'Claude token rate', rateInput: 'Input token rate', rateOutput: 'Output token rate',
        individual: 'Personal limit', plan: 'Plan', paygo: 'Pay as you go', effective: 'Effective budget', byok: 'BYOK',
        primary: 'Primary', secondary: 'Secondary', account: 'Account', key: 'Key', today: 'Today', total: 'All time' }
    : { '5h': '5 小时', '1d': '24 小时', '7d': '7 天', '30d': '30 天', day: '每日', week: '每周', month: '每月',
        rateRequests: '请求限流', rateTokens: 'Token 限流', rateProject: '项目 Token 限流',
        rateClaudeTokens: 'Claude Token 限流', rateInput: '输入 Token 限流', rateOutput: '输出 Token 限流',
        individual: '个人限额', plan: '套餐', paygo: '按需付费', effective: '生效预算', byok: '自带密钥',
        primary: '主窗口', secondary: '次窗口', account: '账户', key: '密钥', today: '今天', total: '累计' }
  return labels[group] || ''
}

function unitsLabel (unit, locale) {
  if (typeof unit !== 'string') return ''
  const labels = english(locale)
    ? { minor: 'minor units', points: 'pts', calls: 'calls', tokens: 'tokens', quota: 'quota' }
    : { minor: '分', points: '积分', calls: '次', tokens: 'Token', quota: '配额' }
  return Object.hasOwn(labels, unit) ? labels[unit] : ''
}

function withUnit (number, unit, locale) {
  const exact = formatMeasured(number, unit)
  const suffix = unitsLabel(unit, locale)
  return suffix ? exact + ' ' + suffix : exact
}

function availabilityLabel (available, locale) {
  if (english(locale)) return available ? 'Available' : 'Unavailable'
  return available ? '可用' : '不可用'
}

function statementLabel (key, result, locale) {
  const en = english(locale)
  if (key === 'cost' && result.monthly === true) {
    if (result.ledger === 'anthropic') return en ? 'Month through yesterday (UTC)' : '本月花费（截至 UTC 昨日）'
    return en ? 'Month-to-date cost' : '本月花费'
  }
  if (result.ledger === 'openai') {
    if (key === 'inputTokens') return en ? 'Chat input (incl. cache)' : '对话输入 Token（含缓存）'
    if (key === 'outputTokens') return en ? 'Chat output' : '对话输出 Token'
    if (key === 'requests') return en ? 'Chat requests' : '对话请求次数'
  }
  if (key === 'inputTokens' && result.ledger === 'anthropic') return en ? 'Uncached input' : '未缓存输入 Token'
  return metricLabel(key, locale)
}

function automaticField (item, result, locale) {
  const { key, unit, group, value: raw } = item
  const name = statementLabel(key, result, locale)
  const groupName = groupLabel(group, locale)
  let label = groupName ? groupName + ' · ' + name : name
  let value
  if (key === 'unlimitedAllowance') {
    value = english(locale) ? 'Unlimited' : '不限额'
  } else if (key === 'availableFlag') {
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
  } else if (unit === 'quota' && result.quotaUnit?.symbol && validCachedUnit(result.quotaUnit) &&
      Number.isFinite(result.quotaUnit.divisor) && Number.isFinite(result.quotaUnit.multiplier)) {
    value = formatAmount(result.quotaUnit, raw)
  } else {
    value = withUnit(raw, unit, locale)
    if (key === 'remaining' && ['rateClaudeTokens', 'rateInput', 'rateOutput'].includes(group)) value = '≈' + value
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

function namedWindow (row, locale) {
  const en = english(locale)
  const names = en
    ? { primary: 'Primary', secondary: 'Secondary', rolling: 'Rolling', week: 'Weekly', month: 'Monthly',
        mcp: 'MCP', model: 'Model', extra: 'Extra', credits: 'Credits', individual: 'Personal limit' }
    : { primary: '主窗口', secondary: '次窗口', rolling: '滚动窗口', week: '每周', month: '每月',
        mcp: 'MCP', model: '模型', extra: '附加额度', credits: '积分', individual: '个人限额' }
  const seconds = row.seconds
  let period = ''
  if (seconds) {
    for (const [size, suffix] of [[86400, en ? 'd' : ' 天'], [3600, en ? 'h' : ' 小时'],
      [60, en ? 'm' : ' 分钟'], [1, en ? 's' : ' 秒']]) {
      if (seconds % Number(size) === 0) {
        period = String(seconds / Number(size)) + suffix
        break
      }
    }
  }
  const special = ['extra', 'model', 'mcp', 'individual', 'credits'].includes(row.scope)
  const name = special || !period ? names[row.scope] : ''
  const label = [name, row.index && '#' + row.index, period].filter(Boolean).join(' ')
  return {
    label: label + (row.unlimited ? '' : en ? ' left' : '剩余'),
    value: row.unlimited ? (en ? 'Unlimited' : '不限额') : formatAmount({ symbol: '%', decimals: 2 }, row.value),
    progress: row.unlimited ? null : row.value, used: false, reset: row.reset ? formatDayTime(row.reset) : '',
  }
}

// 同一计量单位的窗口才可共用一个进度条。同一窗口的已用量和总量仍显示在卡片上。
function amountWindows (summary, fields, consumed, locale) {
  for (const row of fields) {
    if (row.key !== 'remaining' || !row.unit || row === summary.main ||
        !['5h', '1d', '7d', '30d', 'day', 'week', 'month'].includes(row.group)) continue
    const same = fields.filter(field => field.group === row.group && field.unit === row.unit)
    const total = same.find(field => field.key === 'total' || field.key === 'limit')
    const used = same.find(field => field.key === 'used')
    if (!total || !(total.raw > 0) || row.raw < 0 || row.raw > total.raw ||
        (used && !agrees(row.raw + used.raw, total.raw))) continue
    const reset = fields.find(field => field.group === row.group && ['resetAt', 'resetAfter'].includes(field.key))
    summary.windows.push({ label: row.label, value: row.value, progress: row.raw / total.raw * 100,
      reset: reset?.value || '', used: false })
    consumed.add(row)
    if (reset) consumed.add(reset)
  }
}

function assignAutomatic (summary, metrics, result, locale) {
  const fields = metrics.map((row) => automaticField(row, result, locale)).filter((row) => row.value !== '—')
  const metadata = new Set(['resetAt', 'resetAfter', 'expiresAt', 'availableFlag'])
  const flag = fields.find((row) => row.key === 'availableFlag' && !row.group)
  if (flag) summary.available = flag.raw
  const consumed = new Set([flag])
  if (result.unlimitedKey === true && !summary.main) {
    summary.main = { label: metricLabel('keyLimit', locale), value: english(locale) ? 'Unlimited' : '不限额' }
  }
  if (result.unlimitedPlan === true && !summary.main) {
    summary.main = { label: english(locale) ? 'Plan allowance' : '套餐额度', value: english(locale) ? 'Unlimited' : '不限额' }
  }
  for (const row of fields.filter((field) => field.unit === '%')) {
    const reset = fields.find((field) => (field.key === 'resetAt' || field.key === 'resetAfter') && field.group === row.group)
    summary.windows.push(makeQuota(row, reset, row.key === 'usedPct'))
    consumed.add(row)
    if (reset) consumed.add(reset)
  }
  const figures = fields.filter((field) => !consumed.has(field) && !metadata.has(field.key))
  const billing = figures.filter(field => !field.group.startsWith('rate'))
  const lead = billing.find((field) => ['balance', 'available', 'points', 'remaining', 'keyLimitRemaining', 'calls', 'tokensLeft', 'quota', 'walletTotal', 'unlimitedAllowance'].includes(field.key)) || billing[0] || (summary.windows.length ? null : figures[0])
  if (lead && !summary.main) {
    summary.main = lead
    consumed.add(lead)
    if (['available', 'balance', 'walletTotal'].includes(lead.key) && symbolForCurrency(lead.unit)) {
      summary.funding = funding(lead, figures)
    }
  }
  if (Array.isArray(result.windows)) amountWindows(summary, fields, consumed, locale)
  for (const field of fields) {
    if (!consumed.has(field)) summary.fields.push(field)
  }
  if (summary.main?.unit === 'points') summary.theme = 'points'
  else if (summary.windows.length) summary.theme = 'window'
  else if (['remaining', 'keyLimitRemaining', 'quota'].includes(summary.main?.key)) summary.theme = 'limit'
}

// 旧版配置可能没有配置全部明细路径。优先保留已有标签，同时补上已读到的同一钱包分项。
const WALLET_PARTS = {
  topped: 'topped_up_balance', cash: 'cash_balance', gift: 'granted_balance',
  frozen: 'frozen_balance', credit: 'credit_available', creditLimit: 'credit_limit', includingCredit: 'total_available',
}

function wallets (summary, provider, result, unit, locale, details) {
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
      for (const key of Object.keys(WALLET_PARTS)) {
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
  const known = new Map([['充值余额', 'topped'], ['赠送余额', 'gift'], ['现金', 'cash'], ['赠送', 'gift'],
    ['冻结', 'frozen'], ['授信可用', 'credit']])
  const configured = new Map()
  for (const field of Array.isArray(provider.detailPaths) ? provider.detailPaths : []) {
    for (const [key, suffix] of Object.entries(WALLET_PARTS)) {
      if (field?.path === 'balance_infos[0].' + suffix ||
          (key === 'gift' && field?.path === 'balance_infos[0].gift_balance')) configured.set(field.label, key)
    }
  }
  const rows = details.map((row) => {
    const key = configured.get(row.label) ?? known.get(row.label)
    return { ...row, key, label: key && english(locale) && known.has(row.label) ? metricLabel(key, locale) : row.label }
  })
  for (const key of Object.keys(WALLET_PARTS)) {
    const raw = result.wallets?.[0]?.[key]
    if (!Number.isFinite(raw) || rows.some(row => row.key === key)) continue
    const value = formatAmount(unit, raw)
    if (value !== '—') rows.push({ label: metricLabel(key, locale), key, raw, value })
  }
  summary.funding = funding(summary.main, rows)
  summary.fields.push(...rows)
}

function aceSummary (summary, provider, result, locale, details, usage) {
  const en = english(locale)
  const items = Array.isArray(result.applications) ? result.applications.slice(0, 24) : []
  const labels = new Map([
    ['近7天调用', 'Calls (7d)'], ['近7天消耗', 'Spent (7d)'], ['累计消耗', 'Total used'], ['应用数', 'Apps'],
  ])
  // 接口的请求数按次，不能套用余额单位。单个应用的累计消耗可直接沿用它声明的单位。
  for (const row of usage) {
    if (row.kind === 'count') row.value += en ? ' calls' : ' 次'
  }
  const incomplete = Array.isArray(result.partial) && result.partial.includes('applications')
  const single = items.length === 1 && !incomplete ? items[0] : null
  if (Number.isFinite(single?.used)) {
    const paths = Array.isArray(provider.detailPaths) ? provider.detailPaths : []
    const custom = paths.find(field => field?.path === 'items[].used_amount')?.label
    const used = details.find(row => row.label === '累计消耗' || row.label === custom)
    const value = withUnit(single.used, single.unit, locale)
    if (!used) details.unshift({ label: '累计消耗', value })
    else if (used.raw === single.used) used.value = value
  }
  if (en) {
    for (const row of [...usage, ...details]) row.label = labels.get(row.label) || row.label
  }
  if (items.length > 1 || (items.length && incomplete)) {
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
  if (items[0]?.unit === 'points') {
    for (const row of usage) if (row.kind === 'amount') row.value += en ? ' pts' : ' 积分'
  }
  summary.fields.push(...usage.sort((a, b) => Number(b.kind === 'count') - Number(a.kind === 'count')), ...details)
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
  if (ok && (preset === 'auto' || Array.isArray(result.windows) || result.ledger ||
      (preset === 'openrouter' && Array.isArray(result.metrics)))) {
    if (Array.isArray(result.windows)) {
      summary.windows = normalizeWindows(result.windows).map(row => namedWindow(row, locale))
      if (english(locale)) {
        for (const row of details) if (row.label === '套餐') row.label = 'Plan'
      }
    }
    assignAutomatic(summary, normalizeMetrics(result.metrics), result, locale)
    if (result.ledger) summary.theme = 'spend'
    summary.fields.push(...details, ...usage, ...extra)
  } else if (ok && (preset === 'deepseek' || preset === 'mimo')) {
    summary.fields.push(...usage, ...extra)
    wallets(summary, provider, result, unit, locale, details)
  } else if (ok && preset === 'acedata') {
    aceSummary(summary, provider, result, locale, details, usage)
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
