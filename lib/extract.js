// 路径解析与数值提取：纯函数，不抛异常。
const MAX_PATH_LENGTH = 256
const PATH_RE = /^[A-Za-z_$][\w$]*(\[\d+\]|\.[A-Za-z_$][\w$]*)*$/
const SUM_PATH_RE = /^[A-Za-z_$][\w$]*(\[\d*\]|\.[A-Za-z_$][\w$]*)*$/
const WILDCARD = Symbol('wildcard')

function pathBody (path) {
  return path.startsWith('$.') ? path.slice(2) : path
}

// 路径解析结果按原文缓存：一次刷新里同一批字段路径会被反复解析
// （平衡/明细/附加/用量各行，每次取数都要 validate + 求值两遍），
// 解析是纯函数、返回的数组只被读，所以可以安全复用。
// 上限只防病态输入把内存撑开（字段路径来自配置，正常只有个位数）。
const PARSE_CACHE_LIMIT = 512
const parseCache = new Map()

function cachedParse (key, compute) {
  const hit = parseCache.get(key)
  if (hit !== undefined) return hit
  const value = compute()
  if (parseCache.size >= PARSE_CACHE_LIMIT) parseCache.clear()
  parseCache.set(key, value)
  return value
}

function parsePath (path) {
  if (typeof path !== 'string') return null
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return null
  return cachedParse(`p\u0000${path}`, () => {
    const body = pathBody(path)
    if (body.length === 0 || !PATH_RE.test(body)) return null
    return Object.freeze(body
      .replace(/\[(\d+)\]/g, '.$1')
      .split('.')
      .map((segment) => (/^\d+$/.test(segment) ? Number(segment) : segment)))
  })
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
  return cachedParse(`s\u0000${path}`, () => {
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
    return Object.freeze(parts)
  })
}

export function validateSumPath (path) {
  return parseSumPath(path) !== null
}

// [] 通配的访问预算：防止远端返回深层嵌套数据、配置又写了很多 [] 时组合爆炸。
const MAX_WILDCARD_VISITS = 100000

// 求和遍历：返回 null 表示这一支「取不到/不是数字」，调用方据此判定整笔合计未知。
// 2026-11-28（审查 P1-5）：原来是「收集所有值再跳过非法项」，于是 {data:[{amount:5},{}]}
// 算出 5 被当成完整合计——漏算的分支没有任何痕迹。现在改成逐支判断：任何一支缺失或
// 非数字，整笔合计按未知处理（宁可显示「—」也不显示错数）。
function sumNode (node, parts, index, budget, seenData) {
  if (budget.exceeded) return null
  budget.visits += 1
  if (budget.visits > MAX_WILDCARD_VISITS) {
    budget.exceeded = true
    return null
  }
  if (index >= parts.length) return pickNumber(node)
  if (node === null || node === undefined) return null
  const part = parts[index]
  if (part === WILDCARD) {
    let items = null
    if (Array.isArray(node)) items = node
    else if (typeof node === 'object') items = Object.values(node)
    if (items === null) return null
    // 顶层/尚未见过任何数据就遇到空数组 = 没数据（未知）；前面已经有数据、
    // 只是这一层为空 → 这一支是 0（与 2026-11-27 的语义一致）。
    if (items.length === 0) return seenData ? 0 : null
    let sum = 0
    for (const item of items) {
      const value = sumNode(item, parts, index + 1, budget, true)
      if (value === null) return null
      sum += value
    }
    return sum
  }
  if (typeof part === 'number') {
    if (Array.isArray(node)) {
      if (!Object.hasOwn(node, part)) return null
      return sumNode(node[part], parts, index + 1, budget, seenData)
    }
    // 数字下标也能落在对象上（服务端有时用 {"0": …} 这种键）。
    if (typeof node === 'object' && Object.hasOwn(node, String(part))) {
      return sumNode(node[String(part)], parts, index + 1, budget, seenData)
    }
    return null
  }
  if (typeof node !== 'object' || !Object.hasOwn(node, part)) return null
  return sumNode(node[part], parts, index + 1, budget, seenData)
}

