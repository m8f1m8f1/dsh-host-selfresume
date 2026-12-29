/**
 * selftest.mjs — dsh-host-selfresume 状态机自测（零依赖，CI 跑 node selftest.mjs）。
 *
 * 测试基座（AGENTS.md 规则 3：合同测试从宿主真实结构生成）：
 *   - 状态目录：DSH_SELFRESUME_STATE_DIR 环境变量注入临时目录（每用例 mkdtemp 隔离）；
 *   - 时钟：Date.now 打桩（bootTime/超龄/硬上限全部确定性）；Date.parse 不动；
 *   - 宿主服务：fake ctx 按宿主真实 API 形态实现——ctx.agents.get(id)/ctx.agents.list()
 *     （宿主用法铁证：@deepseek-ai/dsh-tool-agent-team/lib/index.js:156,162）、
 *     ctx.on(event, fn)（agent/created payload={agent}，铁证同文件:158）、
 *     ctx.setInterval(fn, ms) 返回 dispose（cordis effect 语义）、ctx.effect(dispose)；
 *   - 模块每用例缓存击穿重导入（?case= 查询串），STATE_DIR 常量各自独立。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'index.js')
const BOOT = 1_700_000_000_000 // 固定 boot 时刻（假时钟原点）

/** 每用例独立环境：临时状态目录 + 假时钟 + fake ctx；跑完即 cleanup。 */
async function runCase(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srfix-'))
  process.env.DSH_SELFRESUME_STATE_DIR = dir
  const mod = await import(pathToFileURL(PLUGIN).href + '?case=' + encodeURIComponent(name))
  const realNow = Date.now
  let fake = BOOT
  const clock = { get: () => fake, set: (v) => { fake = v } }
  Date.now = () => fake
  const ctx = makeCtx()
  try {
    await fn({ mod, dir, clock, ctx })
    console.log('PASS ' + name)
  } finally {
    Date.now = realNow
    delete process.env.DSH_SELFRESUME_STATE_DIR
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** fake ctx：宿主 API 形态（agents.get/list、on、setInterval→dispose、effect）。 */
function makeCtx(agents = {}) {
  const handlers = {}
  const intervals = []
  const getCalls = []
  return {
    agents: {
      get: (id) => { getCalls.push(id); return agents[id] },
      list: () => Object.values(agents),
    },
    on: (ev, fn) => { (handlers[ev] ??= []).push(fn) },
    setInterval: (fn) => { intervals.push(fn); return () => { intervals.length = 0 } },
    effect: () => {},
    _agents: agents,
    _getCalls: getCalls,
    _emit: (ev, payload) => { for (const fn of handlers[ev] ?? []) fn(payload) },
    _tick: () => { for (const fn of [...intervals]) fn() },
  }
}

/** 写契约文件（createdAt 默认 boot 前 60s）。 */
function writeContract(dir, over = {}) {
  const c = {
    sessionId: 'session-abc123',
    message: '还魂后继续任务',
    token: 'tok-' + Math.random().toString(36).slice(2),
    createdAt: new Date(BOOT - 60_000).toISOString(),
    ...over,
  }
  fs.writeFileSync(path.join(dir, 'continue-contract.json'), JSON.stringify(c, null, 2))
  return c
}

/** journal 文本。 */
function journalText(dir) {
  try { return fs.readFileSync(path.join(dir, 'host-relaunch-journal.log'), 'utf8') } catch { return '' }
}

/** 契约文件当前名（存在的都列出来）。 */
function contractFile(dir) {
  return fs.readdirSync(dir).filter((f) => f.startsWith('continue-contract.json')).sort()
}

/** 活 agent 假身（followup 记录调用）。 */
function makeAgent(id) {
  const calls = []
  return { id, followup: (msg) => { calls.push(msg) }, _calls: calls }
}

// ---------- 用例 ----------

await runCase('01-export-shape', async ({ mod }) => {
  assert.equal(mod.name, 'dsh-host-selfresume')
  assert.deepEqual(mod.inject, ['agents', 'timer'])
  assert.equal(typeof mod.apply, 'function')
})

await runCase('02-happy-timer', async ({ mod, dir, ctx }) => {
  const agent = makeAgent('session-abc123')
  ctx._agents['session-abc123'] = agent
  const c = writeContract(dir)
  mod.apply(ctx)
  ctx._tick()
  assert.equal(agent._calls.length, 1, 'followup 恰好一次')
  assert.equal(agent._calls[0].content[0].text, c.message)
  assert.ok(journalText(dir).includes('INJECT_OK'), 'journal INJECT_OK')
  assert.deepEqual(contractFile(dir), ['continue-contract.json.done'], '契约 → .done')
  assert.ok(fs.readFileSync(path.join(dir, 'selfresume-consumed-tokens.log'), 'utf8').includes(c.token), 'write-ahead 记账')
})

await runCase('03-happy-event-channel', async ({ mod, dir, ctx }) => {
  const agent = makeAgent('session-abc123')
  ctx._agents['session-abc123'] = agent
  writeContract(dir)
  mod.apply(ctx)
  ctx._emit('agent/created', { agent })
  assert.equal(agent._calls.length, 1)
  const j = journalText(dir)
  assert.ok(j.includes('INJECT_OK') && j.includes('via=agent/created'))
})

// D4 核心回归：契约写裸 id，注册表键带 session- 前缀（2026-12-29 实弹事故形态）
await runCase('04-bare-id-fallback', async ({ mod, dir, ctx }) => {
  const agent = makeAgent('session-abc123')
  ctx._agents['session-abc123'] = agent
  writeContract(dir, { sessionId: 'abc123' })
  mod.apply(ctx)
  ctx._tick()
  assert.equal(agent._calls.length, 1, '裸 id 经 session- 前缀归一命中')
  assert.ok(journalText(dir).includes('INJECT_OK'))
  assert.deepEqual(ctx._getCalls.slice(0, 2), ['abc123', 'session-abc123'], '解析顺序：原样→加前缀')
})

// 反向归一：契约带前缀、注册表裸键
await runCase('05-prefixed-id-stripped-fallback', async ({ mod, dir, ctx }) => {
  const agent = makeAgent('abc123')
  ctx._agents['abc123'] = agent
  writeContract(dir, { sessionId: 'session-abc123' })
  mod.apply(ctx)
  ctx._tick()
  assert.equal(agent._calls.length, 1, '带前缀 id 去前缀后命中')
  assert.ok(journalText(dir).includes('INJECT_OK'))
})

// 精确命中优先：两种形态都在注册表时，原样键先中
await runCase('06-exact-match-first', async ({ mod, dir, ctx }) => {
  const exact = makeAgent('abc123')
  const prefixed = makeAgent('session-abc123')
  ctx._agents['abc123'] = exact
  ctx._agents['session-abc123'] = prefixed
  writeContract(dir, { sessionId: 'abc123' })
  mod.apply(ctx)
  ctx._tick()
  assert.equal(exact._calls.length, 1)
  assert.equal(prefixed._calls.length, 0)
})

await runCase('07-token-replay-skip', async ({ mod, dir, ctx }) => {
  const agent = makeAgent('session-abc123')
  ctx._agents['session-abc123'] = agent
  const c = writeContract(dir)
  fs.writeFileSync(path.join(dir, 'selfresume-consumed-tokens.log'), c.token + '\n')
  mod.apply(ctx)
  ctx._tick()
  assert.equal(agent._calls.length, 0, '重放不注入')
  assert.ok(journalText(dir).includes('token replay'), 'journal 记重放')
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件不动')
})

await runCase('08-invalid-json-failed', async ({ mod, dir, ctx }) => {
  fs.writeFileSync(path.join(dir, 'continue-contract.json'), '{ not json')
  mod.apply(ctx)
  ctx._tick()
  assert.deepEqual(contractFile(dir), ['continue-contract.json.failed'])
})

await runCase('09-missing-fields-failed', async ({ mod, dir, ctx }) => {
  fs.writeFileSync(path.join(dir, 'continue-contract.json'), JSON.stringify({ sessionId: 'x' }))
  mod.apply(ctx)
  ctx._tick()
  assert.deepEqual(contractFile(dir), ['continue-contract.json.failed'])
})

await runCase('10-unparseable-createdAt-failed', async ({ mod, dir, ctx }) => {
  writeContract(dir, { createdAt: 'not-a-date' })
  mod.apply(ctx)
  ctx._tick()
  assert.deepEqual(contractFile(dir), ['continue-contract.json.failed'])
})

await runCase('11-post-boot-defer', async ({ mod, dir, ctx }) => {
  const agent = makeAgent('session-abc123')
  ctx._agents['session-abc123'] = agent
  writeContract(dir, { createdAt: new Date(BOOT + 1000).toISOString() })
  mod.apply(ctx)
  ctx._tick()
  assert.equal(agent._calls.length, 0, 'boot 后契约不当场消费')
  assert.ok(journalText(dir).includes('defer to next restart'))
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件保留')
})

// D1/D5 核心：超龄 → ORPHAN 告警 + .expired-<日期>（1.0.9 语义：过期≠坏）
await runCase('12-expired-orphan-marking', async ({ mod, dir, clock }) => {
  writeContract(dir, { createdAt: new Date(BOOT - 700_000).toISOString(), maxAgeSec: 600 })
  const ctx = makeCtx()
  mod.apply(ctx)
  ctx._tick()
  const files = contractFile(dir)
  assert.ok(files[0].startsWith('continue-contract.json.expired-'), '超龄标 .expired-<日期>，实得 ' + files[0])
  assert.match(files[0], /\.expired-\d{8}$/)
  assert.ok(journalText(dir).includes('ORPHANED contract'), 'ORPHAN 告警落 journal')
})

// D1 核心：会话恢复慢于旧 20s 窗口——第 5、6 次扫描仍在工作（旧版第 4 次后死心）
await runCase('13-drift-sentinel-window-beyond-4-scans', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir)
  mod.apply(ctx)
  for (let i = 0; i < 6; i++) { clock.set(BOOT + (i + 1) * 5000); ctx._tick() }
  // 审计 INFO-2 后 not-live 日志已节流——哨兵不靠 journal 行数，直接数 resolveAgent 的 get 调用。
  // 审计 INFO-1（R4）：resolveAgent 每扫描 2 次 get（原样+变体），6 扫描=12；阈值 10 使 M1（4 扫描=8）必红
  assert.ok(ctx._getCalls.length >= 10, '窗口须覆盖 >4 次扫描（旧 4 次即停为缺陷），get 调用 ' + ctx._getCalls.length)
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '未终态契约保留')
})

