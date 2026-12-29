/**
 * dsh-host-selfresume — 还魂插件（九转还魂丹三件套之三）
 *
 * 职责（分工铁律：丹只杀+拉+报，契约消费/注入归本插件）：
 *   1. 宿主启动后扫描 ~/.dsh/state/continue-contract.json（timer 通道：5s 间隔，
 *      窗口覆盖契约 maxAge——以 boot+60min 硬上限为界，超界未消费件出 ORPHAN 告警——
 *      未超龄件保留原件、超龄件改名 .expired-<日期>（证据保留）；1.0.9 起替代旧「4 次即停」）
 *   2. 监听 agent/created 事件（事件通道：GUI 自动恢复会话时即时命中）
 *   3. 契约校验：JSON 合法 + 字段齐全 + 未超龄（maxAgeSec）；坏契约 fail-closed → .failed
 *   4. 只消费「本次宿主启动时或之前」写入的契约（createdAt <= 宿主启动时刻）——运行时
 *      新写的契约属于下一次重启，不当场消费
 *   5. token 防重放：生死簿 selfresume-consumed-tokens.log 命中即跳过（原件不动）
 *   6. write-ahead：先记账后注入；注入成功 → 契约改名 .done；全程 journal 落盘
 *   7. （1.0.9）目标会话解析支持 session- 前缀归一（裸 id ↔ session-<uuid> 双向各试一次，
 *      宿主注册表键实测带 session- 前缀）；超龄契约标 .expired-<日期> 并出 ORPHAN 告警；
 *      窗口关闭仍未消费 → ORPHAN 告警 + 活会话候选清单。不做「猜会话自动注入」——
 *      注错会话比孤儿更糟，候选清单供人工快速改靶。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-host-selfresume'
export const inject = ['agents', 'timer']

/** 状态目录：默认 ~/.dsh/state；环境变量 DSH_SELFRESUME_STATE_DIR 仅供测试注入临时目录。 */
const STATE_DIR = process.env.DSH_SELFRESUME_STATE_DIR || path.join(os.homedir(), '.dsh', 'state')
const CONTRACT = path.join(STATE_DIR, 'continue-contract.json')
const LEDGER = path.join(STATE_DIR, 'selfresume-consumed-tokens.log')
const JOURNAL = path.join(STATE_DIR, 'host-relaunch-journal.log')
/** timer 通道硬上限：boot 后 60 分钟。窗口内无契约或契约始终属下一次重启时兜底停扫。 */
const HARD_CAP_MS = 60 * 60 * 1000

/** 日志消毒：去除换行并截断，防契约可控值伪造日志行。 */
function sanitizeForLog(value) {
  return String(value).replace(/[\r\n]+/g, ' ').slice(0, 64)
}

/** 候选清单专用消毒（审计 LOW-1）：剥换行 + 128 上限，不套 short() 的 64 截断——改靶要全形照抄。 */
function sanitizeCandidateId(value) {
  return String(value).replace(/[\r\n]+/g, ' ').slice(0, 128)
}

