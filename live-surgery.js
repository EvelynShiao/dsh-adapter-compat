/**
 * dsh-adapter-compat/live-surgery.js — 活体会话判定/停轮/重挂（2026-12-01）
 *
 * 用户拍板：活对话 ≠ 会话在运行。旧 isSessionLive 把「宿主内存里有实例」一律当
 * live 拒绝，导致打开过的会话永远瘦不了/迁不了——过宽。这里的语义：
 *   cold    内存无实例（宿主从盘读）→ 直接改文件，写完清投影缓存即可
 *   open    内存有实例但 agent 不在 running（用户开着但没在生成）→ 改文件后
 *           workspaceRegistry detach+attach 让宿主从新文件重载（dsh-sync 生产
 *           验证过的官方通道，不碰宿主内部结构）
 *   running agent 正在生成 → 手动操作先 stop-first（sessionController.cancel +
 *           轮询等停，学 delete-turn）；自动任务直接跳过
 */
import { rmSync, readdirSync, readFileSync, existsSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

/** 运行态：'cold' | 'open' | 'running'；判定不了按 running（保守拒写）。
 *  2026-12-05 收紧为**三服务判定**：sessions / agents / persistence.tracker.writers
 *  任一持有该会话都算非 cold——92552af4 事故实锤：sessions 表不含 ≠ 宿主没持有，
 *  tracker.writers 的旧 cursor 会把脏 seq 写回文件尾（detach+attach 也清不掉它）。 */
export function sessionRuntimeState(ctx, sessionId) {
  try {
    const agents = ctx?.get?.('agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (agent?.status === 'running') return 'running'
    const persistence = ctx?.get?.('sessionPersistence')
    const handle = persistence?.tracker?.writers?.get?.(sessionId)
    const sessions = ctx?.get?.('sessions')
    const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    if (live !== undefined || agent !== undefined || handle !== undefined) return 'open'
    return 'cold'
  } catch {
    return 'running' // 判定不了 = 当它正在跑（保守拒写）
  }
}

/**
 * 停掉正在生成的轮（delete-turn 同款语义：停止是点击的一部分）。
 * cancel 让排队提示词存活、只中止当前轮。15s 等不到按失败上报。
 */
export async function stopRunningTurn(ctx, sessionId, { timeoutMs = 15000, pollMs = 400 } = {}) {
  const controller = ctx?.get?.('sessionController')
  if (!controller || typeof controller.cancel !== 'function') {
    throw Object.assign(new Error('sessionController.cancel unavailable; cannot stop the running turn'), { code: 'STOP_FAILED' })
  }
  let ok = false
  let lastError = null
  try { await controller.cancel({ sessionId }); ok = true } catch (e) { lastError = e }
  if (!ok) {
    throw Object.assign(new Error(`stop request refused: ${String(lastError?.message ?? lastError)}`), { code: 'STOP_FAILED' })
  }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, pollMs))
    if (sessionRuntimeState(ctx, sessionId) !== 'running') return
    if (Date.now() >= deadline) {
      throw Object.assign(new Error('the running turn did not stop in time'), { code: 'STOP_TIMEOUT' })
    }
  }
}

/**
 * 会话文件被改写后，让宿主运行期与磁盘对齐：
 *   - cold：只清投影缓存（下次打开自然读新文件）
 *   - open：workspaceRegistry detach+attach（卸载内存实例→从新文件重载；dsh-sync
 *     落地补挂同款。副作用：正在看的该会话视图断开，客户端刷新即恢复）
 *   attach 会用新文件重建写句柄，cursor 自动对齐新行数——这是活体路径不撕裂的关键，
 *   缺了它（2026-12-02 17:45 实锤）宿主按旧内存续写，瘦身结果被写回覆盖。
 * 随后 sessions.refresh() 刷列表。
 *
 * resolveByPath 必须传**会话的工作区目录**（cwd），不是 workspace.json——
 * 2026-12-03 定案：传错导致 resolve 静默失败、重挂从未执行（就是 17:45 事故根因）。
 * cwd 来源：内存 live.header.cwd → 文件头帧 cwd → registry.list() 扫 sessionIds 退路。
 */
