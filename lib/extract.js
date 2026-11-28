// 路径解析与数值提取：纯函数，不抛异常。
const MAX_PATH_LENGTH = 256
const PATH_RE = /^[A-Za-z_$][\w$]*(\[\d+\]|\.[A-Za-z_$][\w$]*)*$/
const SUM_PATH_RE = /^[A-Za-z_$][\w$]*(\[\d*\]|\.[A-Za-z_$][\w$]*)*$/
const WILDCARD = Symbol('wildcard')

function pathBody (path) {
  return path.startsWith('$.') ? path.slice(2) : path
}

function parsePath (path) {
  if (typeof path !== 'string') return null
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return null
  const body = pathBody(path)
  if (body.length === 0 || !PATH_RE.test(body)) return null
  return body
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment))
}

export function validatePath (path) {
  return parsePath(path) !== null
}

export function getByPath (obj, path) {
  const parts = parsePath(path)
  if (parts === null) return undefined
  let current = obj
  for (const key of parts) {
    if (current === null || current === undefined) return undefined
    const type = typeof current
    if ((type !== 'object' && type !== 'function') || !Object.hasOwn(current, key)) return undefined
    current = current[key]
  }
  return current
}

export function pickNumber (value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return null
    const number = Number(text)
    return Number.isFinite(number) ? number : null
  }
  return null
}

function parseSumPath (path) {
  if (typeof path !== 'string') return null
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return null
  const body = pathBody(path)
  if (body.length === 0 || !SUM_PATH_RE.test(body)) return null
  const parts = []
  const tokenRe = /[A-Za-z_$][\w$]*|\[\d*\]/g
  for (const match of body.matchAll(tokenRe)) {
    const token = match[0]
    if (token.startsWith('[')) {
      parts.push(token === '[]' ? WILDCARD : Number(token.slice(1, -1)))
    } else {
      parts.push(token)
    }
  }
  return parts
}

export function validateSumPath (path) {
  return parseSumPath(path) !== null
}

// [] 通配的访问预算：防止远端返回深层嵌套数据、配置又写了很多 [] 时组合爆炸。
const MAX_WILDCARD_VISITS = 100000

function collectValues (node, parts, index, out, budget) {
  if (budget.exceeded) return
  budget.visits += 1
  if (budget.visits > MAX_WILDCARD_VISITS) {
    budget.exceeded = true
    return
  }
  if (index >= parts.length) {
    out.push(node)
    return
  }
  if (node === null || node === undefined) return
  const part = parts[index]
  if (part === WILDCARD) {
    let items = null
    if (Array.isArray(node)) items = node
    else if (typeof node === 'object') items = Object.values(node)
    if (items === null) return
    for (const item of items) collectValues(item, parts, index + 1, out, budget)
    return
  }
  if (typeof part === 'number') {
    if (Array.isArray(node)) {
      if (Object.hasOwn(node, part)) collectValues(node[part], parts, index + 1, out, budget)
    } else if (typeof node === 'object' && Object.hasOwn(node, String(part))) {
      collectValues(node[String(part)], parts, index + 1, out, budget)
    }
    return
  }
  if (typeof node === 'object' && Object.hasOwn(node, part)) {
    collectValues(node[part], parts, index + 1, out, budget)
  }
}

// 支持 [] 通配的路径求和：命中数值（含数字字符串）累加；无命中返回 null。
// budget 可在多个操作数之间共享（evalExpression 里整条表达式共用一份访问预算）。
// 路径尾部状态：'data' 有值 / 'empty' 明确是空数组 / 'missing' 路径断了（未知）。
// 早期实现只看通配后的 items[0]，于是 {results: []} 与 {results: [{}]}（缺 amount）混在一起时
// 会直接返回 0，把「缺字段」伪装成「当月零消耗」。
function tailState (node, parts, index, seenData = false) {
  if (index >= parts.length) return 'data'
  if (node === null || node === undefined) return 'missing'
  const part = parts[index]
  if (part === WILDCARD) {
    let items = null
    if (Array.isArray(node)) items = node
    else if (typeof node === 'object') items = Object.values(node)
    if (items === null) return 'missing'
    // 顶层/尚未见过任何数据就遇到空数组 = 没数据，不是 0（与旧语义一致）。
    if (items.length === 0) return seenData ? 'empty' : 'missing'
    let sawData = false
    let sawMissing = false
    let sawEmpty = false
    for (const item of items) {
      const state = tailState(item, parts, index + 1, true)
      if (state === 'data') sawData = true
      else if (state === 'missing') sawMissing = true
      else sawEmpty = true
    }
    // 有分支缺字段 → 总数不可信，按未知处理；全都为空才是真的 0。
    if (sawMissing) return 'missing'
    if (sawData) return 'data'
    return sawEmpty ? 'empty' : 'missing'
  }
  if (typeof part === 'number') {
    if (!Array.isArray(node) || !Object.hasOwn(node, part)) return 'missing'
    return tailState(node[part], parts, index + 1, seenData)
  }
  if (typeof node !== 'object' || !Object.hasOwn(node, part)) return 'missing'
  return tailState(node[part], parts, index + 1, seenData)
}

