// 解析已经取得的结构化云账单。无需保存云厂商的签名凭据，不探测云 API。
import { decimal, isBusinessFailure, normalizeMetrics, unitOf } from './discovery.js'
import { CURRENCY_CODES, currencyDecimals } from './format.js'

const iso = new Set(CURRENCY_CODES)
const plain = obj => obj !== null && typeof obj === 'object' && !Array.isArray(obj)
const types = new Map([[1, 'balance'], [2, 'credit'], [5, 'reward'], [7, 'deposit'], [8, 'allocatable']])
const fields = [
  ['cash', 'CashAccountBalance'], ['income', 'IncomeIntoAccountBalance'], ['gift', 'PresentAccountBalance'],
  ['frozen', 'FreezeAmount'], ['overdue', 'OweAmount'], ['creditLimit', 'CreditAmount'],
  ['credit', 'RealCreditBalance'], ['temporaryCredit', 'TempCredit'],
]

function currency (node, parent) {
  const names = ['Currency', 'currency', 'currency_code', 'CurrencyCode', 'Unit', 'unit']
  const values = names.map(k => node[k]).filter(v => v != null && v !== '')
  if (!values.length && parent) return currency(parent, null)
  if (!values.length) return ''
  const unit = unitOf(values[0])
  return iso.has(unit) && values.every(v => unitOf(v) === unit) ? unit : null
}

function valid (node) {
  return plain(node) && !isBusinessFailure(node) &&
    ['divisor', 'multiplier', 'scale', 'Scale', 'Multiplier', 'Divisor'].every(k =>
      node[k] == null || decimal(node[k]) === 1)
}

export function cloudWallet (json) {
  if (!plain(json)) return null
  const rows = []
  let incomplete = false
  function add (key, raw, unit, group = '', scaled = false) {
    if (raw == null || raw === '') return
    let value = decimal(raw)
    if (scaled && value !== null) {
      const [n, e = '0'] = String(value).split('e')
      value = decimal(n + 'e' + (Number(e) - 2))
    }
    if (value === null || unit === null) incomplete = true
    else rows.push({ key, value, unit, group })
  }
  const data = json.Data
  const response = json.Response
  const result = json.Result
  const wallets = json.account_balances
  if (plain(data) && Object.hasOwn(data, 'AvailableAmount') &&
      (Object.hasOwn(data, 'AvailableCashAmount') || Object.hasOwn(data, 'MybankCreditAmount'))) {
    // 阿里云 QueryAccountBalance。可用额度和现金余额必须分列。
    if (!valid(json) || !valid(data)) return { metrics: [], incomplete: true }
    const unit = currency(data, json)
    add('remaining', data.AvailableAmount, unit)
    add('cash', data.AvailableCashAmount, unit)
    add('creditLimit', data.CreditAmount, unit)
    add('bankCredit', data.MybankCreditAmount, unit)
    add('quotaLimit', data.QuotaLimit, 'quota')
  } else if (plain(response) && (Object.hasOwn(response, 'RealBalance') || Object.hasOwn(response, 'Balance')) &&
      (Object.hasOwn(response, 'CashAccountBalance') || Object.hasOwn(response, 'RealCreditBalance'))) {
    // 腾讯云 DescribeAccountBalance。Balance 是旧的兼容字段。未明示币种时原样保留分。
    if (!valid(json) || !valid(response)) return { metrics: [], incomplete: true }
    const base = currency(response, json)
    const unit = base === '' ? 'minor' : currencyDecimals(base) === 2 ? base : null
    const push = (key, raw) => add(key, raw, unit, '', unit !== 'minor')
    push('available', response.RealBalance ?? response.Balance)
    for (const [key, name] of fields) push(key, response[name])
    if (response.RealCreditBalance == null) push('creditBeforeFreeze', response.CreditBalance)
  } else if (plain(result) && (json.ResponseMetadata?.Action === 'QueryBalanceAcct' ||
      (Object.hasOwn(result, 'AvailableBalance') && Object.hasOwn(result, 'ArrearsBalance') && Object.hasOwn(result, 'FreezeAmount')))) {
    // 火山引擎账单直接给出可用余额。无法从其中任何一项单独还原另一项。
    if (!valid(json) || !valid(result) || isBusinessFailure(json.ResponseMetadata)) return { metrics: [], incomplete: true }
    const unit = currency(result, json)
    add('available', result.AvailableBalance, unit)
    add('cash', result.CashBalance, unit)
    add('creditLimit', result.CreditLimit, unit)
    add('frozen', result.FreezeAmount, unit)
    add('overdue', result.ArrearsBalance, unit)
  } else if (Array.isArray(wallets) && wallets.some(w => plain(w) && Object.hasOwn(w, 'account_type') && Object.hasOwn(w, 'measure_id'))) {
    if (!valid(json)) return { metrics: [], incomplete: true }
    // 华为云 ListPartnerBalances。度量 1 为主货币单位，不套用其他计量。
    if (wallets.length > 24) incomplete = true
    for (const [i, w] of wallets.slice(0, 24).entries()) {
      const name = types.get(decimal(w?.account_type))
      if (!valid(w) || !name || decimal(w.measure_id) !== 1) {
        incomplete = true
        continue
      }
      const unit = currency(w, json)
      const group = wallets.length > 1 ? 'item' + (i + 1) : ''
      add(name, w.amount, unit, group)
      if (name === 'credit') add('creditLimit', w.credit_amount, unit, group)
      add('earmarked', w.designated_amount, unit, group)
    }
  } else return null
  return { metrics: normalizeMetrics(rows), incomplete: incomplete || rows.length > 24 }
}