// 未上线 → 后上线：timer 先记 not-live，事件通道后命中（混合路径）
await runCase('14-not-live-then-event-hits', async ({ mod, dir, ctx }) => {
  writeContract(dir)
  mod.apply(ctx)
  ctx._tick()
  assert.ok(journalText(dir).includes('not live yet'))
  assert.deepEqual(contractFile(dir), ['continue-contract.json'])
  const agent = makeAgent('session-abc123')
  ctx._agents['session-abc123'] = agent
  ctx._emit('agent/created', { agent })
  assert.equal(agent._calls.length, 1)
  assert.ok(journalText(dir).includes('INJECT_OK'))
})

// D2/D3：硬上限窗口关闭 + 契约仍未消费 → ORPHAN 告警 + 原件保留（未超龄可人工改靶）+ 停扫
await runCase('15-hard-cap-window-close', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir, { maxAgeSec: 99999 })
  mod.apply(ctx)
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('scan window closed'), '窗口关闭记账')
  assert.ok(j.includes('ORPHANED contract'), '窗口关闭出孤儿告警')
  assert.ok(j.includes('live candidates'), '告警附活会话候选')
  assert.ok(j.includes('下次宿主重启'), '改靶指引真实可用：明示下次宿主重启生效（LOW-2）')
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '未超龄原件保留（可改靶）')
  const ticksBefore = ctx._getCalls.length
  ctx._tick()
  assert.equal(ctx._getCalls.length, ticksBefore, '窗口关闭后停扫')
})