// 支持 [] 通配的路径求和：命中数值（含数字字符串）累加；无命中返回 null。
// budget 可在多个操作数之间共享（evalExpression 里整条表达式共用一份访问预算）。

// 已解析的路径直接求和：evalExpression 已经 parse 过一遍，不再二次解析。
function sumPartsWithBudget (obj, parts, budget) {
  const sum = sumNode(obj, parts, 0, budget, false)
  if (budget.exceeded) return null
  // 2026-11-27 全检 P2：[] 命中内层空数组时原来返回 null，用量/花费行被整条丢弃；
  // 前面有数据、只是这一层数组为空 → 0，显示 $0.00 / 0 而不是「—」。
  // （空支已在 sumNode 里按 seenData 规则折成 0，这里只剩真正的未知。）
  return sum !== null && Number.isFinite(sum) ? sum : null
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

// 响应头取值（2026-12-06）：有的站点余额只在响应头里，JSON 体里根本没有——OpenKodo
// 就是这样，`x-openkodo-credits-remaining-micros` 是唯一能拿到余额的地方，它的
// /api/auth/me 只认浏览器 cookie，API key 打不进去。
//
// 语法 `@header:<小写名字>`。用 `@` 开头是为了跟现有路径语法彻底分开：PATH_RE 要求
// 字母开头，`@header:x` 永远进不了 parsePath，不会和 `a.b` 撞车。只给 balancePath 用，
// 明细/用量还是走 JSON 路径。
const HEADER_PATH_PREFIX = '@header:'
const MAX_HEADER_NAME_CHARS = 128
// RFC 7230 token 字符集，小写收口（Headers.get 本身不区分大小写）。
const HEADER_NAME_RE = /^[a-z0-9][a-z0-9!#$%&'*+.^_`|~-]*$/

export function headerNameOf (expression) {
  if (typeof expression !== 'string') return null
  const text = expression.trim()
  if (!text.startsWith(HEADER_PATH_PREFIX)) return null
  const name = text.slice(HEADER_PATH_PREFIX.length).trim().toLowerCase()
  if (name.length === 0 || name.length > MAX_HEADER_NAME_CHARS) return null
  return HEADER_NAME_RE.test(name) ? name : null
}

export function validateExpression (expression) {
  const parsed = parseExpression(expression)
  if (parsed === null) return false
  // 单段必须是普通路径；多段表达式里允许 100 这类数字常量（如 100 - percent）。
  if (parsed.parts.length === 1) return validateSumPath(parsed.parts[0])
  return parsed.parts.every((part) => isNumericLiteral(part) || validateSumPath(part))
}

// 求值：任一操作数取不到 → null（宁可该行不显示，也不显示错数）。
// 每个操作数只解析一次（原来是「先 validate 再 sumWithBudget」各解析一遍）。
export function evalExpression (obj, expression) {
  const parsed = parseExpression(expression)
  if (parsed === null) return null
  const single = parsed.parts.length === 1
  let total = null
  // 整条表达式的 [] 访问预算共享，避免用 a[]+a[]+… 绕过单次预算。
  const budget = { visits: 0, exceeded: false }
  for (let index = 0; index < parsed.parts.length; index++) {
    const part = parsed.parts[index]
    let value
    // 单段表达式只能是普通路径（`100` 这种纯数字在单段里仍然不合法）。
    if (!single && isNumericLiteral(part)) {
      value = Number(part)
    } else {
      const operand = parseSumPath(part)
      if (operand === null) return null
      value = sumPartsWithBudget(obj, operand, budget)
    }
    if (value === null) return null
    if (index === 0) total = value
    else total = parsed.ops[index - 1] === '+' ? total + value : total - value
  }
  return Number.isFinite(total) ? total : null
}
