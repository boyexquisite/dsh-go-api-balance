// 体检脚本自身的体检：refcheck / check-ino 在「没解析到诊断」「一个文件都没扫到」时
// 必须报失败，不能静默报绿。这两个脚本是 pretest 的门，门自己失灵比门后的问题更危险：
//   - tsc 换成带 ANSI 的 `file:row:col - error TSxxxx` 格式，或吐出没有位置的诊断
//     （TS18003「没找到输入文件」）时，旧的解析器一条都匹配不上，于是「没新增」→ OK；
//   - lib/ 改名、只剩 .mjs、从错的目录跑时，check-ino 一个文件都不扫也照样 OK。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const repoRoot = path.resolve(import.meta.dirname, '..')

function makeSandbox () {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'))
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  for (const name of ['refcheck.mjs', 'check-ino.mjs']) {
    fs.copyFileSync(path.join(repoRoot, 'scripts', name), path.join(root, 'scripts', name))
  }
  fs.writeFileSync(path.join(root, 'tsconfig.check.json'), '{}\n')
  fs.writeFileSync(path.join(root, '.tscheck-baseline.json'),
    `${JSON.stringify({ generated: 'test', errors: ['lib/a.js | TS2322 | 既有噪音'] }, null, 2)}\n`)
  return root
}

// 假 tsc：按 tsc-out.txt 输出、按 tsc-exit.txt 退出。参数（-p / --pretty）故意忽略——
// 这里的重点是「输出格式变了会怎样」，不是复现 tsc 本身。
function installFakeTsc (root, output, exitCode) {
  const bin = path.join(root, 'node_modules', '.bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(root, 'tsc-out.txt'), output)
  fs.writeFileSync(path.join(root, 'tsc-exit.txt'), String(exitCode))
  const stub = path.join(bin, 'tsc')
  fs.writeFileSync(stub, `#!/bin/sh\ncat ${path.join(root, 'tsc-out.txt')}\nexit $(cat ${path.join(root, 'tsc-exit.txt')})\n`)
  fs.chmodSync(stub, 0o755)
}

function runScript (root, name) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(root, 'scripts', name)], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { code: 0, out: stdout }
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout || ''}${error.stderr || ''}` }
  }
}

function withSandbox (fn) {
  const root = makeSandbox()
  try {
    fn(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('refcheck: 基线里的诊断照常绿', () => withSandbox((root) => {
  installFakeTsc(root, 'lib/a.js(1,2): error TS2322: 既有噪音\n', 1)
  const { code, out } = runScript(root, 'refcheck.mjs')
  assert.equal(code, 0, out)
  assert.match(out, /OK/)
}))

test('refcheck: 新诊断照常红（原有行为不回退）', () => withSandbox((root) => {
  installFakeTsc(root, 'lib/a.js(1,2): error TS2322: 既有噪音\nlib/b.js(3,4): error TS2551: 新问题\n', 1)
  const { code, out } = runScript(root, 'refcheck.mjs')
  assert.equal(code, 1, out)
  assert.match(out, /新问题/)
}))

test('refcheck: 没有位置的诊断（TS18003 没找到输入文件）必须红', () => withSandbox((root) => {
  installFakeTsc(root, "error TS18003: No inputs were found in config file '/x/tsconfig.check.json'.\n", 2)
  const { code, out } = runScript(root, 'refcheck.mjs')
  assert.equal(code, 1, out)
  assert.match(out, /体检失败/)
  assert.match(out, /TS18003/)
}))

test('refcheck: tsc 换了输出格式（ANSI / file:row:col）也必须红', () => withSandbox((root) => {
  installFakeTsc(root, '\u001b[91merror\u001b[0m\u001b[90m TS2322: \u001b[0mType mismatch\nlib/a.js:1:2 - error TS2322: 既有噪音\n', 1)
  const { code, out } = runScript(root, 'refcheck.mjs')
  assert.equal(code, 1, out)
  assert.match(out, /体检失败/)
}))

test('refcheck: tsc 崩了（非零退出、零诊断、无 error TS 字样）也必须红', () => withSandbox((root) => {
  installFakeTsc(root, 'Error: Cannot read properties of undefined (reading \'options\')\n', 1)
  const { code, out } = runScript(root, 'refcheck.mjs')
  assert.equal(code, 1, out)
  assert.match(out, /体检失败/)
}))

test('refcheck: 体检通过时不会把 tsc 的原始输出当成诊断', () => withSandbox((root) => {
  installFakeTsc(root, '', 0)
  const { code, out } = runScript(root, 'refcheck.mjs')
  assert.equal(code, 0, out)
  assert.match(out, /本次 0 条/)
}))

test('check-ino: lib/ 与 bin/ 都不存在时必须红（不能空扫报绿）', () => withSandbox((root) => {
  const { code, out } = runScript(root, 'check-ino.mjs')
  assert.equal(code, 1, out)
  assert.match(out, /没东西可查/)
}))

test('check-ino: 目录存在但一个 .js 都没有时必须红', () => withSandbox((root) => {
  fs.mkdirSync(path.join(root, 'lib'))
  fs.writeFileSync(path.join(root, 'lib', 'notes.md'), 'hello\n')
  const { code, out } = runScript(root, 'check-ino.mjs')
  assert.equal(code, 1, out)
  assert.match(out, /没东西可查/)
}))

test('check-ino: 裸 .ino 比对报红，写了 ino-ok 理由才放行', () => withSandbox((root) => {
  fs.mkdirSync(path.join(root, 'lib'))
  fs.writeFileSync(path.join(root, 'lib', 'bad.js'), 'const same = (a) => a.ino === 1\n')
  const bad = runScript(root, 'check-ino.mjs')
  assert.equal(bad.code, 1, bad.out)

  fs.writeFileSync(path.join(root, 'lib', 'bad.js'), '// ino-ok: 只读探测\nconst same = (a) => a.ino === 1\n')
  const good = runScript(root, 'check-ino.mjs')
  assert.equal(good.code, 0, good.out)
  assert.match(good.out, /扫了 1 个文件/)
}))