// 规则 1：钩子入口设防——ctx.agents 缺失/followup 抛错都不得冒泡
await runCase('16-hook-defense-no-throw', async ({ mod, dir }) => {
  writeContract(dir)
  const bareCtx = { on: () => {}, setInterval: () => () => {}, effect: () => {} }
  mod.apply(bareCtx)
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'srfix2-'))
  process.env.DSH_SELFRESUME_STATE_DIR = dir2
  const mod2 = await import(pathToFileURL(PLUGIN).href + '?case=followup-throw')
  const ctx2 = makeCtx()
  ctx2._agents['session-abc123'] = { id: 'session-abc123', followup: () => { throw new Error('boom') } }
  writeContract(dir2, { sessionId: 'session-abc123' })
  mod2.apply(ctx2)
  ctx2._tick()
  assert.ok(journalText(dir2).includes('inject failed'), '注入失败落 journal')
  assert.deepEqual(contractFile(dir2), ['continue-contract.json.failed'], '注入失败 → .failed')
  fs.rmSync(dir2, { recursive: true, force: true })
  delete process.env.DSH_SELFRESUME_STATE_DIR
})

// write-ahead 铁律：记账失败（生死簿不可写）→ 中止注入，不产生 .done
await runCase('17-ledger-failure-aborts', async ({ mod, dir, ctx }) => {
  const agent = makeAgent('session-abc123')
  ctx._agents['session-abc123'] = agent
  writeContract(dir)
  fs.mkdirSync(path.join(dir, 'selfresume-consumed-tokens.log'))
  mod.apply(ctx)
  ctx._tick()
  assert.equal(agent._calls.length, 0, '记账失败不得注入')
  assert.ok(journalText(dir).includes('ledger write failed'))
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件保留')
})

