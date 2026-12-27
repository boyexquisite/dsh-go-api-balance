// 存储层：配置与结果缓存的读写、provider 校验与字段收口。
import fs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AUTH_TYPES, PRESET_IDS } from './constants.js'
import { validatePath, validateExpression, headerNameOf } from './extract.js'
import { HTTPS_ONLY_MESSAGE, isParsableHttpUrl, isSafeUrl, urlInputError, urlSafetyError } from './url.js'

// 假文件系统上 Node 的递归 mkdir 可能死循环（同仓 token-usage 审计 V-02：/proc 路径把宿主卡到 95% CPU），
// 配置写入前先拒绝这类路径；DSH_HOME 被指到 /proc、/sys、/dev 时只报错、不卡死。
const PSEUDO_FS_ROOTS = process.platform === 'win32' ? [] : ['/proc', '/sys', '/dev']
function isPseudoFsPath (target) {
  if (PSEUDO_FS_ROOTS.length === 0) return false
  let resolved
  try {
    resolved = path.resolve(target)
  } catch {
    return true
  }
  return PSEUDO_FS_ROOTS.some((root) => resolved === root || resolved.startsWith(root + path.sep))
}

/**
 * 锁文件身份：dev:ino + birthtime。
 *
 * 2026-12-02 复查（和 dsh-go-files / dsh-go-token-usage 同源）：inode 号会被内核复用 ——
 * 一把锁被接管、另一个实例立刻在同一路径建锁，新锁可能拿到同一个 ino。只比 dev:ino 时，
 * 「接管已死的锁」「写前复核」「释放自己的锁」都可能作用在别人的活锁上，互斥就破了。
 * 不能用 ctime/mtime 代替：心跳 utimes 每次都会改它们；birthtime 只在创建时定下。
 */
const lockIdOf = (st) => `${st.dev}:${st.ino}:${st.birthtimeNs}`

export const CONFIG_VERSION = 1
export const RESULTS_VERSION = 1

const MAX_PROVIDERS = 24
const MAX_SECRET = 2048
const MAX_URL = 2048
const MAX_NAME = 24
const MAX_SYMBOL = 8
const MAX_TEXT = 4096
const MAX_USAGE_URL = 512
const MAX_USAGE_ARRAY_PATH = 120
const MAX_USAGE_FIELDS = 4
const MAX_EXTRA_FIELDS = 4
const FIELD_KINDS = ['money', 'count', 'text', 'date', 'datetime']
const ID_RE = /^p_[a-z0-9]{6,12}$/
const MIN_FACTOR = 0.000001
const MAX_FACTOR = 1e12
const TIMEOUT_MIN = 4000
const TIMEOUT_MAX = 30000
// HTTP header names are RFC 7230 tokens; fetch silently ignores or rejects the
// hop-by-hop/automatic ones, which would leave a saved config that never works.
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
/** 控制字符/双向控制符/BOM：名称与货币符号不允许带进原生视图。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/
const FORBIDDEN_HEADER_NAMES = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'expect', 'te', 'trailer',
])
const HEADER_VALUE_BAD_RE = /[\r\n\0]/
// fetch 的 header 值是 ByteString（可打印 ASCII + tab），中文等会直接抛 TypeError。
const HEADER_VALUE_ASCII_RE = /[^\t\x20-\x7e]/

function headerNameError (name, label) {
  if (HEADER_VALUE_BAD_RE.test(name) || !HEADER_NAME_RE.test(name)) {
    return `${label}只能包含字母、数字和 !#$%&'*+-.^_\`|~，不能含空格或换行`
  }
  if (FORBIDDEN_HEADER_NAMES.has(name.toLowerCase())) {
    return `${label}不能是 ${name}（由请求库自动管理）`
  }
  return ''
}

function headerValueError (value, label) {
  const text = String(value)
  if (HEADER_VALUE_BAD_RE.test(text)) return `${label}不能含换行或空字符`
  if (HEADER_VALUE_ASCII_RE.test(text)) return `${label}只能包含可打印 ASCII 字符（中文/emoji 请改用 URL 编码或请求体）`
  return ''
}

// ---------- http(s) 字段的共用校验 ----------
// url / loginUrl / usageUrl / extraUrl 四个字段走同一套阶梯，只有前缀和长度上限不同：
//   原文字符串（控制字符/空白）→ 长度 → 能否按 URL 解析 → userinfo → https 或本机回环。
// 顺序是硬要求（2026-11-28「原始输入先校验」）：任何 trim/归一化都必须发生在原文安全之后，
// 否则「 https://a.com 」会被洗成合法地址，与严格原文校验的承诺不符。
const URL_SCHEME_MESSAGE = '要以 http:// 或 https:// 开头'

function httpUrlProblem (value, { prefix, max, schemeFirst = false }) {
  if (value === '') return ''
  if (schemeFirst && !/^https?:\/\//i.test(value)) return `${prefix}${URL_SCHEME_MESSAGE}`
  if (value.length > max) return `${prefix}最多 ${max} 个字符`
  if (!isHttpUrl(value)) return `${prefix}${URL_SCHEME_MESSAGE}`
  const unsafe = urlSafetyError(value)
  if (unsafe !== '') return unsafe
  return isSafeUrl(value) ? '' : HTTPS_ONLY_MESSAGE
}

/**
 * 原文级校验：只拦「任何归一化都不能洗白」的字符（控制字符/空白）。
 * 命中时必须**停在这一步**，不再往下判长度/协议/回环——原分支结构就是这样，
 * 而且把原始输入的问题和归一化后的判断混在一起报，最容易误判成「看着填的是 A 家」。
 */
function rawUrlProblem (raw) {
  return typeof raw === 'string' ? urlInputError(raw) : ''
}

// ---------- 基础工具 ----------

function str (value) {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  return String(value)
}

function trimmed (value) {
  return str(value).trim()
}

function charLength (value) {
  return [...value].length
}

function toBool (value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const text = String(value).trim().toLowerCase()
  if (text === '') return fallback
  return !(text === 'false' || text === '0' || text === 'no' || text === 'off')
}

function toNumber (value) {
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return NaN
    return Number(text)
  }
  return NaN
}

// 语法层只校验 http(s)；是否允许明文 http 由 isSafeUrl 单独判断（仅本机回环放行）。
const isHttpUrl = isParsableHttpUrl

function freshProviders () {
  return []
}

function freshSettings () {
  return {
    refreshOnOpen: true,
    timeoutMs: 12000,
  }
}

// ---------- 路径与默认值 ----------

