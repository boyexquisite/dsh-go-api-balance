import { decimal, isBusinessFailure, normalizeMetrics, unitOf } from './discovery.js'
import { BILLING_UNITS, currencyDecimals } from './format.js'

// 只补充有明确比例的金额。字段名、单位、钱包分组都使用固定词表，
// 不能将服务名、账号、请求内容或其它自由文本带回结果。
const currencies = new Set(BILLING_UNITS)
const wallets = new Set(['wallet', 'wallets', 'walletinfo', 'balanceinfo', 'balanceinfos', 'balances', '钱包'])
const walletFields = new Map([
  ['total', 'balance'], ['总额', 'balance'], ['available', 'available'], ['可用', 'available'],
  ['gift', 'gift'], ['bonus', 'gift'], ['赠送', 'gift'], ['充值', 'topped'], ['frozen', 'frozen'],
])
const wrappers = new Set([
  'data', 'payload', 'response', 'result', 'results', 'summary', 'info', 'report',
  'account', 'accounts', 'accountinfo', 'balanceinfo', 'balanceinfos', 'balances',
  'wallet', 'wallets', 'walletinfo', 'funds', 'billing', 'billinginfo', 'billingsummary',
  'credits', 'creditsummary', 'creditgrants', 'financial', 'financials', 'spending',
  'usage', 'usagesummary', 'costs', 'costsummary', 'costreport', 'items', 'applications',
  '数据', '钱包', '账户资金', '账户信息', '账单', '用量',
])
const names = new Map()
const priority = new Map()
for (const [key, fields] of [
  ['available', 'availablebalance balanceavailable totalavailablebalance spendablebalance availablefunds 可用余额 可用金额'],
  ['balance', 'balance balanceamount totalbalance accountbalance walletbalance remainingbalance currentbalance 余额 账户余额 钱包余额 当前余额 总余额'],
  ['points', 'points pointsbalance remainingpoints pointsremaining availablepoints pointsleft 积分 剩余积分 可用积分'],
  ['remaining', 'remaining remainingamount amountremaining remainingcredits creditsremaining creditbalance creditsbalance monthlycredits creditsleft 剩余额度 剩余金额'],
  ['keyLimitRemaining', 'keylimitremaining remainingkeylimit limitremaining'],
  ['cash', 'cash cashbalance cashamount 现金 现金余额'],
  ['topped', 'toppedupbalance rechargebalance topupbalance paidbalance 充值余额'],
  ['gift', 'giftbalance grantedbalance bonusbalance 赠送余额 赠金余额'],
  ['voucher', 'voucherbalance couponbalance 代金券余额'],
  ['frozen', 'frozenamount frozenbalance 冻结金额 冻结余额'],
  ['credit', 'creditavailable availablecredit 可用授信'],
  ['creditLimit', 'creditlimit 授信总额'],
  ['monthCost', 'monthlycost monthcost monthlyspend monthspend 本月花费 本月消费'],
  ['weekCost', 'weeklycost weekcost weeklyspend weekspend 本周花费 本周消费'],
  ['todayCost', 'dailycost todaycost dailyspend todayspend 今日花费 今日消费'],
  ['cost', 'cost spend totalcost totalspend cumulativecost 花费 总费用 累计消费'],
  ['used', 'usedamount amountused usedcredits creditsused spentamount usedpoints pointsused 已用额度 已用积分'],
  ['total', 'amounttotal totalcredits totalpoints 总额度 总积分'],
  ['granted', 'totalgranted creditsgranted 累计发放额度'],
  ['limit', 'spendinglimit spendlimit 消费限额'],
]) {
  priority.set(key, priority.size)
  for (const name of fields.split(' ')) names.set(name, key)
}
const unitNames = ['unit', 'currency', 'currencycode', 'currencyunit', 'moneyunit', 'amountunit', 'billingcurrency', '币种', '货币', '单位', '金额单位']
const extraScales = ['scale', 'amountscale', 'currencyscale', 'divisor', 'multiplier', 'amountdivisor', 'amountmultiplier']
const scales = new Map([
  ['cents', 2], ['cent', 2], ['fen', 2], ['分', 2], ['millis', 3], ['milli', 3],
  ['microunits', 6], ['micros', 6], ['micro', 6], ['µ', 6], ['μ', 6],
])
const empty = { unit: '', power: null, fen: false, invalid: false }
const invalid = { ...empty, invalid: true }
const conflict = Symbol('conflicting aliases')