// 审计 INFO-1 重做：含换行 token 在字段闸即被拦（永不到达 journal）——钉字段闸行为本身；
// 消毒闸的真哨兵是 case 19（invalid maxAgeSec 是契约可控值直达 journal 的唯一通道）
await runCase('18-field-gate-rejects-newline-token', async ({ mod, dir, ctx }) => {
  writeContract(dir, { token: 'evil\nFAKE journal line' })
  mod.apply(ctx)
  ctx._tick()
  assert.deepEqual(contractFile(dir), ['continue-contract.json.failed'], '含换行 token → 字段闸 → .failed')
  assert.ok(journalText(dir).includes('missing/invalid fields'), '字段闸落 journal')
})

// INFO-1 补：含换行的 maxAgeSec 是契约可控值进 journal 的唯一放行路径（字段校验闸不拦 maxAgeSec）——消毒闸必须剥换行
await runCase('19-maxage-sanitize-path', async ({ mod, dir, ctx }) => {
  writeContract(dir, { maxAgeSec: 'evil\nFAKE journal line 19' })
  mod.apply(ctx)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('invalid maxAgeSec'), 'invalid maxAgeSec 告警落 journal')
  const fakeLines = j.split('\n').filter((l) => l.includes('FAKE journal line 19') && !l.includes('[selfresume]'))
  assert.equal(fakeLines.length, 0, '消毒闸剥换行，无伪造行')
})

// LOW-3 补：窗口关闭路径 defer 闸——boot 后写入的契约不在硬上限误报 ORPHAN（未来时间戳同覆盖）
await runCase('20-hardcap-defer-gate', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir, { createdAt: new Date(BOOT + 1000).toISOString(), maxAgeSec: 99999 })
  mod.apply(ctx)
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('scan window closed'), '窗口关闭记账')
  assert.ok(!j.includes('ORPHANED'), 'boot 后契约不误报 ORPHAN（defer 闸）')
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件保留')
})