/** maxAgeSec 严格校验（1.0.9 审计 INFO-3：两路共用口径）：仅接受有限正数，否则 undefined（调用方回落 600）。 */
function strictMaxAge(raw) {
  return (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) ? raw : undefined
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
  let finished = false
  let deferredLogged = false // defer 日志每 boot 一次（审计 LOW-2）
  let notLiveLogs = 0 // not-live 日志节流：首次 + 每 12 个计数一记（timer 单通道时 ≈1 分钟；事件流量大时按 事件数/12 上浮，有界——审计 INFO-3(R6) 精度：按计数非按时刻）
  let ledgerFailLogs = 0 // 记账失败日志同款节流（按计数非按时刻）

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
      // 审计 LOW-2：POSIX rename 对已存在目标静默覆盖——同日第二份 .expired/.done 不得吃掉第一份取证件
      let target = CONTRACT + suffix
      if (fs.existsSync(target)) {
        let n = 2
        while (fs.existsSync(target + '-' + n)) n++
        target = target + '-' + n
      }
      fs.renameSync(CONTRACT, target)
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

  /**
   * 目标会话解析（1.0.9）：宿主注册表键实测带 session- 前缀（conversation_tail 回执与
   * 历史成功 .done 契约铁证），但契约可能写裸 id（2026-12-29 实弹事故主因）。依次尝试
   * 原样 → 加前缀（裸 id 时）→ 去前缀（带前缀时），任一命中活 agent（有 followup）即用。
   * 宿主 API 异常一律视为未上线（规则 1：钩子入口设防，异常不冒泡宿主）。
   */
  function resolveAgent(sessionId) {
    try {
      const candidates = [sessionId]
      if (!sessionId.startsWith('session-')) candidates.push('session-' + sessionId)
      else candidates.push(sessionId.slice('session-'.length))
      for (const key of candidates) {
        const agent = ctx.agents?.get(key)
        if (agent !== undefined && typeof agent?.followup === 'function') return agent
      }
    } catch { /* 宿主 API 异常：视为未上线 */ }
    return undefined
  }

  /** 活会话候选清单（孤儿告警用）：agent.id 防御读取，最多 10 条；API 异常返回空。 */
  function liveCandidateIds() {
    try {
      const ids = []
      for (const agent of ctx.agents?.list?.() ?? []) {
        const id = agent && typeof agent.id === 'string' ? agent.id : '(unknown agent)'
        ids.push(id)
        if (ids.length >= 10) break
      }
      return ids
    } catch {
      return []
    }
  }

  /** 孤儿告警：目标会话在有效期内从未被消费时落 journal（告警时点目标活性未知——超龄闸先于解析）——目标、age、活会话候选，供人工秒级改靶。 */
  function journalOrphan(via, sessionId, created, maxAge) {
    const ageSec = Math.round((Date.now() - created) / 1000)
    const candidates = liveCandidateIds()
    journal(
      'ORPHANED contract (via ' + via + '): target=' + short(sessionId) +
        ' age=' + ageSec + 's (maxAge=' + maxAge + 's) never consumed within validity window (target liveness at alert time unknown) · live candidates: ' +
        (candidates.length > 0 ? candidates.map(sanitizeCandidateId).join(', ') : 'none/unknown') +
        ' — 改靶：编辑契约 sessionId 为下列候选之一（注册表键为 session-<uuid> 全形；候选可能为裸形 id，两者照抄均可——解析双向归一）；超龄件需先改回 continue-contract.json 原名并同步将 createdAt 更新为当前 UTC（或调大 maxAgeSec）——age 只增，不更新则下次启动仍判超龄；本 boot 双通道已终止，改靶后于下次宿主重启（或插件重载）生效',
    )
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
      // 审计 INFO-3（R5）：markContract 成功后才记 → .failed 行（与 .done/.expired 返回值门对称；改名失败由 markContract 另记）
      if (markContract('.failed')) {
        journal('contract invalid JSON (via ' + via + ') → .failed')
      }
      finished = true
      return
    }
    const { sessionId, message, token, createdAt, maxAgeSec } = contract ?? {}
    if (
      typeof sessionId !== 'string' ||
      sessionId.trim() === '' ||
      sessionId.trim() !== sessionId ||
      /[\r\n]/.test(sessionId) ||
      typeof message !== 'string' ||
      message.trim() === '' ||
      typeof token !== 'string' ||
      token.trim() === '' ||
      token.trim() !== token ||
      /[\r\n]/.test(token) ||
      typeof createdAt !== 'string'
    ) {
      if (markContract('.failed')) {
        journal('contract missing/invalid fields → .failed')
      }
      finished = true
      return
    }
    const created = Date.parse(createdAt)
    if (Number.isNaN(created)) {
      if (markContract('.failed')) {
        journal('contract createdAt unparseable → .failed')
      }
      finished = true
      return
    }
    if (created > bootTime) {
      // 本次宿主启动之后写入的契约属于下一次重启，不当场消费。
      // （审计 LOW-2：defer 闸置于 maxAge 校验之前——顺延契约不再触达 invalid maxAgeSec 日志；
      //   且 defer 日志每 boot 仅记一次，杜绝持续窗口 × 扫描频率的噪声放大）
      if (!deferredLogged) {
        journal('contract written after boot — defer to next restart')
        deferredLogged = true
      }
      return
    }
    let maxAge = 600
    if (maxAgeSec !== undefined) {
      const valid = strictMaxAge(maxAgeSec)
      if (valid !== undefined) {
        maxAge = valid
      } else {
        journal('invalid maxAgeSec (' + sanitizeForLog(maxAgeSec) + ') — falling back to default 600s')
      }
    }
    // 审计 INFO-3：重放闸前移至超龄闸之前——「超龄 + token 已记账」的件走 replay-skip（原件不动），
    // 不出假 ORPHAN（该边角无重复注入风险：token 已记账+文件终态双保险，此处只消噪）
    if (ledgerHas(token)) {
      journal('token replay (' + short(token) + ') — skip, original untouched')
      finished = true
      return
    }
    if (Date.now() - created > maxAge * 1000) {
      // 1.0.9：超龄是「有效但过期」，不是「坏」——ORPHAN 告警 + .expired-<日期>（与历史命名一致）
      journalOrphan(via, sessionId, created, maxAge)
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '')
      // 审计 INFO-3：markContract 成功后才记 expired 行（与 .done 路「返回值门」口径对称；改名失败由 markContract 另记）
      if (markContract('.expired-' + day)) {
        journal('contract expired (age > ' + maxAge + 's) → .expired-' + day)
      }
      finished = true
      return
    }
    const agent = resolveAgent(sessionId)
    if (agent === undefined) {
      // 审计 INFO-2：节流——首次必记，之后每 12 个计数一记（timer 单通道时 ≈1 分钟；双通道共享计数，按计数非按时刻），防持续窗口噪声放大
      notLiveLogs++
      if (notLiveLogs === 1 || notLiveLogs % 12 === 0) {
        journal('contract valid, session ' + short(sessionId) + ' not live yet (via ' + via + '), retry')
      }
      return
    }
    // write-ahead：先记账，后注入
    try {
      ledgerAdd(token)
    } catch (error) {
      // 审计 INFO-2：记账失败为持续病态，日志同款节流（生死簿持续不可写时不每 5s 一行）
      ledgerFailLogs++
      if (ledgerFailLogs === 1 || ledgerFailLogs % 12 === 0) {
        journal('ledger write failed, abort injection: ' + errText(error))
      }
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
      if (markContract('.failed')) {
        journal('inject failed: ' + errText(error) + ' → .failed')
      }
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

  // timer 通道（1.0.9）：5s 间隔持续扫描，窗口覆盖契约 maxAge；终态（消费/失败/重放/超龄）
  // 或 boot+60min 硬上限即停。旧版「4 次即停」在会话恢复慢于 20s 时产生孤儿契约（2026-12-29 实弹）。
  // 注：宿主 timer 服务不提供 clearInterval；ctx.setInterval 的返回值即 dispose 函数
  // （cordis effect 语义），直接调用；返回值非函数时退化为 no-op（回调内守卫已停止工作，
  // cordis interval 自身的 effect 清理在插件卸载时兜底）。
  let disposeInterval = () => {}
  const stopInterval = () => {
    try { disposeInterval() } catch { /* noop */ }
  }
  const returned = ctx.setInterval(() => {
    if (finished) {
      stopInterval()
      return
    }
    if (Date.now() - bootTime > HARD_CAP_MS) {
      // 窗口关闭：仍有未消费契约 → ORPHAN 告警（契约未超龄时原件保留，可人工改靶）
      journal('scan window closed (hard cap ' + HARD_CAP_MS / 60000 + 'min)')
      try {
        const raw = fs.readFileSync(CONTRACT, 'utf8')
        const c = JSON.parse(raw)
        const created = Date.parse(c?.createdAt ?? '')
        const maxAge = strictMaxAge(c?.maxAgeSec) ?? 600
        // defer 闸（与 tryConsume 口径一致）：boot 后写入的契约属下次重启，不误报 ORPHAN；未来时间戳同被此闸覆盖
        // 审计 INFO-2：关窗路也查生死簿——已记账 token 再现（如人工放回旧件）不误报 ORPHAN
        const replayedAtClose = typeof c?.token === 'string' && c.token !== '' && ledgerHas(c.token)
        if (Number.isNaN(created)) {
          // 审计 INFO-1(a)（R6）：JSON 合法但 createdAt 不可解析/缺失——ORPHAN 块无法评估 age，留痕不静默
          // （与坏契约 catch 留痕对称）；原件保留，下次 boot 扫描路 .failed 处置（自愈）
          journal('contract createdAt unparseable at window-close — left in place (next boot will .failed it)')
        } else if (created <= bootTime && !replayedAtClose) {
          // 审计 INFO-3（R8）：非法 maxAgeSec 日志移至 defer 闸后——与扫描路对称（顺延件不触达此日志）
          if (c?.maxAgeSec !== undefined && strictMaxAge(c?.maxAgeSec) === undefined) {
            journal('invalid maxAgeSec (' + sanitizeForLog(c.maxAgeSec) + ') at window-close — falling back to 600')
          }
          if (Date.now() - created > maxAge * 1000) {
            // 扫描缺口漏过的超龄件：与 tryConsume 超龄路径对称处置（审计 INFO-3：不留滞留态）
            journalOrphan('window-close-expired', String(c?.sessionId ?? '?'), created, maxAge)
            const day = new Date().toISOString().slice(0, 10).replace(/-/g, '')
            // 审计 INFO-3：markContract 成功后才记 expired 行（对称口径）
            if (markContract('.expired-' + day)) {
              journal('contract expired (age > ' + maxAge + 's) → .expired-' + day)
            }
          } else {
            // 未超龄件：原件保留（供人工改靶），仅告警
            journalOrphan('window-close', String(c?.sessionId ?? '?'), created, maxAge)
          }
        }
      } catch {
        // 审计 LOW-1（R5）：关窗缝隙（≤5s）内诞生的坏契约逃过扫描路——此处留一行，不静默滞留；
        // 原件保留，下次 boot 扫描路 .failed 处置（自愈）。readFileSync 的 ENOENT（无契约）不属此态。
        try {
          if (fs.existsSync(CONTRACT)) {
            journal('contract unparseable at window-close — left in place (next boot will .failed it)')
          }
        } catch { /* journal 自身失败不阻塞关窗 */ }
      }
      finished = true
      stopInterval()
      return
    }
    try {
      tryConsume('timer')
    } catch (error) {
      journal('timer scan error: ' + errText(error))
    }
  }, 5000)
  if (typeof returned === 'function') disposeInterval = returned

  ctx.effect(() => stopInterval)
  journal('channels armed: timer(5s, window covers maxAge, hard cap 60min) + agent/created')
}
