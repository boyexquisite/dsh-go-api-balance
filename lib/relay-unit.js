// 仅解释中转站 /api/status 中的原始 quota。已经换算过的账单与钱包金额不使用这里的除数。
import { decimal, isBusinessFailure, unitOf } from './discovery.js'
import { symbolForCurrency } from './format.js'

const STATUS_FIELDS = [
  'quota_display_type', 'display_type', 'display_in_currency', 'quota_per_unit',
  'usd_exchange_rate', 'custom_currency_symbol', 'custom_currency_exchange_rate',
]

function field (object, name) {
  return Object.getOwnPropertyDescriptor(object, name)?.value
}

function validResponse (object) {
  if (object === null || typeof object !== 'object' || Array.isArray(object) || isBusinessFailure(object)) return false
  if (field(object, 'code') === false || field(object, 'status') === false) return false
  for (const name of ['success', 'Success', 'ok', 'OK']) {
    if (!Object.hasOwn(object, name)) continue
    const flag = field(object, name)
    if (flag !== true && flag !== 1 && !(typeof flag === 'string' && /^(true|1)$/i.test(flag.trim()))) return false
  }
  return true
}

function positive (raw) {
  const number = decimal(raw)
  return number !== null && number > 0 ? number : null
}

function rawQuota () {
  return { divisor: 1, multiplier: 1, symbol: '', decimals: 0 }
}

function currencyUnit (divisor, multiplier, symbol) {
  // 单个因子合法，除法后再乘汇率仍可能溢出或把一份非零配额换算为零。
  if (multiplier === null || multiplier / divisor === 0 ||
      !Number.isFinite(Number.MAX_SAFE_INTEGER / divisor * multiplier)) return null
  return { divisor, multiplier, symbol, decimals: 2 }
}

function customSymbol (raw) {
  // 没有可用的自定义符号时，沿用 New API 的通用货币符号。不可将长文本截成凭据前缀。
  if (typeof raw !== 'string' || raw.length > 16) return '¤'
  const symbol = raw.trim()
  if (symbolForCurrency(symbol) || /^(?:[A-Z]{0,3}\p{Sc}|\p{Extended_Pictographic}\uFE0F?)$/u.test(symbol)) return symbol
  if (/^(?:\p{Script=Han}{0,3}[币元点豆钻]|积分|点数|credits?|coins?|points?|tokens?|pts)$/iu.test(symbol)) return symbol
  return '¤'
}

// New API 的 quota_display_type 是主字段，旧端的 display_in_currency 与之同时返回时应当一致。
// One API 没有主字段，旧协议中 display_in_currency=true 且给出 quota_per_unit 才能折算美元。
// https://github.com/QuantumNous/new-api/blob/main/setting/operation_setting/general_setting.go
// https://github.com/songquanpeng/one-api/blob/main/web/default/src/helpers/render.js
export function unitFromStatus (json) {
  if (!validResponse(json)) return null
  let data = json
  if (Object.hasOwn(json, 'data')) {
    data = field(json, 'data')
    // 反代和实际响应各给了一部分配置时，不跨层拼凑换算条件。
    if (!validResponse(data) || STATUS_FIELDS.some((name) => Object.hasOwn(json, name))) return null
  }

  const currency = field(data, 'display_in_currency')
  if (Object.hasOwn(data, 'display_in_currency') && typeof currency !== 'boolean') return null
  const divisor = positive(field(data, 'quota_per_unit'))
  if (!Object.hasOwn(data, 'quota_display_type')) {
    // New API v0.9.0 的状态也含 usd_exchange_rate，但当时 renderQuota 明确只除以站点除数。
    // https://github.com/QuantumNous/new-api/blob/v0.9.0/web/src/helpers/render.jsx#L859-L875
    // 若另有单位声明或自定义币种配置，不把缺少主字段的新响应当成旧版美元站。
    if (currency === undefined || divisor === null ||
        ['display_type', 'quotaDisplayType', 'currency', 'unit', 'currency_code', 'currencyCode',
          'quota_unit', 'quotaUnit', 'custom_currency_symbol', 'custom_currency_exchange_rate']
          .some((name) => Object.hasOwn(data, name))) return null
    if (!currency) return rawQuota()
    return currencyUnit(divisor, 1, '$')
  }

  const type = field(data, 'quota_display_type')
  if (typeof type !== 'string' || type.length > 32) return null
  const display = type.trim().toUpperCase()
  for (const fieldName of ['currency', 'unit', 'currency_code', 'currencyCode', 'quota_unit', 'quotaUnit', 'quotaDisplayType']) {
    if (!Object.hasOwn(data, fieldName)) continue
    const specified = unitOf(field(data, fieldName))
    if (specified !== display && !(display === 'TOKENS' && ['quota', 'tokens'].includes(specified))) return null
  }
  if (Object.hasOwn(data, 'display_type')) {
    const alias = field(data, 'display_type')
    if (typeof alias !== 'string' || alias.length > 32 || alias.trim().toUpperCase() !== display) return null
  }
  if (display === 'TOKENS') return currency === true ? null : rawQuota()
  if (currency === false || divisor === null) return null

  switch (display) {
    case 'USD':
      return currencyUnit(divisor, 1, '$')
    case 'CNY':
      return currencyUnit(divisor, positive(field(data, 'usd_exchange_rate')), '¥')
    case 'CUSTOM':
      return currencyUnit(divisor, positive(field(data, 'custom_currency_exchange_rate')),
        customSymbol(field(data, 'custom_currency_symbol')))
    default:
      return null
  }
}
