// 2026-11-28：release.mjs 原来没有任何测试。这里只跑「预检失败」和 --dry-run 两条
// 不会真的提交/打 tag/推送的路径（临时仓 + 本地裸远端），并用它验证 package.json
// 采用原子替换（dry-run 不改文件；失败路径不留临时文件）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function git (cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  })
}

function hasGit () {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// 造一个能跑 release 预检的临时仓：本仓文件 + 裸远端 + main 已推送。
function makeRepo (t, { version = '1.2.2', changelogSection = '## 1.2.3\n\n- something\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-release-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'repo')
  const origin = path.join(root, 'origin.git')
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true })
  fs.copyFileSync(path.join(packageRoot, 'scripts', 'release.mjs'), path.join(repo, 'scripts', 'release.mjs'))
  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
  pkg.version = version
  fs.writeFileSync(path.join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), `# Changelog\n\n${changelogSection}`)
  fs.writeFileSync(path.join(repo, '.gitignore'), '.package.json.*.tmp\n')

  execFileSync('git', ['init', '--bare', '-b', 'main', origin], { stdio: 'ignore' })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['add', '.'])
  git(repo, ['-c', 'user.email=t@example.test', '-c', 'user.name=t', 'commit', '-m', 'init'])
  git(repo, ['remote', 'add', 'origin', origin])
  git(repo, ['push', 'origin', 'main'])
  return { root, repo, origin }
}

function runRelease (repo, args) {
  return spawnSync(process.execPath, [path.join(repo, 'scripts', 'release.mjs'), ...args], {
    cwd: repo,
    encoding: 'utf8',
  })
}

test('release 预检：工作区不干净时拒绝，且不改 package.json', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  const { repo } = makeRepo(t)
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x')
  const before = fs.readFileSync(path.join(repo, 'package.json'), 'utf8')
  const out = runRelease(repo, ['1.2.3'])
  assert.equal(out.status, 1)
  assert.match(out.stderr, /working tree is not clean/)
  assert.equal(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'), before)
})

test('release 预检：CHANGELOG 缺版本段时拒绝', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  const { repo } = makeRepo(t, { changelogSection: '## 1.2.2\n\n- old\n' })
  const out = runRelease(repo, ['1.2.3'])
  assert.equal(out.status, 1)
  assert.match(out.stderr, /no "## 1\.2\.3" section/)
})

test('release --dry-run：只打印计划，不改文件、不打 tag', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  const { repo } = makeRepo(t)
  const before = fs.readFileSync(path.join(repo, 'package.json'), 'utf8')
  const out = runRelease(repo, ['1.2.3', '--dry-run'])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /\[dry-run\]/)
  assert.match(out.stdout, /no files or git refs were changed/)
  assert.equal(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'), before)
  assert.equal(git(repo, ['tag', '--list']).trim(), '')
  // 不留临时文件（原子写只在真实运行时用，这里顺带守住 dry-run 的副作用）
  assert.deepEqual(fs.readdirSync(repo).filter((name) => name.endsWith('.tmp')), [])
})

test('release --dry-run：标题带「（未发布）」后缀也认（本仓的写法）', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  for (const changelogSection of ['## 1.2.3（未发布）\n\n- 正在改\n', '## 1.2.3 (unreleased)\n\n- wip\n']) {
    const { repo } = makeRepo(t, { changelogSection })
    const out = runRelease(repo, ['1.2.3', '--dry-run'])
    assert.equal(out.status, 0, out.stderr)
    assert.match(out.stdout, /CHANGELOG "## 1\.2\.3" present/)
  }
})

test('release 预检：版本号仍要精确相等（后缀只放行括号说明）', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  // 前缀相同不算命中：1.2.30 / 1.2.3-hotfix 都不能冒充 1.2.3
  for (const changelogSection of ['## 1.2.30\n\n- x\n', '## 1.2.3 hotfix\n\n- x\n', '## 1.2.3-hotfix\n\n- x\n']) {
    const { repo } = makeRepo(t, { changelogSection })
    const out = runRelease(repo, ['1.2.3'])
    assert.equal(out.status, 1, out.stdout)
    assert.match(out.stderr, /no "## 1\.2\.3" section/)
  }
})

test('release 预检：带后缀的标题但小节是空的，仍然拒绝', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  const { repo } = makeRepo(t, { changelogSection: '## 1.2.3（未发布）\n\n' })
  const out = runRelease(repo, ['1.2.3'])
  assert.equal(out.status, 1)
  assert.match(out.stderr, /section "## 1\.2\.3" is empty/)
})

test('release --dry-run：降级版本被拒绝', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  const { repo } = makeRepo(t, { version: '2.0.0', changelogSection: '## 1.2.3\n\n- x\n' })
  const out = runRelease(repo, ['1.2.3', '--dry-run'])
  assert.equal(out.status, 1)
  assert.match(out.stderr, /refusing to downgrade/)
})

// ---------- 真实写入路径（临时仓 fixture，不发布） ----------

function release (repo, args, { env = {} } = {}) {
  return spawnSync(process.execPath, [path.join(repo, 'scripts', 'release.mjs'), ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test',
      ...env,
    },
  })
}

test('release 真实路径：原子写 package.json、提交、打 tag、推送（临时仓）', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  const { repo, origin } = makeRepo(t)
  const out = release(repo, ['1.2.3'])
  assert.equal(out.status, 0, out.stderr)
  // package.json 被原子替换成新版本，且没有临时文件残留
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
  assert.equal(pkg.version, '1.2.3')
  assert.deepEqual(fs.readdirSync(repo).filter((name) => name.endsWith('.tmp')), [])
  // 提交 + tag + 推送都到位
  assert.match(git(repo, ['log', '-1', '--format=%s']), /Release 1\.2\.3/)
  assert.equal(git(repo, ['tag', '--list', 'v1.2.3']).trim(), 'v1.2.3')
  assert.match(git(origin, ['show-ref', '--tags']), /v1\.2\.3/)
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '')
})

test('release 失败回滚提示真能把工作区和暂存区都恢复', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  const { repo } = makeRepo(t)
  // 让 commit 失败：pre-commit hook 直接退出 1
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit')
  fs.mkdirSync(path.dirname(hook), { recursive: true })
  fs.writeFileSync(hook, '#!/bin/sh\necho blocked >&2\nexit 1\n', { mode: 0o755 })
  const out = release(repo, ['1.2.3'])
  assert.equal(out.status, 1)
  assert.match(out.stderr, /git restore --staged --worktree package\.json/)
  // 版本号已写入并暂存
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version, '1.2.3')
  assert.match(git(repo, ['status', '--porcelain']), /^M  package\.json/m)
  // 按提示回滚：工作区 + 暂存区都要回到 1.2.2，且没有临时文件
  git(repo, ['restore', '--staged', '--worktree', 'package.json'])
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version, '1.2.2')
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '')
  assert.deepEqual(fs.readdirSync(repo).filter((name) => name.endsWith('.tmp')), [])
})

test('release 启动时清理上次中断留下的 .package.json.*.tmp', (t) => {
  if (!hasGit()) return t.skip('没有 git')
  const { repo } = makeRepo(t)
  const stray = path.join(repo, `.package.json.99999.abc123.tmp`)
  fs.writeFileSync(stray, '{"broken":')
  const out = release(repo, ['1.2.3', '--dry-run'])
  assert.equal(out.status, 0, out.stderr)
  assert.equal(fs.existsSync(stray), false, '残留临时文件要被清掉，否则「工作区干净」永远过不了')
})