// `os.homedir()` 在 Android 应用 uid（没有 passwd 记录）上会抛 SystemError，
// HOME="" 或 "/" 也不能当配置目录；$DSH_HOME 指到假文件系统时同样不可用。
// 逐级回落，保证手机本机引擎里插件能启动（口径与同仓 dsh-go-token-usage 一致）。
export function resolveHome (env = process.env) {
  const pick = (value) => {
    const text = String(value ?? '').trim()
    if (text === '' || text === '/' || text === '\\') return ''
    if (isPseudoFsPath(text)) return ''
    return text
  }
  const configured = pick(env && typeof env === 'object' ? env.DSH_HOME : undefined)
  if (configured !== '') return configured
  for (const name of ['HOME', 'USERPROFILE']) {
    const value = pick(env && typeof env === 'object' ? env[name] : undefined)
    if (value !== '') return path.join(value, '.dsh')
  }
  try {
    const home = pick(os.homedir())
    if (home !== '') return path.join(home, '.dsh')
  } catch {
    // Android 应用 uid 没有 passwd 记录：继续往下找
  }
  try {
    const fallback = path.join(process.cwd(), '.dsh')
    if (!isPseudoFsPath(fallback)) return fallback
  } catch {
    // cwd 已删除：继续往下找
  }
  try {
    const temp = path.join(os.tmpdir(), '.dsh')
    if (!isPseudoFsPath(temp)) return temp
  } catch {
    // tmpdir 不可用
  }
  return '.dsh'
}

export function configDir (home = resolveHome()) {
  return path.join(home, 'cache', 'dsh-go-api-balance')
}

export function configPath (home = resolveHome()) {
  return path.join(configDir(home), 'config.json')
}

export function resultsPath (home = resolveHome()) {
  return path.join(configDir(home), 'results.json')
}

export function defaultSettings () {
  return freshSettings()
}

export function defaultConfig () {
  return { v: CONFIG_VERSION, providers: freshProviders(), settings: freshSettings() }
}

export function newProviderId (now = Date.now, rand = Math.random) {
  const at = typeof now === 'function' ? now() : Number(now)
  const random = typeof rand === 'function' ? rand() : Number(rand)
  const timePart = Math.floor(Number.isFinite(Number(at)) ? Number(at) : 0).toString(36)
  const randPart = Math.floor((Number.isFinite(Number(random)) ? Number(random) : 0) * 0x100000000).toString(36)
  const mixed = `${timePart}${randPart}`.replace(/[^a-z0-9]/g, '')
  return `p_${mixed.slice(-8).padStart(8, '0')}`
}

// ---------- 原子写 ----------

const MAX_CONFIG_BYTES = 1024 * 1024

/** dir 必须是 <home>/cache/dsh-go-api-balance 内的真实目录，不能借软链越界。 */
async function safeStorageDir (dir, { create = false } = {}) {
  try {
    if (isPseudoFsPath(dir)) return false
    if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const home = path.resolve(dir, '..', '..')
    const [realHome, realDir] = await Promise.all([fs.realpath(home), fs.realpath(dir)])
    return realDir === realHome || realDir.startsWith(realHome + path.sep)
  } catch {
    return false
  }
}

async function hardenPermissions (file) {
  if (!await safeStorageDir(path.dirname(file))) return
  try {
    const st = await fs.lstat(file)
    if (st.isFile()) await fs.chmod(file, 0o600)
  } catch {
    // 缺失、软链和只读文件系统一律不改
  }
  try {
    const st = await fs.lstat(path.dirname(file))
    if (st.isDirectory()) await fs.chmod(path.dirname(file), 0o700)
  } catch {
    // 同上
  }
}

/** 读普通小文件；软链、FIFO、设备、超大文件和越界目录统一按不可用处理。 */
async function readStorageText (file) {
  if (!await safeStorageDir(path.dirname(file))) return undefined
  let handle
  try {
    const link = await fs.lstat(file)
    if (!link.isFile() || link.size > MAX_CONFIG_BYTES) return undefined
    const flags = fsConstants.O_RDONLY
      | (process.platform === 'win32' ? 0 : (fsConstants.O_NONBLOCK ?? 0))
      | (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0))
    handle = await fs.open(file, flags)
    const st = await handle.stat()
    // lstat 与 open 之间文件可能被换成软链：O_NOFOLLOW 已挡末级，再用 dev+ino 复核一次。
    const sameFile = st.dev === link.dev && st.ino === link.ino // ino-ok: 只读配置，不删不写，最坏读到同名新文件
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES || !sameFile) return undefined
    const buffer = Buffer.alloc(st.size)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    try { await handle.chmod(0o600) } catch { /* best effort */ }
    return buffer.subarray(0, offset).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/**
 * 原子写：唯一临时文件（wx 0600）→ fsync → rename → 目录 fsync。
 * io 参数只给测试注入用（默认 node:fs），方便断言「真的走了临时文件 + rename」，
 * 而不是被改回直接覆盖写还测不出来（审查 ab-test P2-4）。
 */