export async function refreshAfterRewrite(ctx, sessionId, home) {
  /* 2026-12-05 终局撤回：detach+attach 重挂被实锤**不可靠**——workspaceRegistry 的
     detach 不会清理 agent/持久化层的旧写句柄，新旧 writer 并存写回 → seq 断层
     （session-92552af4 corrupt：released v2 row 8210 has seq gap expected 8210 got 8223）。
     「及时生效」的正解是 SK physicallyExciseLive 式的原地手术（换内存 log + 显式修
     cursor + 清 cells + 重置 lastTurn），待单独移植；在移植之前，瘦身只允许写
     宿主**完全不持有**的会话（三服务判定，见 sessionRuntimeState），绝不竞争。 */
  try { rmProjcache(home, sessionId) } catch { /* ignore */ }
  try {
    const sessions = ctx?.get?.('sessions')
    if (typeof sessions?.refresh === 'function') await sessions.refresh()
  } catch { /* ignore */ }
}

/** 轻量读会话文件头帧的 cwd（只解第一帧第一行，不解全部事件）。 */
function readHeaderCwd(home, sessionId) {
  try {
    for (const wsDir of readdirSync(`${home}/sessions`)) {
      const file = `${home}/sessions/${wsDir}/${sessionId}/session.v4.jsonl.zstd`
      if (!existsSync(file)) continue
      const buf = readFileSync(file)
      const head = zstdDecompressSync(buf.subarray(0, Math.min(buf.length, 65536))).toString('utf8').split('\n')[0]
      return JSON.parse(head)?.cwd ?? null
    }
  } catch { /* ignore */ }
  return null
}

function rmProjcache(home, sessionId) {
  try { rmSync(`${home}/storages/session_projcache/sessions/${sessionId}.json`, { force: true }) } catch { /* ignore */ }
}


/* ══════════════════════════════════════════════════════════════════════════
 * 原地手术（移植自 dsh-session-kit 的 physicallyExciseLive 六步，2026-12-05）
 *
 * 为什么必须这么做（两次事故的教训）：
 *   直接改文件 + workspaceRegistry.detach/attach 修不好「及时生效」——
 *   detach 不清理 agent / persistence.tracker.writers 里的旧写句柄，新旧 writer
 *   并存会把旧 seq 写回文件尾（92552af4：expected 8210 got 8223 → corrupt）。
 *
 * 六步（与 SK 同构，SK 已在删除链上验证很久）：
 *   ① 先把新文件算好（调用方已算好，这里只负责落盘+读回）
 *   ② 用宿主自己的 Session.fromRestore 重建实例（它跑完整门禁与形状校验）
 *   ③ 换内存：live.log 原地替换（保持数组引用）、surfaceManager 重绑到同一数组
 *   ④ 作废投影 cells（否则 turnBoundary/inbox 等增量状态停在旧轮号）
 *   ⑤ 修正 persistence.tracker.writers 的 cursor（「已写到第 N 条」）
 *   ⑥ 修正 agent.phase.lastTurn（决定下一条消息开第几轮）
 *   ⑥.5 自证：内存长度 == 磁盘行数、seq 连续、surfaceManager 绑的是 live.log
 * 任何一步拿不到 → 返回 ok:false，调用方回退到「拒绝瘦身」，绝不硬来。
 * ══════════════════════════════════════════════════════════════════════════ */