// INFO-1 哨兵：硬上限常量钉死——59min tick 不关窗、61min 关窗（M8 变异 60→10min 应红）
await runCase('21-hard-cap-59min-still-open', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir, { maxAgeSec: 99999 })
  mod.apply(ctx)
  clock.set(BOOT + 59 * 60 * 1000)
  ctx._tick()
  assert.ok(!journalText(dir).includes('scan window closed'), '59min 不关窗（硬上限 60min）')
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  assert.ok(journalText(dir).includes('scan window closed'), '61min 关窗')
})

// INFO-2 哨兵：tryConsume 入口 finished 守卫钉死——窗口关闭后目标才上线，事件通道不得再注入（M9 变异应红）
await runCase('22-post-window-close-events-inert', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir, { maxAgeSec: 99999 })
  mod.apply(ctx)
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  assert.ok(journalText(dir).includes('scan window closed'))
  const agent = makeAgent('session-abc123')
  ctx._agents['session-abc123'] = agent
  ctx._emit('agent/created', { agent })
  assert.equal(agent._calls.length, 0, 'finished 守卫：窗口关闭后不注入（本 boot 双通道已终止口径）')
})

// 审计 LOW-3 哨兵：defer 闸先于超龄闸——boot 后契约即使 age 已超 maxAge 也顺延（m10 变异应红）
await runCase('23-defer-before-expired-order', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir, { createdAt: new Date(BOOT + 1000).toISOString(), maxAgeSec: 30 })
  mod.apply(ctx)
  clock.set(BOOT + 60 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('defer to next restart'), 'defer 优先')
  assert.ok(!j.includes('ORPHANED') && !j.includes('expired'), '不误报超龄（defer 闸在超龄闸之前）')
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件保留（属下次重启）')
})

// 审计 LOW-4 哨兵：ORPHAN 候选清单 = 全形 id（LOW-1 全形输出钉死，照抄改靶必中）
await runCase('24-orphan-candidates-full-ids', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir, { maxAgeSec: 60 })
  // 真实全形 id（session-<36位uuid>=45 字符 > short() 的 16 字符截断阈——LOW-1 的变异必须被本用例抓住）
  const fullA = 'session-aaa11111-1111-1111-1111-111111111111'
  const fullB = 'session-bbb22222-2222-2222-2222-222222222222'
  const bare = 'ccc33333-3333-3333-3333-333333333333'
  ctx._agents[fullA] = makeAgent(fullA)
  ctx._agents[fullB] = makeAgent(fullB)
  ctx._agents[bare] = makeAgent(bare)
  mod.apply(ctx)
  clock.set(BOOT + 61 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('ORPHANED'), 'ORPHAN 告警')
  assert.ok(j.includes(fullA) && j.includes(fullB) && j.includes(bare), '候选清单为全形 id（LOW-1：截断即红）')
})

// 审计 LOW-4 哨兵：候选 10 条上限 + 无 id 安全标签（m13 变异应红）
await runCase('25-orphan-candidates-cap-and-unknown', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir, { maxAgeSec: 60 })
  ctx._agents['no-id-agent'] = { followup: () => {} }
  for (let i = 0; i < 12; i++) {
    const id = 'session-cand' + String(i).padStart(2, '0')
    ctx._agents[id] = makeAgent(id)
  }
  mod.apply(ctx)
  clock.set(BOOT + 61 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('(unknown agent)'), '无 id agent 兜底安全标签（清单首位）')
  assert.ok(j.includes('session-cand00') && j.includes('session-cand08'), '清单内候选至上限')
  assert.ok(!j.includes('session-cand09') && !j.includes('session-cand11'), '超 10 条截断（m13 哨兵）')
})