function sumWithBudget (obj, path, budget) {
  const parts = parseSumPath(path)
  if (parts === null) return null
  const values = []
  collectValues(obj, parts, 0, values, budget)
  if (budget.exceeded) return null
  let sum = 0
  let found = false
  for (const value of values) {
    const number = pickNumber(value)
    if (number === null) continue
    sum += number
    found = true
  }
  if (found && Number.isFinite(sum)) return sum
  // 2026-11-27 全检 P2：[] 命中内层空数组时原来返回 null，用量/花费行被整条丢弃；
  // 前面有数据、只是这一层数组为空 → 0，显示 $0.00 / 0 而不是「—」。
  if (tailState(obj, parts, 0) === 'empty') return 0
  return null
}

// ---------- 算术表达式（v2.0） ----------
// 只允许「路径 + 路径 - 路径」，用于 订阅剩余 = 总量 - 已用、余额 = 现金 + 赠送。
// 路径本身不含 + / -，所以可以直接按符号切分；不使用 eval，避免注入。
const MAX_EXPRESSION_LENGTH = 512

function isNumericLiteral (text) {
  return /^\d+(?:\.\d+)?$/.test(text)
}

function parseExpression (expression) {
  if (typeof expression !== 'string') return null
  const text = expression.trim()
  if (text === '' || text.length > MAX_EXPRESSION_LENGTH) return null
  const parts = []
  const ops = []
  let buffer = ''
  for (const char of text) {
    if (char === '+' || char === '-') {
      if (buffer.trim() === '') return null
      parts.push(buffer.trim())
      ops.push(char)
      buffer = ''
    } else {
      buffer += char
    }
  }
  if (buffer.trim() === '') return null
  parts.push(buffer.trim())
  return { parts, ops }
}

// 命中 + / - 的旧路径字段用这个判断走表达式分支。
export function isExpression (value) {
  return typeof value === 'string' && /[+-]/.test(value)
}

export function validateExpression (expression) {
  const parsed = parseExpression(expression)
  if (parsed === null) return false
  // 单段必须是普通路径；多段表达式里允许 100 这类数字常量（如 100 - percent）。
  if (parsed.parts.length === 1) return validateSumPath(parsed.parts[0])
  return parsed.parts.every((part) => isNumericLiteral(part) || validateSumPath(part))
}

// 求值：任一操作数取不到 → null（宁可该行不显示，也不显示错数）。
export function evalExpression (obj, expression) {
  const parsed = parseExpression(expression)
  if (parsed === null) return null
  const single = parsed.parts.length === 1
  for (const part of parsed.parts) {
    if (single ? !validateSumPath(part) : (!isNumericLiteral(part) && !validateSumPath(part))) return null
  }
  let total = null
  // 整条表达式的 [] 访问预算共享，避免用 a[]+a[]+… 绕过单次预算。
  const budget = { visits: 0, exceeded: false }
  for (let index = 0; index < parsed.parts.length; index++) {
    const part = parsed.parts[index]
    const value = isNumericLiteral(part) ? Number(part) : sumWithBudget(obj, part, budget)
    if (value === null) return null
    if (index === 0) total = value
    else total = parsed.ops[index - 1] === '+' ? total + value : total - value
  }
  return Number.isFinite(total) ? total : null
}