export async function applyInPlaceSlim(ctx, sessionId, file, r, deps = {}) {
  const writeSession = deps.writeSession
  const readSession = deps.readSession
  if (typeof writeSession !== 'function' || typeof readSession !== 'function') {
    return { ok: false, reason: 'missing-deps' }
  }
  const sessions = ctx?.get?.('sessions')
  const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
  const agents = ctx?.get?.('agents')
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  const persistence = ctx?.get?.('sessionPersistence')
  const handle = persistence?.tracker?.writers?.get?.(sessionId)
  if (!live) return { ok: false, reason: 'no-live-session' }
  if (!handle) return { ok: false, reason: 'no-writer-handle' }
  if (!agent) return { ok: false, reason: 'no-agent' }
  if (agent.status === 'running') return { ok: false, reason: 'agent-running' }
  if (!Array.isArray(live.log)) return { ok: false, reason: 'no-log-array' }

  let Session
  try {
    ({ Session } = await import('@deepseek-ai/dsh-session'))
  } catch (e) {
    return { ok: false, reason: 'no-session-ctor: ' + String(e?.message ?? e).slice(0, 60) }
  }

  const initialLength = live.log.length
  const initialLast = live.log.at(-1)

  /* ① 落盘 + 读回（调用方已备份） */
  try { writeSession(file, r.header, r.slimmed) } catch (e) {
    return { ok: false, reason: 'write: ' + String(e?.message ?? e).slice(0, 60) }
  }
  const back = readSession(file)

  /* ② 用宿主门禁重建实例 */
  let rebuilt
  try {
    rebuilt = Session.fromRestore(sessionId, back.events, back.header, Number(handle.state?.inheritedEventCount ?? 0) || 0, 'detached', [])
    /* fromRestore 会在末尾补一个 detached 的 session/end-seed；原地编辑不开启新生命周期，
       把它摘掉（保留原文件里本就有的 seed 边界）。 */
    const tail = rebuilt.log.at(-1)
    if (rebuilt.log.length === back.events.length + 1 && tail?.seq === back.events.length &&
        tail.type === 'session/end-seed' && tail.surfaceOp === undefined &&
        tail.data && Object.keys(tail.data).length === 0) {
      rebuilt.log.pop()
    }
    if (rebuilt.log.length !== back.events.length) {
      return { ok: false, reason: 'rebuild-length-mismatch', fileWritten: true }
    }
  } catch (e) {
    return { ok: false, reason: 'rebuild: ' + String(e?.message ?? e).slice(0, 80), fileWritten: true }
  }

  /* ③ 换内存（log 原地替换保持引用；surfaceManager 必须绑到同一个数组） */
  try {
    live.log.length = 0
    for (const ev of rebuilt.log) live.log.push(ev)
    live.eventsSnapshot = undefined
    live.surfaceManager = rebuilt.surfaceManager
    try { live.surfaceManager.log = live.log } catch { /* 拿不到就靠自证兜底 */ }
    live.firstLiveSeq = rebuilt.firstLiveSeq
  } catch (e) {
    return { ok: false, reason: 'swap: ' + String(e?.message ?? e).slice(0, 60), fileWritten: true }
  }

  /* ④ 作废投影 cells（增量状态只认事件流驱动，换 log 不会通知它们） */
  let projectionsReset = 0
  try {
    let registry
    try { registry = ctx.get?.('sessionProjections') } catch { registry = undefined }
    const regs = registry?.registrations?.values?.()
    if (regs) {
      for (const reg of regs) {
        try { if (reg?.cells?.delete?.(live)) projectionsReset += 1 } catch { /* ignore */ }
      }
    }
  } catch { /* 拿不到就跳过：下次 reload 自愈 */ }

  /* ⑤ 修正写游标（「已写到第 N 条」）——这一步缺了就会把旧 seq 写回文件尾 */
  let cursorApplied = false
  try {
    if (handle.state && typeof handle.state === 'object') {
      handle.state.cursor = back.events.length
      handle.observedLength = back.events.length
      cursorApplied = true
    }
  } catch { /* fallthrough */ }
  if (!cursorApplied) return { ok: false, reason: 'cursor-unavailable', fileWritten: true }

  /* ⑥ 修正轮次计数器（决定下一条消息开第几轮） */
  let lastTurn = null
  try {
    let maxTurn = 0
    for (const ev of rebuilt.log) {
      if (ev.type === 'turn/start' && Number.isSafeInteger(ev.data?.turn) && ev.data.turn > maxTurn) maxTurn = ev.data.turn
    }
    if (agent.phase?.kind === 'idle' || agent.phase?.kind === 'maintenance') {
      lastTurn = { from: agent.phase.lastTurn, to: maxTurn }
      agent.phase.lastTurn = maxTurn
    }
    try { if (typeof live.surface?.contentGeneration === 'number') agent.requestSurfaceGeneration = live.surface.contentGeneration } catch { /* ignore */ }
  } catch { /* 改不动交给下次 reload */ }

  /* ⑥.5 自证 */
  try {
    const check = readSession(file)
    if (check.events.length !== back.events.length) throw new Error('disk-rows-mismatch')
    if (!check.events.every((ev, i) => ev.seq === i)) throw new Error('seq-not-dense')
    if (live.log.length !== back.events.length) throw new Error('mem-vs-disk-len')
    if (live.surfaceManager?.log !== live.log) throw new Error('surfaceManager-unbound')
  } catch (e) {
    return { ok: false, reason: 'verify: ' + String(e?.message ?? e).slice(0, 60), fileWritten: true }
  }

  /* 清理投影缓存文件（第三个渲染器冷启动时只读它；home 由调用方通过 deps 传入） */
  if (typeof deps.home === 'string' && deps.home) {
    try { rmProjcache(deps.home, sessionId) } catch { /* ignore */ }
  }
  return { ok: true, mode: 'in-place', projectionsReset, lastTurn, rowsAfter: back.events.length }
}