// 审计 LOW-5 哨兵：window-close-expired 分支——硬上限时已超龄件对称处置（m14 变异应红）
await runCase('26-window-close-expired-branch', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir, { maxAgeSec: 120 })
  mod.apply(ctx)
  ctx._tick()
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '首 tick（未超龄）不终态')
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('scan window closed'), '窗口关闭记账')
  assert.ok(j.includes('window-close-expired'), '走 window-close-expired 分支')
  const files = contractFile(dir)
  assert.ok(files[0].startsWith('continue-contract.json.expired-'), '超龄件标 .expired（与 tryConsume 路径对称），实得 ' + files[0])
})

// 审计 INFO-4 哨兵：sessionId 首尾空白 → 字段闸 → .failed（与 token 严格度对称）
await runCase('27-sessionid-whitespace-gate', async ({ mod, dir, ctx }) => {
  writeContract(dir, { sessionId: 'abc ' })
  mod.apply(ctx)
  ctx._tick()
  assert.deepEqual(contractFile(dir), ['continue-contract.json.failed'], 'sessionId 带尾空白 → .failed')
  assert.ok(journalText(dir).includes('missing/invalid fields'))
})

// 审计 LOW-1（R4）哨兵：候选清单 agent.id 含换行不得伪造 journal 行（sanitizeCandidateId 剥换行）
await runCase('28-candidate-newline-sanitized', async ({ mod, dir, ctx, clock }) => {
  writeContract(dir, { maxAgeSec: 60 })
  ctx._agents['evil-agent'] = { id: 'session-evil\nFAKE candidate line', followup: () => {} }
  mod.apply(ctx)
  clock.set(BOOT + 61 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('ORPHANED'), 'ORPHAN 告警')
  const lines = j.split('\n')
  const fakeLines = lines.filter((l) => l.includes('FAKE candidate line') && !l.includes('[selfresume]'))
  assert.equal(fakeLines.length, 0, '候选 id 换行被 sanitizeCandidateId 剥除，无伪造行')
  assert.ok(j.includes('session-evil FAKE candidate line'), '换行替换为空格，值仍可辨识')
})

// 审计 LOW-2（R4）哨兵：markContract 序号化——同日第二份 .done 不覆盖第一份取证件（M13 变异应红）
await runCase('29-mark-contract-collision-numbering', async ({ mod, dir, ctx }) => {
  const agent = makeAgent('session-abc123')
  ctx._agents['session-abc123'] = agent
  fs.writeFileSync(path.join(dir, 'continue-contract.json.done'), 'first evidence')
  writeContract(dir)
  mod.apply(ctx)
  ctx._tick()
  assert.equal(agent._calls.length, 1, '注入成功')
  const files = contractFile(dir).sort()
  assert.ok(files.includes('continue-contract.json.done'), '第一份取证件保留')
  assert.ok(files.includes('continue-contract.json.done-2'), '第二份序号化 -2（M13 哨兵）')
  assert.equal(fs.readFileSync(path.join(dir, 'continue-contract.json.done'), 'utf8'), 'first evidence', '第一份内容未被覆盖')
})

// 审计 INFO-1（R5）哨兵：关窗路查生死簿——已记账 token 的契约不误报 ORPHAN（M13 变异应红）
await runCase('30-window-close-ledger-check', async ({ mod, dir, ctx, clock }) => {
  const c = writeContract(dir, { maxAgeSec: 99999 })
  fs.writeFileSync(path.join(dir, 'selfresume-consumed-tokens.log'), c.token + '\n')
  mod.apply(ctx)
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('scan window closed'), '窗口关闭记账')
  assert.ok(!j.includes('ORPHANED'), '已记账件不误报 ORPHAN（M13 哨兵）')
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件保留')
})

