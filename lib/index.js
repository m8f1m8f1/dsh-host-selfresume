/**
 * dsh-host-selfresume — 还魂插件（九转还魂丹三件套之三）
 *
 * 职责（分工铁律：丹只杀+拉+报，契约消费/注入归本插件）：
 *   1. 宿主启动后扫描 ~/.dsh/state/continue-contract.json（timer 通道：5s × 4 次）
 *   2. 监听 agent/created 事件（事件通道：GUI 自动恢复会话时即时命中）
 *   3. 契约校验：JSON 合法 + 字段齐全 + 未超龄（maxAgeSec）；坏契约 fail-closed → .failed
 *   4. 只消费「本次宿主启动前」写入的契约（createdAt < 宿主启动时刻）——运行时新写
 *      的契约属于下一次重启，不当场消费
 *   5. token 防重放：生死簿 selfresume-consumed-tokens.log 命中即跳过（原件不动）
 *   6. write-ahead：先记账后注入；注入成功 → 契约改名 .done；全程 journal 落盘
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-host-selfresume'
export const inject = ['agents', 'timer']

const STATE_DIR = path.join(os.homedir(), '.dsh', 'state')
const CONTRACT = path.join(STATE_DIR, 'continue-contract.json')
const LEDGER = path.join(STATE_DIR, 'selfresume-consumed-tokens.log')
const JOURNAL = path.join(STATE_DIR, 'host-relaunch-journal.log')

/** 日志消毒：去除换行并截断，防契约可控值伪造日志行。 */
function sanitizeForLog(value) {
  return String(value).replace(/[\r\n]+/g, ' ').slice(0, 64)
}

/** 错误文本统一消毒（来源为宿主/文件系统错误，仍过消毒闸保持一致性）。 */
function errText(error) {
  return sanitizeForLog(error instanceof Error ? error.message : String(error))
}

/** 轻量轮转：文件超 256KB 时只保留最近 maxLines 行，防无界增长。失败永不阻塞。 */
function rotate(file, maxLines) {
  try {
    const stat = fs.statSync(file)
    if (stat.size < 256 * 1024) return
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '')
    if (lines.length <= maxLines) return
    const tmp = file + '.rotate-tmp'
    fs.writeFileSync(tmp, lines.slice(-maxLines).join('\n') + '\n')
    fs.renameSync(tmp, file)
  } catch { /* 轮转失败永不阻塞主流程 */ }
}

function journal(line) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    rotate(JOURNAL, 500)
    fs.appendFileSync(JOURNAL, new Date().toISOString() + ' [selfresume] ' + line + '\n')
  } catch { /* journal 永不阻塞主流程 */ }
}

/** agent.followup 接受的用户消息值（与 dsh-session-bridge 同构）。 */
function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

