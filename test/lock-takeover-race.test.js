// 2026-12-15 审计 P2-1：陈旧锁判断在 guard 外完成。等 guard 期间别的实例
// 可能已经接管并建了新锁；进入 guard 后必须核对调用方最初看到的那把锁，
// 不能只比较本次进入 guard 后的两次 lstat。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { configDir, configPath, loadConfig, saveConfig, updateConfig } from '../lib/config.js'

const DEAD_PID = 2147483646
const seed = { v: 1, providers: [], settings: { refreshOnOpen: false, timeoutMs: 12000 } }

async function within (promise, ms, message) {
  let timer = null
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

test('takeover does not delete a fresh lock created while the waiter was blocked on the guard', { timeout: 15000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'balance-takeover-race-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const file = configPath(home)
  await saveConfig(seed, file)
  const lockFile = path.join(configDir(home), '.config.json.lock')
  const guardFile = `${lockFile}.takeover`
  await fs.writeFile(lockFile, `${DEAD_PID} 0\n`)
  const old = new Date(Date.now() - 60000)
  await fs.utimes(lockFile, old, old)

  const originalOpen = fs.open
  let paused = false
  let pausedResolve
  let releaseWResolve
  let releaseAResolve
  let aHeldResolve
  const pausedP = new Promise((resolve) => { pausedResolve = resolve })
  const releaseW = new Promise((resolve) => { releaseWResolve = resolve })
  const releaseA = new Promise((resolve) => { releaseAResolve = resolve })
  const aHeld = new Promise((resolve) => { aHeldResolve = resolve })

  // config.js 与测试共享同一个 fs/promises 默认导出对象：只拦 W 打开 guard
  // 的那一次，让 A 在 W 暂停期间接管旧锁并创建自己的新锁。
  fs.open = async function (target, flags, mode) {
    if (!paused && String(target) === guardFile) {
      paused = true
      pausedResolve()
      await releaseW
    }
    return originalOpen.call(fs, target, flags, mode)
  }

  let wRun
  let aRun
  try {
    wRun = updateConfig((current) => ({
      write: true,
      config: { ...current, settings: { ...current.settings, timeoutMs: 4321 } },
    }), file, { waitMs: 600, staleMs: 100 })
    await within(pausedP, 3000, 'W 没走到 guard')

    aRun = updateConfig(async (current) => {
      aHeldResolve()
      await releaseA
      return { write: true, config: { ...current, settings: { ...current.settings, timeoutMs: 6789 } } }
    }, file, { waitMs: 5000, staleMs: 100 })
    await within(aHeld, 3000, 'A 没拿到新锁')

    const held = await fs.stat(lockFile, { bigint: true })
    const heldContent = await fs.readFile(lockFile, 'utf8')
    releaseWResolve()
    // W 必须放弃本次接管（超时报错），不能删掉 A 的活锁后自己写盘。
    await assert.rejects(wRun, /正被另一个实例写入/)
    const after = await fs.stat(lockFile, { bigint: true })
    assert.equal(after.dev, held.dev, 'A 的锁文件 dev 被换了')
    assert.equal(after.ino, held.ino, 'A 的锁文件 inode 被换了')
    assert.equal(await fs.readFile(lockFile, 'utf8'), heldContent, '锁文件仍应是 A 的那把')

    releaseAResolve()
    const out = await aRun
    assert.equal(out.changed, true)
    assert.equal((await loadConfig(file)).settings.timeoutMs, 6789)
    await assert.rejects(fs.stat(lockFile), { code: 'ENOENT' })
  } finally {
    fs.open = originalOpen
    releaseWResolve?.()
    releaseAResolve?.()
    await Promise.allSettled([wRun, aRun].filter(Boolean))
  }
})