// 审计 INFO-2（R5）哨兵：重放闸先于超龄闸——超龄+已记账件走 replay-skip（M14 变异应红）
await runCase('31-replay-before-expired-order', async ({ mod, dir, ctx }) => {
  const c = writeContract(dir, { maxAgeSec: 30 })
  fs.writeFileSync(path.join(dir, 'selfresume-consumed-tokens.log'), c.token + '\n')
  mod.apply(ctx)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('token replay'), '走 replay-skip（重放闸在超龄闸之前）')
  assert.ok(!j.includes('ORPHANED'), '不出假 ORPHAN')
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件不动')
})

// 审计 LOW-1（R5）哨兵：关窗缝隙内新生的坏契约不静默滞留（journal 留一行）
await runCase('32-window-close-unparseable-journal', async ({ mod, dir, ctx, clock }) => {
  fs.writeFileSync(path.join(dir, 'continue-contract.json'), '{ this is not json')
  mod.apply(ctx)
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('scan window closed'), '窗口关闭记账')
  assert.ok(j.includes('unparseable at window-close'), '坏契约留一行不静默（LOW-1 哨兵）')
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件保留（下次 boot 扫描路处置）')
})

// 审计 INFO-1(a)（R6）哨兵：JSON 合法但 createdAt 不可解析的契约，关窗留痕不静默（与坏契约留痕对称）
await runCase('33-window-close-nan-created-journal', async ({ mod, dir, ctx, clock }) => {
  fs.writeFileSync(path.join(dir, 'continue-contract.json'), JSON.stringify({ sessionId: 'session-x', message: 'm', token: 't1-nan-1', createdAt: 'not-a-date', maxAgeSec: 60 }))
  mod.apply(ctx)
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('scan window closed'), '窗口关闭记账')
  assert.ok(j.includes('createdAt unparseable at window-close'), 'NaN createdAt 留痕（INFO-1a 哨兵）')
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件保留（下次 boot .failed 处置）')
})

// 审计 LOW-1（R7）哨兵：关窗路非法 maxAgeSec 落日志（与 tryConsume 对称；M17 变异应红）
await runCase('34-window-close-invalid-maxage-journal', async ({ mod, dir, ctx, clock }) => {
  fs.writeFileSync(path.join(dir, 'continue-contract.json'), JSON.stringify({ sessionId: 'session-x', message: 'm', token: 't1-maxage-1', createdAt: new Date(BOOT - 60000).toISOString(), maxAgeSec: -7 }))
  mod.apply(ctx)
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('scan window closed'), '窗口关闭记账')
  assert.ok(j.includes('invalid maxAgeSec'), '非法 maxAgeSec 落日志（LOW-1 哨兵，M17 应红）')
  assert.ok(j.includes('at window-close'), '路径标注准确')
  assert.ok(j.includes('window-close-expired'), '回落 600 后超龄（61min > 10min）走关窗超龄路')
  const files = contractFile(dir)
  assert.ok(files[0].startsWith('continue-contract.json.expired-'), '超龄件标 .expired-<日期>')
})

// 审计 INFO-3（R8）哨兵：关窗路非法 maxAgeSec 日志在 defer 闸后——顺延件不触达此日志（与扫描路对称）
await runCase('35-window-close-deferred-no-maxage-log', async ({ mod, dir, ctx, clock }) => {
  fs.writeFileSync(path.join(dir, 'continue-contract.json'), JSON.stringify({ sessionId: 'session-x', message: 'm', token: 't1-defer-1', createdAt: new Date(BOOT + 5000).toISOString(), maxAgeSec: -7 }))
  mod.apply(ctx)
  clock.set(BOOT + 61 * 60 * 1000)
  ctx._tick()
  const j = journalText(dir)
  assert.ok(j.includes('scan window closed'), '窗口关闭记账')
  assert.ok(!j.includes('invalid maxAgeSec'), '顺延件不触达非法 maxAgeSec 日志（INFO-3 哨兵）')
  assert.deepEqual(contractFile(dir), ['continue-contract.json'], '原件保留（顺延下次 boot）')
})

console.log('selftest done: 35 cases')