export async function writeFileAtomic (file, data, io = fs) {
  const dir = path.dirname(file)
  if (isPseudoFsPath(dir) || isPseudoFsPath(file)) {
    throw new Error(`配置目录落在 /proc、/sys 或 /dev 下，拒绝写入：${dir}`)
  }
  if (!await safeStorageDir(dir, { create: true })) throw new Error('配置目录包含越界软链或不可用路径')
  try {
    const existing = await io.lstat(file)
    if (!existing.isFile()) throw new Error('配置目标是软链或非常规文件，拒绝覆盖')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  try {
    await io.chmod(dir, 0o700)
  } catch {
    // 目录权限收紧失败不影响写入
  }
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`,
  )
  let tempId
  async function ownsTemp () {
    if (!tempId) return false
    const st = await io.lstat(tmp, { bigint: true })
    return st.isFile() && lockIdOf(st) === tempId
  }
  try {
    // 独占创建临时文件 + fsync，再 rename；掉电后尽量不丢最后一次保存。
    const handle = await io.open(tmp, 'wx', 0o600)
    try {
      tempId = lockIdOf(await handle.stat({ bigint: true }))
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (!await safeStorageDir(dir)) throw new Error('配置目录在写入期间被替换')
    try {
      const existing = await io.lstat(file)
      if (!existing.isFile()) throw new Error('配置目标在写入期间被替换为非常规文件')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (!await ownsTemp()) throw new Error('临时文件在写入期间被替换')
    await io.rename(tmp, file)
    try {
      const dirHandle = await io.open(dir, 'r')
      try {
        await dirHandle.sync()
      } finally {
        await dirHandle.close()
      }
    } catch {
      // 有的文件系统不支持目录 fsync，忽略
    }
  } catch (error) {
    try {
      // 独占创建失败或同名文件已被调换时，不能清理别人的文件。
      if (await ownsTemp()) await io.rm(tmp, { force: true })
    } catch {
      // 清理失败不影响主错误
    }
    throw error
  }
}

// ---------- 跨实例读改写锁 ----------
// 单进程内的 saveQueue 挡不住「两个插件实例 / 两个进程用同一个 DSH_HOME」：
// 各自读旧配置、各自拼 providers、后写者覆盖先写者（审查 P1-3：新增/编辑/删除都丢）。
// rename 只保证单文件不被撕裂，不保证读改写的原子性，所以这里用文件锁把
// 「重新读盘 → 校验版本 → 合并 → 原子替换」包成一个事务。
//
// 2026-11-28 第二轮复审后重写（N2/N3/N4/N6、ab-test P1-1）：
// - 锁文件带 pid，接管前用 kill(pid,0) 判活：持有者还活着就绝不接管（宁可等待超时报错）；
// - 持锁期间每 STALE/3 刷新一次 mtime 做心跳，卡住的事务不会被当成陈旧锁；
// - 陈旧锁接管要先拿一把 O_EXCL 的 `.takeover` 令牌，并复核 inode/dev，避免两个等待者
//   同时「删锁→建锁」各拿一把；
// - 写盘前用 verifyOwner() 复核锁还是自己那把（fencing），被接管就放弃本次写入；
// - 锁路径不是普通文件（例如被建成目录）直接报错，不再删除重试自旋。
const LOCK_STALE_MS = 15000
const LOCK_WAIT_MS = 8000
const LOCK_RETRY_MS = 20

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function lockPathOf (file) {
  return path.join(path.dirname(file), `.${path.basename(file)}.lock`)
}

/** 读锁文件里的 pid；内容坏了返回 null（交给 mtime 判断）。 */
async function readLockPid (lockFile) {
  try {
    const text = await fs.readFile(lockFile, 'utf8')
    const pid = Number(String(text).trim().split(/\s+/)[0])
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/** true=活着，false=已退出，null=没法判断（pid 非法/系统不支持）。 */
function pidAlive (pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM = 进程还在，只是没权限；其它（ESRCH 等）当作已退出。
    return error && error.code === 'EPERM' ? true : false
  }
}

/**
 * 原子地创建锁：先把 pid 写进临时文件，再 link 到锁路径。
 * link 在目标已存在时失败，等于「带内容的 O_EXCL 创建」——不会出现「文件建好了但内容还没写」的
 * 空锁窗口（那种锁只能靠 mtime 等 15s，用户会白等）。文件系统不支持硬链接时退回 open('wx')。
 */
async function tryCreateLock (lockFile, staleMs) {
  const tmp = `${lockFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  let handle = null
  try {
    handle = await fs.open(tmp, 'wx', 0o600)
    await handle.writeFile(`${process.pid} ${Date.now()}\n`)
    try { await handle.sync() } catch { /* 不可 fsync 的文件系统 */ }
    await handle.close()
    handle = null
    try {
      await fs.link(tmp, lockFile)
      return true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      return false
    }
  } catch (error) {
    if (!['EPERM', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EACCES'].includes(error?.code)) throw error
    // 不支持硬链接：退回独占创建（极小概率留下空锁，交给 mtime + staleMs）。
    let fallback = null
    try {
      fallback = await fs.open(lockFile, 'wx', 0o600)
      await fallback.writeFile(`${process.pid} ${Date.now()}\n`)
      try { await fallback.sync() } catch { /* 同上 */ }
      return true
    } catch (inner) {
      if (inner?.code === 'EEXIST') return false
      throw inner
    } finally {
      if (fallback) await fallback.close().catch(() => {})
    }
  } finally {
    if (handle) await handle.close().catch(() => {})
    await fs.rm(tmp, { force: true }).catch(() => {})
  }
}

/**
 * 接管一把确认已死的锁：先用 `.takeover` 令牌把「接管」这件事串行化，
 * 再复核 inode/dev 仍是刚才看到的那把才删（复审 ab-test P1-1：两个等待者同时
 * 「lstat 判陈旧 → rm → open」会各自建锁，双双进入临界区）。
 */
async function takeoverLock (lockFile, staleMs, expectedId) {
  const guardPath = `${lockFile}.takeover`
  let guard = null
  try {
    guard = await fs.open(guardPath, 'wx', 0o600)
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    // 2026-11-28 第三轮复审 R3-1：令牌的失败分支以前直接 return false 却不 sleep、
    // 也不看截止时间——调用方 continue 就变成忙等自旋（令牌是目录时永久自旋）。
    // 这里跟锁路径同一套：非普通文件直接抛错，其余交给调用方统一退避。
    let st = null
    try {
      st = await fs.lstat(guardPath)
    } catch {
      return false // 令牌刚好消失，下一轮重试
    }
    if (!st.isFile()) throw new Error('配置锁接管令牌不是普通文件，拒绝继续（请检查配置目录）')
    // 接管令牌自己也可能来自崩溃的接管者：过期就清掉重来。
    if (Date.now() - st.mtimeMs > staleMs) {
      try { await fs.rm(guardPath, { force: true }) } catch { /* 别人先删了 */ }
    }
    return false
  }
  try {
    const before = await fs.lstat(lockFile, { bigint: true }).catch(() => null)
    if (before === null) return true
    // 2026-12-15：陈旧判断是在 guard 外做的，等 guard 的这段时间里别的接管者
    // 可能已经删掉旧锁并建了自己的新锁。只比本次进入 guard 后的两次 lstat 会
    // 把新锁当成旧锁删掉，所以必须对回调用方最初观察到的那一把锁的身份。
    if (!before.isFile() || lockIdOf(before) !== expectedId) return false
    const pid = await readLockPid(lockFile)
    const alive = pidAlive(pid)
    const aged = Date.now() - Number(before.mtimeMs) > staleMs
    if (alive === true || (alive === null && !aged)) return false
    const again = await fs.lstat(lockFile, { bigint: true }).catch(() => null)
    if (again === null) return true
    if (!again.isFile() || lockIdOf(again) !== expectedId) return false
    await fs.rm(lockFile, { force: true })
    return true
  } finally {
    await guard.close().catch(() => {})
    await fs.rm(guardPath, { force: true }).catch(() => {})
  }
}

/**
 * 拿配置文件旁的锁。options.waitMs / options.staleMs 只给测试调短用，
 * 生产走默认值（等待 8s、陈旧 15s、心跳 5s）。
 */
/** @param {{ waitMs?: number, staleMs?: number }} [options] */
async function acquireFileLock (file, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const waitMs = Number.isFinite(opts.waitMs) && opts.waitMs > 0 ? opts.waitMs : LOCK_WAIT_MS
  const staleMs = Number.isFinite(opts.staleMs) && opts.staleMs > 0 ? opts.staleMs : LOCK_STALE_MS
  const dir = path.dirname(file)
  if (!await safeStorageDir(dir, { create: true })) throw new Error('配置目录不可用，无法加锁')
  const lockFile = lockPathOf(file)
  const started = Date.now()
  // 统一退避 + 截止时间：任何「这轮没拿到」的分支都必须走这里，不能 continue 空转
  // （R3-1 的教训：接管令牌分支绕过 sleep 和 waitMs，把一次保存变成忙等）。
  const backoff = async (deadline) => {
    if (Date.now() - started > deadline) throw new Error('配置文件正被另一个实例写入，稍后再试')
    await sleep(LOCK_RETRY_MS + Math.floor(Math.random() * LOCK_RETRY_MS))
  }
  for (;;) {
    if (await tryCreateLock(lockFile, staleMs)) break
    let st = null
    try {
      st = await fs.lstat(lockFile, { bigint: true })
    } catch {
      await backoff(waitMs) // 刚被释放：退避一下再重试，别空转
      continue
    }
    // 锁路径被占成了目录/软链之类：删不掉也不该猜，直接报错（复审 N3：原来会忙等自旋）。
    if (!st.isFile()) throw new Error('配置锁路径不是普通文件，拒绝继续（请检查配置目录）')
    const pid = await readLockPid(lockFile)
    const alive = pidAlive(pid)
    const aged = Date.now() - Number(st.mtimeMs) > staleMs
    // 持有者还活着就不接管，哪怕 mtime 很旧（可能被 SIGSTOP/机器睡眠挂住了）——
    // 宁可这次保存超时报错，也不能两个持有者同时写（复审 N2）。
    // R3-6：锁里没有 pid 时只能靠 mtime 判陈旧，截止时间要放宽到「过期之后」，
    // 否则 waitMs < staleMs 时永远等不到接管，只能白等一次再失败。
    const deadline = alive === null ? Math.max(waitMs, staleMs + 1500) : waitMs
    if (alive !== true && (alive === false || aged)) {
      await takeoverLock(lockFile, staleMs, lockIdOf(st))
      await backoff(deadline)
      continue
    }
    await backoff(deadline)
  }
  const ownerId = lockIdOf(await fs.lstat(lockFile, { bigint: true }))
  // 心跳：事务还没结束就把 mtime 刷新，别让等待者误判成陈旧锁。
  const heartbeat = setInterval(() => {
    fs.lstat(lockFile, { bigint: true })
      .then((now) => {
        if (lockIdOf(now) === ownerId) return fs.utimes(lockFile, new Date(), new Date())
      })
      .catch(() => {})
  }, Math.max(200, Math.floor(staleMs / 3)))
  if (typeof heartbeat.unref === 'function') heartbeat.unref()
  return {
    /** 写盘前复核锁仍属于自己（被接管就放弃，避免旧快照覆盖新数据）。 */
    async verifyOwner () {
      const now = await fs.lstat(lockFile, { bigint: true }).catch(() => null)
      if (!now || lockIdOf(now) !== ownerId) {
        throw new Error('配置锁已被其它实例接管，本次不写入')
      }
    },
    async release () {
      clearInterval(heartbeat)
      try {
        const now = await fs.lstat(lockFile, { bigint: true })
        if (lockIdOf(now) === ownerId) await fs.rm(lockFile, { force: true })
      } catch {
        // 已经不在了
      }
    },
  }
}

/**
 * 在跨实例锁内做一次配置事务：lock → 严格读 → mutate → 原子写。
 * mutate(current) 返回 { write: false } 表示不改盘（例如目标已被别的实例删掉），
 * 返回 { write: true, config, result } 才写。正常写盘走 writeFileAtomic（rename 替换）。
 *
 * 2026-11-28（复审 N1）：这里**必须用严格读**。容错读取把「文件读不到 / JSON 坏 /
 * 版本不符」都当成空配置，落到写路径就是「拿空配置覆盖磁盘」——保存一家新服务会把
 * 其余服务整份冲掉（实测 3 家 → 1 家）。读失败就抛错，让本次保存失败（fail closed）。
 */
/**
 * @param {(current: any) => { write?: boolean, config?: any, result?: any }
 *   | Promise<{ write?: boolean, config?: any, result?: any }>} mutate
 * @param {{ waitMs?: number, staleMs?: number, allowCreate?: boolean }} [options]
 */
export async function updateConfig (mutate, file = configPath(), options = {}) {
  const lock = await acquireFileLock(file, options)
  try {
    const current = await loadConfigStrict(file, { allowCreate: options.allowCreate !== false })
    const outcome = await mutate(current)
    if (!outcome || outcome.write !== true) {
      return { config: current, changed: false, result: outcome ? outcome.result : undefined }
    }
    const written = normalizeConfig(outcome.config)
    await lock.verifyOwner()
    await saveConfig(written, file)
    return { config: written, changed: true, result: outcome.result }
  } finally {
    await lock.release()
  }
}

// ---------- 正规化（保存/读取时兜底） ----------

function normalizeKind (raw) {
  return FIELD_KINDS.includes(raw) ? raw : 'money'
}

function withKind (row) {
  return row.kind === 'money' ? { label: row.label, path: row.path } : row
}

// 落盘配置的容错收口：坏行直接丢弃（不报错），标签按 20 字截断。
// 三张表差别只在行对象怎么造，所以共用同一个收集器。
function normalizeRows (raw, max, buildRow) {
  if (!Array.isArray(raw)) return []
  const rows = []
  for (const item of raw) {
    if (rows.length >= max) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const label = trimmed(item.label)
    const fieldPath = trimmed(item.path)
    if (!label || !validateExpression(fieldPath)) continue
    rows.push(buildRow(item, [...label].slice(0, 20).join(''), fieldPath))
  }
  return rows
}

function normalizeDetailPaths (raw) {
  return normalizeRows(raw, 6, (item, label, detailPath) =>
    withKind({ label, path: detailPath, kind: normalizeKind(item.kind) }))
}

function normalizeExtraFields (raw) {
  return normalizeRows(raw, MAX_EXTRA_FIELDS, (item, label, fieldPath) => {
    const row = withKind({ label, path: fieldPath, kind: normalizeKind(item.kind) })
    // new-api 订阅用 amount_total=0 表示「无限制」：标记下来，别用减法算出负数。
    if (item.zeroIsUnlimited === true) row.zeroIsUnlimited = true
    return row
  })
}

function normalizeUsageFields (raw) {
  // kind/decimals 决定展示精度：count 是整数计数，amount 见小数，percent 带一位小数。
  // 之前这里把 kind 丢掉，导致 6.74 积分显示成 7、99.6% 显示成 100%。
  return normalizeRows(raw, MAX_USAGE_FIELDS, (item, label, fieldPath) => {
    const row = { label, path: fieldPath }
    if (item.kind === 'count' || item.kind === 'amount' || item.kind === 'percent') row.kind = item.kind
    const decimals = Math.trunc(toNumber(item.decimals))
    if (Number.isFinite(decimals) && decimals >= 0 && decimals <= 4) row.decimals = decimals
    return row
  })
}

function normalizeFactor (raw) {
  const number = toNumber(raw)
  if (!Number.isFinite(number) || number <= 0) return 1
  if (number < MIN_FACTOR || number > MAX_FACTOR) return 1
  return number
}

// 与 format.js 的 normalizeDecimals **同名不同义，故意不合并**：这一份是保存路径的
// 输入收口——数字字符串当数字、`3.7` 取整成 4、越界回落、非数字回落；而 format.js 那份
// 只收 0–4 的整数（小数位不接受小数）。合并会改保存行为（`4.9` 从报错变成静默存 2、
// `0.4` 从 0 变 2、`true` 从报错变 1），所以保留两份并各自钉测试。
function normalizeDecimals (raw, fallback = 2) {
  const number = toNumber(raw)
  if (!Number.isFinite(number)) return fallback
  const rounded = Math.round(number)
  if (rounded < 0 || rounded > 4) return fallback
  return rounded
}

function normalizeProvider (raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : newProviderId()
  const authType = AUTH_TYPES.includes(raw.authType) ? raw.authType : 'bearer'
  const method = raw.method === 'POST' ? 'POST' : 'GET'
  const preset = PRESET_IDS.includes(raw.preset) ? raw.preset : 'custom'
  const name = [...trimmed(raw.name)].slice(0, MAX_NAME).join('')
  const url = trimmed(raw.url).slice(0, MAX_URL)
  const loginUrl = trimmed(raw.loginUrl).slice(0, MAX_URL)
  return {
    id,
    name,
    preset,
    url,
    method,
    authType,
    secret: str(raw.secret),
    secretHeader: trimmed(raw.secretHeader) || 'X-API-Key',
    secretParam: trimmed(raw.secretParam) || 'key',
    username: trimmed(raw.username).slice(0, 128),
    loginUserField: raw.loginUserField === 'email' ? 'email' : 'username',
    loginUrl,
    tokenPath: trimmed(raw.tokenPath) || 'data.token',
    tokenHeader: trimmed(raw.tokenHeader) || 'Authorization',
    tokenPrefix: typeof raw.tokenPrefix === 'string' ? raw.tokenPrefix : 'Bearer ',
    headersText: str(raw.headersText),
    bodyText: str(raw.bodyText),
    balancePath: trimmed(raw.balancePath),
    currencyPath: trimmed(raw.currencyPath),
    detailPaths: normalizeDetailPaths(raw.detailPaths),
    usageUrl: trimmed(raw.usageUrl).slice(0, MAX_USAGE_URL),
    usageMethod: raw.usageMethod === 'POST' ? 'POST' : 'GET',
    usageArrayPath: trimmed(raw.usageArrayPath).slice(0, MAX_USAGE_ARRAY_PATH),
    usageFields: normalizeUsageFields(raw.usageFields),
    usageScale: toBool(raw.usageScale, false),
    extraUrl: trimmed(raw.extraUrl).slice(0, MAX_URL),
    extraFields: normalizeExtraFields(raw.extraFields),
    divisor: normalizeFactor(raw.divisor),
    multiplier: normalizeFactor(raw.multiplier),
    symbol: typeof raw.symbol === 'string' ? [...raw.symbol.trim()].slice(0, MAX_SYMBOL).join('') : preset === 'auto' ? '' : '¥',
    decimals: normalizeDecimals(raw.decimals),
    enabled: toBool(raw.enabled, true),
    autoUnit: toBool(raw.autoUnit, false),
    balanceOptional: toBool(raw.balanceOptional, false),
    // 已跑过一次性迁移（补明细/订阅字段等），避免每次加载把用户删掉的默认项复活。
    enriched: raw.enriched === true,
    // 每次保存都会换一个新的 generation：结果缓存带着它，加载时不匹配就丢弃。
    // 没有它，配置写成功、结果清理失败（或中途崩溃）时重启会把旧站余额挂在服务上。
    generation: typeof raw.generation === 'string' ? raw.generation.slice(0, 64) : '',
  }
}

function normalizeSettings (raw) {
  const settings = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const timeout = toNumber(settings.timeoutMs)
  const timeoutMs = Number.isFinite(timeout)
    ? Math.min(TIMEOUT_MAX, Math.max(TIMEOUT_MIN, Math.round(timeout)))
    : 12000
  return {
    refreshOnOpen: toBool(settings.refreshOnOpen, true),
    timeoutMs,
  }
}

function normalizeConfig (raw) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const providers = Array.isArray(config.providers)
    ? config.providers.map(normalizeProvider).filter(Boolean).slice(0, MAX_PROVIDERS)
    : []
  return { v: CONFIG_VERSION, providers, settings: normalizeSettings(config.settings) }
}

function emptyResults () {
  return { v: RESULTS_VERSION, results: {} }
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function normalizeResults (raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const results = {}
  const table = source.results && typeof source.results === 'object' && !Array.isArray(source.results)
    ? source.results
    : {}
  for (const [id, result] of Object.entries(table)) {
    if (UNSAFE_KEYS.has(id)) continue
    if (!result || typeof result !== 'object' || Array.isArray(result)) continue
    results[id] = result
  }
  return { v: RESULTS_VERSION, results }
}

// ---------- 读写 ----------

async function backupBadFile (file) {
  try {
    if (!await safeStorageDir(path.dirname(file))) return
    const st = await fs.lstat(file)
    if (!st.isFile()) return
    const backup = `${file}.bad-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    await fs.rename(file, backup)
    // 备份可能保留旧文件的宽权限（同步/旧版本留下的 0644），立刻收紧。
    try {
      await fs.chmod(backup, 0o600)
    } catch {
      // 只读文件系统等场景忽略
    }
    try {
      await fs.chmod(path.dirname(file), 0o700)
    } catch {
      // 同上
    }
  } catch {
    // 备份失败（例如跨设备 rename 不允许）也至少把原文件和目录收紧，不打断 UI。
    await hardenPermissions(file)
  }
}

export async function loadConfig (file = configPath()) {
  return (await loadConfigReport(file)).config
}

/**
 * 容错读 + 降级标记（启动加载用）。
 *
 * `damaged: true` 表示「磁盘上本该有一份配置，这次却读不出来或版本不认识」：
 * JSON 坏、结构/版本不符、或者文件在但读不到（软链/超大/越界目录/权限）。
 * 这时候内存里拿到的是空配置，**绝不能**把它当成「首次安装」写回磁盘——
 * 2026-12-12 审计 P1-3：以前 allowCreateConfig() 只看内存里服务数为 0，
 * 坏配置被备份成 .bad-* 之后立刻用空配置补位，界面就成了「一家服务都没了」。
 */
export async function loadConfigReport (file = configPath()) {
  const text = await readStorageText(file)
  if (text === undefined) {
    // 读不出来：文件不存在 = 首次安装（没坏）；文件还在但读不出 = 坏
    let exists = false
    try {
      await fs.lstat(file)
      exists = true
    } catch {
      exists = false
    }
    return { config: defaultConfig(), damaged: exists }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    await backupBadFile(file)
    return { config: defaultConfig(), damaged: true }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== CONFIG_VERSION) {
    await backupBadFile(file)
    return { config: defaultConfig(), damaged: true }
  }
  await hardenPermissions(file)
  return { config: normalizeConfig(parsed), damaged: false }
}

/**
 * 写路径专用的严格读：文件**不存在**才算首次创建（返回空配置）；
 * 文件存在但读不到 / 不是普通文件 / JSON 坏 / 版本不符 → 抛错。
 * 2026-11-28（复审 N1）：容错读取的「读失败=空配置」用在只读展示上没问题，
 * 落到读改写事务里就是拿空配置覆盖磁盘——必须 fail closed，拒绝写入。
 */
export async function loadConfigStrict (file = configPath(), options = {}) {
  const text = await readStorageText(file)
  if (text !== undefined) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('配置文件不是合法 JSON，本次不写入（避免覆盖）')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== CONFIG_VERSION) {
      throw new Error('配置文件版本不符或结构异常，本次不写入（避免覆盖）')
    }
    await hardenPermissions(file)
    return normalizeConfig(parsed)
  }
  let exists = false
  try {
    const st = await fs.lstat(file)
    exists = true
    if (!st.isFile()) throw new Error('配置文件不是普通文件，本次不写入')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (exists) throw new Error('配置文件读不到，本次不写入（避免覆盖）')
  // 2026-11-28 第三轮复审 R3-3：ENOENT 不等于「首次安装」——配置可能是在运行期被
  // 同步工具/清理脚本删掉的。调用方明确允许重建（内存里没有任何服务）才算首次创建。
  const allowCreate = options && options.allowCreate !== false
  if (!allowCreate) throw new Error('配置文件在运行期消失了，本次不写入（重启后可重新创建）')
  return defaultConfig()
}

export async function saveConfig (config, file = configPath()) {
  const data = normalizeConfig(config)
  await writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`)
}

export async function loadResults (file = resultsPath()) {
  const text = await readStorageText(file)
  if (text === undefined) return emptyResults()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    await hardenPermissions(file)
    return emptyResults()
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== RESULTS_VERSION) {
    await hardenPermissions(file)
    return emptyResults()
  }
  await hardenPermissions(file)
  const results = {}
  const table = parsed.results && typeof parsed.results === 'object' && !Array.isArray(parsed.results)
    ? parsed.results
    : {}
  for (const [id, result] of Object.entries(table)) {
    if (UNSAFE_KEYS.has(id)) continue
    if (!result || typeof result !== 'object' || Array.isArray(result)) continue
    if (typeof result.ok !== 'boolean') continue
    results[id] = result
  }
  return { v: RESULTS_VERSION, results }
}

export async function saveResults (results, file = resultsPath()) {
  const data = normalizeResults(results)
  try {
    await writeFileAtomic(file, JSON.stringify(data))
  } catch {
    // 缓存只是加速，写失败不打扰 UI
  }
}

// ---------- 校验 ----------

// 明细 / 用量 / 附加信息三张表同口径：标签非空、≤20 字、不含 `=` 与换行，路径是合法表达式。
// 只有错误文案前缀和行对象构造不同，所以用同一个收集器，错误只报第一处
// （与原来 `errors.X = errors.X || …` 一致）。
function collectRows (raw, max, prefix, buildRow) {
  const list = Array.isArray(raw) ? raw : []
  const rows = []
  let error = ''
  for (let index = 0; index < Math.min(list.length, max); index++) {
    const row = list[index] && typeof list[index] === 'object' ? list[index] : {}
    const label = trimmed(row.label)
    const fieldPath = trimmed(row.path)
    if (label === '' && fieldPath === '') continue
    const problem = label === ''
      ? `${prefix}第 ${index + 1} 行请填标签`
      : charLength(label) > 20
        ? `${prefix}第 ${index + 1} 行标签最多 20 个字`
        : /[=\r\n]/.test(label)
          ? `${prefix}第 ${index + 1} 行标签不能含 = 或换行`
          : !validateExpression(fieldPath)
            ? `${prefix}第 ${index + 1} 行路径不合法`
            : ''
    if (problem !== '') {
      if (error === '') error = problem
      continue
    }
    rows.push(buildRow(row, label, fieldPath))
  }
  return { rows, error }
}

function validateFactor (form, key, label) {
  const raw = form[key]
  if (raw === undefined || raw === null || raw === '') return { value: 1 }
  const number = toNumber(raw)
  if (!Number.isFinite(number)) return { error: `${label}要是数字` }
  if (number <= 0) return { error: `${label}要大于 0` }
  if (number < MIN_FACTOR || number > MAX_FACTOR) return { error: `${label}要在 0.000001–1e12 之间` }
  return { value: number }
}

export function validateProvider (draft, { existing = null, allowSecretReuse = false } = {}) {
  const form = draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : {}
  const errors = {}
  const provider = {}

  const rawId = typeof form.id === 'string' ? form.id.trim() : ''
  if (ID_RE.test(rawId)) provider.id = rawId
  else if (existing && typeof existing.id === 'string' && ID_RE.test(existing.id)) provider.id = existing.id
  else provider.id = newProviderId()

  const name = trimmed(form.name)
  provider.name = name
  if (name === '') errors.name = '请填名称'
  else if (CONTROL_CHARS.test(str(form.name))) errors.name = '名称不能包含控制字符'
  else if (charLength(name) > MAX_NAME) errors.name = `名称最多 ${MAX_NAME} 个字`

  provider.preset = PRESET_IDS.includes(form.preset) ? form.preset : 'custom'

  const codexPreset = provider.preset === 'openai-codex'
  const url = codexPreset
    ? 'https://chatgpt.com/backend-api/wham/usage'
    : trimmed(form.url)
  provider.url = url
  // Codex 的地址是写死的常量，不需要校验用户输入。
  if (!codexPreset) {
    const rawProblem = rawUrlProblem(form.url)
    if (url === '') errors.url = '请填地址'
    else if (rawProblem !== '') errors.url = rawProblem
    else {
      const urlProblem = httpUrlProblem(url, { prefix: '地址', max: MAX_URL, schemeFirst: true })
      if (urlProblem !== '') errors.url = urlProblem
      else if (provider.preset === 'auto' && !/^https:\/\//i.test(url)) errors.url = '自动识别请填 HTTPS 查询地址'
    }
  }

  const method = typeof form.method === 'string' ? form.method.trim().toUpperCase() : ''
  provider.method = 'GET'
  if (method === 'GET' || method === 'POST') provider.method = method
  else if (method !== '') errors.method = '请求方法只能是 GET 或 POST'

  let authType = 'bearer'
  const rawAuth = trimmed(form.authType).toLowerCase()
  if (rawAuth === '') authType = 'bearer'
  else if (AUTH_TYPES.includes(rawAuth)) authType = rawAuth
  else errors.authType = '鉴权方式不认识'
  provider.authType = authType

  let secret = codexPreset ? '' : str(form.secret).trim()
  const existingSecret = str(existing && existing.secret)
  // 只有目标接口没换（allowSecretReuse）时才沿用旧密钥，避免把 A 家的 key 发到 B 家。
  if (!codexPreset && secret === '' && allowSecretReuse && existingSecret !== '') secret = existingSecret
  provider.secret = secret
  if (secret === '' && !codexPreset) {
    const hadSecret = existingSecret !== ''
    errors.secret = !allowSecretReuse && hadSecret ? '换了站点或平台，请重新填密钥' : '请填密钥/令牌'
  }
  else if (secret.length > MAX_SECRET) errors.secret = `密钥/令牌最多 ${MAX_SECRET} 个字符`
  else if (HEADER_VALUE_BAD_RE.test(secret)) errors.secret = '密钥/令牌不能含换行或空字符'
  else if ((authType === 'bearer' || authType === 'header' || authType === 'cookie') &&
    HEADER_VALUE_ASCII_RE.test(secret)) {
    errors.secret = '密钥/令牌作为请求头只能包含可打印 ASCII 字符'
  }

  const secretHeader = trimmed(form.secretHeader) || 'X-API-Key'
  provider.secretHeader = secretHeader
  const secretHeaderNameError = headerNameError(secretHeader, '请求头名称')
  if (charLength(secretHeader) > 64) errors.secretHeader = '请求头名称最多 64 个字符'
  else if (secretHeaderNameError !== '') errors.secretHeader = secretHeaderNameError

  const secretParam = trimmed(form.secretParam) || 'key'
  provider.secretParam = secretParam
  if (charLength(secretParam) > 64) errors.secretParam = '查询参数名最多 64 个字符'

  const username = trimmed(form.username)
  provider.username = username
  provider.loginUserField = form.loginUserField === 'email' ? 'email' : 'username'
  if (charLength(username) > 128) errors.username = '用户名最多 128 个字符'
  else if ((authType === 'basic' || authType === 'login') && username === '') errors.username = '请填用户名'

  const loginUrl = trimmed(form.loginUrl)
  provider.loginUrl = loginUrl
  if (loginUrl !== '') {
    const rawProblem = rawUrlProblem(form.loginUrl)
    if (rawProblem !== '') {
      errors.loginUrl = rawProblem
    } else {
      const loginProblem = httpUrlProblem(loginUrl, { prefix: '登录地址', max: MAX_URL })
      if (loginProblem !== '') errors.loginUrl = loginProblem
    }
  } else if (authType === 'login') {
    errors.loginUrl = '请填登录地址'
  }

  const tokenPath = trimmed(form.tokenPath) || 'data.token'
  provider.tokenPath = tokenPath
  if (!validatePath(tokenPath)) errors.tokenPath = '令牌字段路径不合法'

  const tokenHeader = trimmed(form.tokenHeader) || 'Authorization'
  provider.tokenHeader = tokenHeader
  const tokenHeaderNameError = headerNameError(tokenHeader, '令牌请求头名称')
  if (charLength(tokenHeader) > 128) errors.tokenHeader = '令牌请求头名称最多 128 个字符'
  else if (tokenHeaderNameError !== '') errors.tokenHeader = tokenHeaderNameError

  // 2026-12-01 复审 P3：以前「提交空串」被当成「没填」，一律改回 `Bearer `。
  // 自建站要求裸 `Authorization: <token>` 时用户清空前缀也保存不了，而且界面看不出来。
  // 现在只有「字段根本没提交」（undefined）才用默认值。
  const tokenPrefix = typeof form.tokenPrefix === 'string' ? form.tokenPrefix : 'Bearer '
  provider.tokenPrefix = tokenPrefix
  const tokenPrefixError = headerValueError(provider.tokenPrefix, '令牌前缀')
  if (charLength(provider.tokenPrefix) > 32) errors.tokenPrefix = '令牌前缀最多 32 个字符'
  else if (tokenPrefixError !== '') errors.tokenPrefix = tokenPrefixError

  let headersText = ''
  if (typeof form.headersText === 'string') headersText = form.headersText.trim()
  else if (form.headersText && typeof form.headersText === 'object') headersText = JSON.stringify(form.headersText)
  provider.headersText = headersText
  if (headersText.length > MAX_TEXT) {
    errors.headersText = `额外请求头最多 ${MAX_TEXT} 个字符`
  } else if (headersText !== '') {
    let parsed
    let ok = false
    try {
      parsed = JSON.parse(headersText)
      ok = Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed)
    } catch {
      ok = false
    }
    if (!ok) errors.headersText = '额外请求头要是 JSON 对象'
    if (ok) {
      for (const [name, value] of Object.entries(parsed)) {
        const nameError = headerNameError(name, `额外请求头「${name}」的名称`)
        if (nameError !== '') {
          errors.headersText = nameError
          break
        }
        const valueError = headerValueError(value, `额外请求头「${name}」的值`)
        if (valueError !== '') {
          errors.headersText = valueError
          break
        }
      }
    }
  }

  let bodyText = ''
  if (typeof form.bodyText === 'string') bodyText = form.bodyText.trim()
  else if (form.bodyText && typeof form.bodyText === 'object') bodyText = JSON.stringify(form.bodyText)
  provider.bodyText = bodyText
  if (bodyText.length > MAX_TEXT) {
    errors.bodyText = `请求体最多 ${MAX_TEXT} 个字符`
  } else if (bodyText !== '') {
    let parsed
    let ok = false
    try {
      parsed = JSON.parse(bodyText)
      ok = Boolean(parsed) && typeof parsed === 'object'
    } catch {
      ok = false
    }
    if (!ok) errors.bodyText = '请求体要是 JSON 对象或数组'
  }

  const balancePath = trimmed(form.balancePath)
  provider.balancePath = balancePath
  // 2026-12-06：余额可以从响应头取（`@header:x-xxx`），只放行 balancePath 这一处——
  // 明细和用量仍是 JSON 路径，免得校验通过却在运行时静默取空。
  if (balancePath !== '' && !validateExpression(balancePath) && headerNameOf(balancePath) === null) errors.balancePath = '余额字段路径不合法'

  const currencyPath = trimmed(form.currencyPath)
  provider.currencyPath = currencyPath
  if (currencyPath !== '' && !validatePath(currencyPath)) errors.currencyPath = '币种字段路径不合法'

  const rawDetails = Array.isArray(form.detailPaths) ? form.detailPaths : []
  if (rawDetails.length > 6) errors.detailPaths = '明细最多 6 条'
  const detailRows = collectRows(rawDetails, 6, '明细', (row, label, detailPath) =>
    withKind({ label, path: detailPath, kind: normalizeKind(row.kind) }))
  if (detailRows.error !== '' && !errors.detailPaths) errors.detailPaths = detailRows.error
  const detailPaths = detailRows.rows
  provider.detailPaths = detailPaths

  const divisor = validateFactor(form, 'divisor', '除数')
  provider.divisor = 1
  if (divisor.error) errors.divisor = divisor.error
  else provider.divisor = divisor.value

  const multiplier = validateFactor(form, 'multiplier', '乘数')
  provider.multiplier = 1
  if (multiplier.error) errors.multiplier = multiplier.error
  else provider.multiplier = multiplier.value

  const symbol = form.symbol === undefined || form.symbol === null
    ? (provider.preset === 'auto' ? '' : '¥')
    : trimmed(form.symbol)
  provider.symbol = symbol
  if (CONTROL_CHARS.test(str(form.symbol))) errors.symbol = '货币符号不能包含控制字符'
  else if (charLength(symbol) > MAX_SYMBOL) errors.symbol = `货币符号最多 ${MAX_SYMBOL} 个字符`

  let decimals = 2
  if (form.decimals !== undefined && form.decimals !== null && form.decimals !== '') {
    const number = toNumber(form.decimals)
    if (!Number.isFinite(number)) errors.decimals = '小数位要是 0–4 的整数'
    else {
      const rounded = Math.round(number)
      if (rounded < 0 || rounded > 4) errors.decimals = '小数位要在 0–4 之间'
      else decimals = rounded
    }
  }
  provider.decimals = decimals

  provider.enabled = toBool(form.enabled, true)
  provider.autoUnit = toBool(form.autoUnit, false)
  provider.balanceOptional = toBool(form.balanceOptional, false)

  // 用量（v1.1/v1.9：有 usageUrl 走独立请求；usageUrl 空但有 usageFields 走同响应用量）
  const usageUrl = trimmed(form.usageUrl)
  provider.usageUrl = usageUrl
  provider.usageMethod = 'GET'
  provider.usageArrayPath = ''
  provider.usageScale = toBool(form.usageScale, false)
  if (usageUrl !== '') {
    // 原始输入先校验：控制字符（含首尾的换行/制表符）在这里就被拦下，不会被 trim 洗白。
    const rawProblem = rawUrlProblem(form.usageUrl)
    if (rawProblem !== '') {
      errors.usageUrl = rawProblem
    } else {
      const usageProblem = httpUrlProblem(usageUrl, { prefix: '用量地址', max: MAX_USAGE_URL })
      if (usageProblem !== '') errors.usageUrl = usageProblem
      const rawUsageMethod = typeof form.usageMethod === 'string' ? form.usageMethod.trim().toUpperCase() : ''
      if (rawUsageMethod === '' || rawUsageMethod === 'GET') provider.usageMethod = 'GET'
      else if (rawUsageMethod === 'POST') provider.usageMethod = 'POST'
      else errors.usageMethod = '用量请求方法只能是 GET 或 POST'
    }
  }

  const usageArrayPath = trimmed(form.usageArrayPath)
  provider.usageArrayPath = usageArrayPath
  if (charLength(usageArrayPath) > MAX_USAGE_ARRAY_PATH) {
    errors.usageArrayPath = `用量数组路径最多 ${MAX_USAGE_ARRAY_PATH} 个字符`
  } else if (usageArrayPath !== '' && !validatePath(usageArrayPath)) {
    errors.usageArrayPath = '用量数组路径不合法'
  }

  const rawUsageFields = Array.isArray(form.usageFields) ? form.usageFields : []
  if (rawUsageFields.length > MAX_USAGE_FIELDS) errors.usageFields = `用量字段最多 ${MAX_USAGE_FIELDS} 条`
  // 2026-11-28（审查 P2-2）：精度元数据必须跟着字段走，否则保存一次就把
  // Ace Data 的「积分保留 2 位」丢掉，6.74 显示成 7。
  const usageRows = collectRows(rawUsageFields, MAX_USAGE_FIELDS, '用量', (row, label, fieldPath) => {
    const usageRow = { label, path: fieldPath }
    const kind = typeof row.kind === 'string' ? row.kind : ''
    if (kind === 'count' || kind === 'amount' || kind === 'percent') usageRow.kind = kind
    const places = Math.trunc(toNumber(row.decimals))
    if (Number.isFinite(places) && places >= 0 && places <= 4) usageRow.decimals = places
    return usageRow
  })
  if (usageRows.error !== '' && !errors.usageFields) errors.usageFields = usageRows.error
  const usageFields = usageRows.rows
  provider.usageFields = usageFields
  if (usageUrl !== '' && usageFields.length === 0) {
    errors.usageFields = errors.usageFields || '填了用量地址就要填用量字段'
  }
  // 自动识别使用响应中的账务字段。其他类型仍须指定余额或用量字段。
  if (provider.preset !== 'auto' && balancePath === '' && usageFields.length === 0) errors.balancePath = '请填余额字段路径'

  // 附加信息（v2.0）：订阅额度等独立接口，失败静默。
  const extraUrl = trimmed(form.extraUrl)
  provider.extraUrl = extraUrl
  if (extraUrl !== '') {
    const rawProblem = rawUrlProblem(form.extraUrl)
    if (rawProblem !== '') {
      errors.extraUrl = rawProblem
    } else {
      const extraProblem = httpUrlProblem(extraUrl, { prefix: '附加信息地址', max: MAX_USAGE_URL })
      if (extraProblem !== '') errors.extraUrl = extraProblem
    }
  }
  const rawExtraFields = Array.isArray(form.extraFields) ? form.extraFields : []
  if (rawExtraFields.length > MAX_EXTRA_FIELDS) errors.extraFields = `附加信息最多 ${MAX_EXTRA_FIELDS} 条`
  const extraRows = collectRows(rawExtraFields, MAX_EXTRA_FIELDS, '附加信息', (row, label, fieldPath) => {
    const extraRow = withKind({ label, path: fieldPath, kind: normalizeKind(row.kind) })
    // 2026-11-28（审查 P2-1）：new-api 用 amount_total=0 表示「无限制」，
    // 这个标记以前在校验里被丢掉，保存一次就退回减法（显示负额度）。
    if (row.zeroIsUnlimited === true) extraRow.zeroIsUnlimited = true
    return extraRow
  })
  if (extraRows.error !== '' && !errors.extraFields) errors.extraFields = extraRows.error
  const extraFields = extraRows.rows
  provider.extraFields = extraFields
  if (extraUrl !== '' && extraFields.length === 0) {
    errors.extraFields = errors.extraFields || '填了附加信息地址就要填附加信息字段'
  }

  // 2026-11-28（第三轮复审 R3-2）：面板打码用的 `***` 绝不能落到配置里。
  // 正常路径会在保存前按参数还原；这里兜底挡住「会话里没有原文 / 用户手打了 ***」。
  for (const field of ['url', 'loginUrl', 'usageUrl', 'extraUrl']) {
    if (errors[field]) continue
    const raw = typeof form[field] === 'string' ? form[field] : ''
    if (raw.includes('***')) errors[field] = '地址里还留着打码的 ***，请重新填写完整地址'
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return { ok: true, provider }
}
