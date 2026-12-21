#!/usr/bin/env node
// 引用体检：用 tsc --checkJs 抓「调用了不存在的符号 / 读了不存在的属性」，
// 跟基线比只报新增，避免存量噪音淹没真问题。
//
//   node scripts/refcheck.mjs            比对基线，有新增就退出码 1
//   node scripts/refcheck.mjs --update   重写基线（确认当前错误都可接受后）
//   node scripts/refcheck.mjs --list     列出当前全部错误
//
// 基线只记「文件 + 错误码 + 消息」，不含行列号：改代码导致行号漂移不会误报。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const baselinePath = path.join(root, '.tscheck-baseline.json')
const tscBin = path.join(root, 'node_modules', '.bin', 'tsc')

const mode = process.argv.includes('--update') ? 'update'
  : process.argv.includes('--list') ? 'list' : 'diff'

if (!fs.existsSync(tscBin)) {
  console.error('找不到 node_modules/.bin/tsc —— 先跑 npm install')
  process.exit(2)
}

// `--pretty false` 是硬要求：tsc 在有 TTY / 设了 FORCE_COLOR 时会输出带 ANSI 的
// `file:row:col - error TSxxxx` 格式，下面的解析器只认 `file(row,col): error ...`。
// 格式一变就「一条都解析不出来」，而这个脚本的语义是「没解析到 = 没新增」——
// 于是编译失败反而报绿。同理，没有位置的诊断（TS18003「没找到输入文件」等）也必须当失败：
// 那说明 include 没匹配到任何文件，本来就等于什么都没检查。
let raw = ''
let tscStatus = 0
try {
  raw = execFileSync(tscBin, ['-p', 'tsconfig.check.json', '--pretty', 'false'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
} catch (err) {
  // 有类型错误时 tsc 本身返回非零，这里的 stdout 才是诊断正文。
  if (typeof err.status === 'number') tscStatus = err.status
  else tscStatus = 1
  raw = `${err.stdout || ''}${err.stderr || ''}`
}

const LINE = /^(.+?)\((\d+),(\d+)\): (error) (TS\d+): (.+)$/
const found = new Map() // key -> { file, code, msg, at: [...] }
const unparsed = [] // 有 error TS 但不是可解析格式的行（无位置的诊断、换过格式的输出）
for (const line of raw.split('\n')) {
  const text = line.trim()
  if (!text.includes('error TS')) continue
  const m = line.match(LINE)
  if (!m) {
    if (unparsed.length < 10) unparsed.push(text)
    continue
  }
  const [, file, row, col, , code, msg] = m
  const key = `${file} | ${code} | ${msg}`
  if (!found.has(key)) found.set(key, { file, code, msg, at: [] })
  found.get(key).at.push(`${row}:${col}`)
}

const keys = [...found.keys()].sort()

// 体检本身必须先可信：解析不出诊断、或一条都没解析到却退出非零，都不许报绿。
function failOpen (reason) {
  console.log(`体检失败：${reason}`)
  console.log(`tsc 退出码 ${tscStatus}，解析到 ${keys.length} 条诊断。原始输出（前 800 字）：`)
  console.log(raw.slice(0, 800))
  console.log('\nFAIL（体检不可信，不能据此判断引用是否完好）')
  process.exit(1)
}

if (unparsed.length > 0) {
  failOpen('有 tsc 诊断的格式解析不了（无位置的诊断，或 tsc 换了输出格式）')
}
if (tscStatus !== 0 && keys.length === 0) {
  failOpen('tsc 退出码非零却一条诊断都解析不到')
}

if (mode === 'list') {
  for (const k of keys) console.log(`  ${k}  @${found.get(k).at.join(',')}`)
  console.log(`\n共 ${keys.length} 条`)
  process.exit(0)
}

if (mode === 'update') {
  fs.writeFileSync(baselinePath, `${JSON.stringify({ generated: new Date().toISOString(), errors: keys }, null, 2)}\n`)
  console.log(`基线已写入 ${path.relative(process.cwd(), baselinePath) || baselinePath}：${keys.length} 条`)
  process.exit(0)
}

const baseline = fs.existsSync(baselinePath)
  ? new Set(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).errors || [])
  : new Set()

const keySet = new Set(keys)
const added = keys.filter(k => !baseline.has(k))
const gone = [...baseline].filter(k => !keySet.has(k))

console.log(`基线 ${baseline.size} 条，本次 ${keys.length} 条`)

if (added.length) {
  console.log(`\n新增 ${added.length} 条 —— 这几处要么是真错，要么改漏了引用：`)
  for (const k of added) console.log(`  + ${k}\n    @${found.get(k).at.join(',')}`)
}
if (gone.length) {
  console.log(`\n消失 ${gone.length} 条（改好了，或结构变了；确认后可 --update 收基线）：`)
  for (const k of gone.slice(0, 8)) console.log(`  - ${k}`)
  if (gone.length > 8) console.log(`  … 共 ${gone.length} 条`)
}

if (added.length) {
  console.log('\nFAIL')
  process.exit(1)
}
console.log('\nOK（无新增）')