function object (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function own (object, key) {
  return Object.getOwnPropertyDescriptor(object, key)?.value
}

function normalized (text) {
  if (typeof text !== 'string' || text.length > 64) return ''
  const field = text.replace(/[（(]([a-z0-9_\u3400-\u9fff]+)[）)]$/i, '$1')
  return /^[a-z0-9\u3400-\u9fff][a-z0-9_\-\u3400-\u9fff]*$/i.test(field)
    ? field.toLowerCase().replace(/[_-]/g, '') : ''
}

function tag (raw) {
  if (typeof raw !== 'string' || raw.length > 48) return null
  const text = raw.trim().toLowerCase().replace(/[ _-]/g, '')
  if (text === '元') return { ...empty, unit: 'CNY', power: 0 }
  if (text === '美分') return { ...empty, unit: 'USD', power: 2 }
  if (text === '人民币分') return { ...empty, unit: 'CNY', power: 2 }
  const direct = unitOf(text)
  if (currencies.has(direct) || direct === 'points') return { ...empty, unit: direct }
  for (const [word, power] of scales) {
    const base = text.startsWith(word) ? text.slice(word.length) : text.endsWith(word) ? text.slice(0, -word.length) : null
    if (base === null) continue
    const unit = base ? unitOf(base) : ''
    if (base && !currencies.has(unit) && unit !== 'points') continue
    return { ...empty, unit, power, fen: word === '分' || word === 'fen' }
  }
  return null
}

function merge (first, second) {
  if (!second) return { ...first, invalid: true }
  return {
    unit: first.unit || second.unit,
    power: first.power ?? second.power,
    fen: first.fen || second.fen,
    invalid: first.invalid || second.invalid ||
      Boolean(first.unit && second.unit && first.unit !== second.unit) ||
      (first.power !== null && second.power !== null && first.power !== second.power),
  }
}

function declaration (raw) {
  if (!object(raw)) return tag(raw)
  let result
  for (const key of ['code', 'unit', 'currency', 'currencyCode', 'currency_code']) {
    const value = own(raw, key)
    if (value !== undefined) result = merge(result || empty, tag(value))
  }
  if (extraScales.some(key => own(raw, key) !== undefined && decimal(own(raw, key)) !== 1)) return invalid
  return result || invalid
}

// 只使用声明的倍率。多个位置重复声明同一微单位也只移位一次。
// 额外出现 divisor 等换算参数时无法确认是否已经应用，拒绝再换算。
function declarations (node, context) {
  let scope = context
  for (const key of unitNames) {
    if (node.has(key)) scope = merge(scope, declaration(node.get(key)))
  }
  for (const key of ['currencysymbol', 'symbol']) {
    const symbol = tag(node.get(key))
    if (symbol) scope = merge(scope, symbol)
  }
  const service = node.get('service')
  if (object(service) && own(service, 'unit') !== undefined) scope = merge(scope, tag(own(service, 'unit')))
  for (const key of ['iscents', 'inmicros', 'ismicros', 'isminorunit', 'inminorunits']) {
    if (!node.has(key) || node.get(key) === false || node.get(key) === 0) continue
    const on = node.get(key) === true || node.get(key) === 1
    if (on && key === 'iscents') scope = merge(scope, tag('cents'))
    else if (on && key.endsWith('micros')) scope = merge(scope, tag('micros'))
    else scope = merge(scope, invalid)
  }
  for (const key of extraScales) {
    if (node.has(key) && decimal(node.get(key)) !== 1) scope = merge(scope, invalid)
  }
  return scope
}

function field (name, box) {
  // 先匹配最长的完整财务名称，再检查其余部分是否恰为合法的单位标识。
  for (let size = name.length; size > 0; size--) {
    const stem = name.slice(0, size)
    const normal = names.get(stem) || (box === 'balance' && walletFields.get(stem))
    const key = box && ['value', 'amount', '金额'].includes(stem) ? box : normal
    if (!key || (box && box !== 'balance' && key !== box)) continue
    const suffix = name.slice(size)
    const scale = suffix ? tag(suffix) || (suffix.startsWith('in') && tag(suffix.slice(2))) : empty
    if (scale) return { stem, key, scale }
  }
  return null
}

function fieldUnits (node, spec, context) {
  const { key, stem, scale } = spec
  let scope = merge(context, scale)
  if (key === 'points' || stem.endsWith('points') || stem.endsWith('积分')) scope = merge(scope, tag('points'))
  const kind = key.toLowerCase().endsWith('cost') ? 'cost' : stem.endsWith('balance') ? 'balance' : stem
  for (const base of new Set([stem, kind])) {
    for (const suffix of ['unit', 'currency']) {
      if (node.has(base + suffix)) scope = merge(scope, tag(node.get(base + suffix)))
    }
    for (const suffix of ['scale', 'divisor', 'multiplier']) {
      if (node.has(base + suffix) && decimal(node.get(base + suffix)) !== 1) scope = merge(scope, invalid)
    }
  }
  return scope
}

function converted (raw, scope) {
  const { unit, power, invalid, fen } = scope
  if (invalid || !unit || (fen && unit !== 'CNY')) return null
  if (power === 2 && currencyDecimals(unit) !== 2) return null
  const n = decimal(raw)
  if (n === null || n === 0 || power === 0) return n
  // 十进制移位后再次校验，不允许非零小额发生下溢或发生数值舍入。
  const [base, exponent = '0'] = String(n).split('e')
  return decimal(base + 'e' + (Number(exponent) - power))
}

export function scaledMetrics (json) {
  const found = new Map()
  let budget = 4096
  let items = 0
  let incomplete = false

  function add (key, raw, scope, group) {
    if (scope.power === null) return
    const value = converted(raw, scope)
    if (value === null) {
      incomplete = true
      return
    }
    const id = [group, key, scope.unit].join('/')
    if (!found.has(id)) found.set(id, { key, value, unit: scope.unit, group })
    else if (found.get(id)?.value !== value) {
      incomplete = true
      found.set(id, null)
    }
  }

  function walk (data, context, group, depth, box = '') {
    if (depth > 8 || budget <= 0) {
      incomplete = true
      return
    }
    if (Array.isArray(data)) {
      for (let i = 0; i < data.length; i++) {
        if (--budget <= 0 || (data.length > 1 && items >= 24)) {
          incomplete = true
          break
        }
        const item = own(data, String(i))
        if (object(item)) walk(item, context, data.length > 1 ? 'item' + (++items) : group, depth + 1, box)
      }
      return
    }
    if (!object(data)) return
    const keys = Object.keys(data)
    budget -= keys.length + 1
    if (budget < 0) {
      incomplete = true
      return
    }
    if (isBusinessFailure(data)) return
    const node = new Map()
    for (const key of keys) {
      const name = normalized(key)
      if (!name) continue
      const raw = own(data, key)
      node.set(name, node.has(name) && node.get(name) !== raw ? conflict : raw)
    }
    if (node.get('disabled') === true || node.get('expired') === true) return
    const scope = declarations(node, context)
    for (const [name, raw] of node) {
      if (raw == null || raw === '') continue
      if (!box && wrappers.has(name)) {
        if (object(raw) || Array.isArray(raw)) walk(raw, scope, group, depth + 1, wallets.has(name) ? 'balance' : '')
        continue
      }
      const spec = field(name, box)
      if (!spec) continue
      if (spec.stem === 'total' && ['count', 'page', 'offset', 'items'].some(key => node.has(key))) continue
      const local = fieldUnits(node, spec, scope)
      if (object(raw)) walk(raw, local, group, depth + 1, spec.key)
      else if (!Array.isArray(raw)) add(spec.key, raw, local, group)
    }
  }

  walk(json, empty, '', 0)
  const rows = [...found.values()].filter(Boolean)
  rows.sort((a, b) => priority.get(a.key) - priority.get(b.key))
  const metrics = normalizeMetrics(rows)
  return incomplete || metrics.length < rows.length ? { metrics, incomplete: true } : { metrics }
}