export function apply(ctx) {
  journal('plugin applied · host boot time = ' + new Date().toISOString())
  const bootTime = Date.now()
  let scansLeft = 4
  let finished = false

  function ledgerHas(token) {
    try {
      return fs.readFileSync(LEDGER, 'utf8').split('\n').some((l) => l.trim() === token)
    } catch {
      return false
    }
  }

  function ledgerAdd(token) {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    rotate(LEDGER, 2000)
    fs.appendFileSync(LEDGER, token + '\n')
  }

  function markContract(suffix) {
    try {
      fs.renameSync(CONTRACT, CONTRACT + suffix)
      return true
    } catch (error) {
      journal('contract rename ' + suffix + ' failed: ' + errText(error))
      return false
    }
  }

  function short(value) {
    const raw = typeof value === 'string' && value.length > 16 ? value.slice(0, 12) + '…' : String(value)
    return sanitizeForLog(raw)
  }

  function tryConsume(via) {
    if (finished) return
    let raw
    try {
      raw = fs.readFileSync(CONTRACT, 'utf8')
    } catch {
      return // 无契约：无事发生
    }
    let contract
    try {
      contract = JSON.parse(raw)
    } catch {
      journal('contract invalid JSON (via ' + via + ') → .failed')
      markContract('.failed')
      finished = true
      return
    }
    const { sessionId, message, token, createdAt, maxAgeSec } = contract ?? {}
    if (
      typeof sessionId !== 'string' ||
      sessionId.trim() === '' ||
      /[\r\n]/.test(sessionId) ||
      typeof message !== 'string' ||
      message.trim() === '' ||
      typeof token !== 'string' ||
      token.trim() === '' ||
      token.trim() !== token ||
      /[\r\n]/.test(token) ||
      typeof createdAt !== 'string'
    ) {
      journal('contract missing/invalid fields → .failed')
      markContract('.failed')
      finished = true
      return
    }
    const created = Date.parse(createdAt)
    if (Number.isNaN(created)) {
      journal('contract createdAt unparseable → .failed')
      markContract('.failed')
      finished = true
      return
    }
    let maxAge = 600
    if (maxAgeSec !== undefined) {
      if (typeof maxAgeSec === 'number' && Number.isFinite(maxAgeSec) && maxAgeSec > 0) {
        maxAge = maxAgeSec
      } else {
        journal('invalid maxAgeSec (' + sanitizeForLog(maxAgeSec) + ') — falling back to default 600s')
      }
    }
    if (Date.now() - created > maxAge * 1000) {
      journal('contract expired (age > ' + maxAge + 's) → .failed')
      markContract('.failed')
      finished = true
      return
    }
    if (created > bootTime) {
      // 本次宿主启动之后写入的契约属于下一次重启，不当场消费
      journal('contract written after boot — defer to next restart')
      return
    }
    if (ledgerHas(token)) {
      journal('token replay (' + short(token) + ') — skip, original untouched')
      finished = true
      return
    }
    let agent
    try {
      agent = ctx.agents.get(sessionId)
    } catch {
      agent = undefined
    }
    if (agent === undefined || typeof agent.followup !== 'function') {
      journal('contract valid, session ' + short(sessionId) + ' not live yet (via ' + via + '), retry')
      return
    }
    // write-ahead：先记账，后注入
    try {
      ledgerAdd(token)
    } catch (error) {
      journal('ledger write failed, abort injection: ' + errText(error))
      return
    }
    try {
      agent.followup(userMessage(message))
      journal('INJECT_OK token=' + short(token) + ' session=' + short(sessionId) + ' via=' + via)
      if (markContract('.done')) {
        journal('contract → .done')
      }
      finished = true
    } catch (error) {
      journal('inject failed: ' + errText(error) + ' → .failed')
      markContract('.failed')
      finished = true
    }
  }

  // 事件通道：agent/created（GUI 自动恢复 source=resume 或任何会话上线时即时命中）
  try {
    ctx.on('agent/created', (payload) => {
      try {
        const agent = payload && payload.agent
        if (agent === undefined) return
        let exists = false
        try {
          exists = fs.existsSync(CONTRACT)
        } catch { /* noop */ }
        if (!exists) return
        // tryConsume 内部单次读取契约并校验目标会话是否已上线（避免双读）
        tryConsume('agent/created')
      } catch { /* 事件通道永不抛出 */ }
    })
  } catch (error) {
    journal('event channel unavailable: ' + errText(error))
  }

  // timer 通道：启动后 5s × 4 次扫描；消费完成或失败即停。
  // 注：宿主 timer 服务不提供 clearInterval；ctx.setInterval 的返回值即 dispose 函数
  // （cordis effect 语义），直接调用；返回值非函数时退化为 no-op（回调内守卫已停止工作，
  // cordis interval 自身的 effect 清理在插件卸载时兜底）。
  let disposeInterval = () => {}
  const stopInterval = () => {
    try { disposeInterval() } catch { /* noop */ }
  }
  const returned = ctx.setInterval(() => {
    if (finished || scansLeft <= 0) {
      stopInterval()
      return
    }
    scansLeft -= 1
    try {
      tryConsume('timer')
    } catch (error) {
      journal('timer scan error: ' + errText(error))
    }
  }, 5000)
  if (typeof returned === 'function') disposeInterval = returned

  ctx.effect(() => stopInterval)
  journal('channels armed: timer(5s x4) + agent/created')
}
