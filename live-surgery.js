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
import { rmSync, readdirSync, readFileSync, existsSync, copyFileSync } from 'node:fs'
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
/**
 * 尽力拿到宿主的 Session 构造器。三条路依次试（都失败才放弃）：
 *  ① 静态/动态 import：宿主加载器给声明了 peerDependencies 的插件注入
 *  ② createRequire(import.meta.url)：走 CJS 解析，可能命中 profile 的 node_modules
 *  ③ createRequire(process.execPath)：按 Electron 主进程路径解析，通常能命中 app.asar 内依赖
 */
async function loadSessionCtor() {
  const pick = (m) => (m && (m.Session ?? m.default?.Session)) ?? null
  try { const c = pick(await import('@deepseek-ai/dsh-session')); if (c) return c } catch { /* 下一路 */ }
  let createRequire
  try { ({ createRequire } = await import('node:module')) } catch { return null }
  for (const base of [import.meta.url, process.execPath]) {
    try {
      const req = createRequire(base)
      const c = pick(req('@deepseek-ai/dsh-session'))
      if (c) return c
    } catch { /* 下一路 */ }
  }
  return null
}

/* ── 路线 A：SK 六步（最保真，需要 Session 构造器） ───────────────────── */
async function surgeryWithSession(Session, ctx, sessionId, file, r, deps) {
  const { writeSession, readSession, home } = deps
  const sessions = ctx?.get?.('sessions')
  const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
  const agents = ctx?.get?.('agents')
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  const persistence = ctx?.get?.('sessionPersistence')
  const handle = persistence?.tracker?.writers?.get?.(sessionId)
  /* live（内存会话实例）+ handle（写句柄）是硬前提；**agent 只在会话真正生成时才存在**——
     「打开着但没在跑」的会话根本没有 agent 实例（2026-12-06 用户实测：
     报 no-live-handle 却拒绝一个没运行的会话）。agent 缺失时跳过第 ⑥ 步（修 lastTurn），
     其余五步照做。 */
  /* live 是唯一硬前提（内存里有实例才需要原地同步）；handle 与 agent 都可缺——
     「打开着但没生成过」的会话常常既没有 agent、也可能尚未注册写句柄，
     这两样缺失都不影响「换内存 log」本身：没有句柄就没有旧 cursor 会回写，
     没有 agent 就没有 phase.lastTurn 要修。 */
  if (!live) {
    return { ok: false, reason: 'no-live(live=false,handle=' + Boolean(handle) + ',agent=' + Boolean(agent) + ')' }
  }

  /* ① 落盘 + 读回 */
  try { writeSession(file, r.header, r.slimmed) } catch (e) {
    return { ok: false, reason: 'write: ' + String(e?.message ?? e).slice(0, 60) }
  }
  const back = readSession(file)
  if (!back?.events?.every?.((ev, i) => ev.seq === i)) {
    return { ok: false, reason: 'readback-seq-not-dense', fileWritten: true }
  }

  /* ② 宿主门禁重建实例 */
  let rebuilt
  try {
    /* inheritedEventCount 必须 **clamp 到新日志长度以内**（2026-12-06 实锤）：
       写句柄里记的是**瘦身前**的继承前缀长度（例如 5738），而瘦身后事件只剩 598 条，
       fromRestore 会校验「继承条数 ≤ 日志条数」，直接抛
       `session inherited event count exceeds its event log` → 手术失败。
       用户表现就是「点第一次失败、点第二次才成」——因为第一次失败后路线 B 顺手丢了
       写句柄，第二次 inheritedEventCount 变 0 才过。这里直接 clamp，一次就成。 */
    const inheritedRaw = Number(handle?.state?.inheritedEventCount ?? 0) || 0
    const inherited = Math.min(Math.max(0, inheritedRaw), back.events.length)
    rebuilt = Session.fromRestore(sessionId, back.events, back.header, inherited, 'detached', [])
    /* fromRestore 尾部会补一个 detached 的 session/end-seed；原地编辑不开新生命周期，摘掉。 */
    const tail = rebuilt.log.at(-1)
    if (rebuilt.log.length === back.events.length + 1 && tail?.seq === back.events.length &&
        tail.type === 'session/end-seed' && tail.surfaceOp === undefined &&
        tail.data && Object.keys(tail.data).length === 0) {
      rebuilt.log.pop()
    }
    if (rebuilt.log.length !== back.events.length) {
      return { ok: false, reason: `rebuild-len(mem=${rebuilt.log.length},disk=${back.events.length})`, fileWritten: true }
    }
  } catch (e) {
    return { ok: false, reason: 'rebuild: ' + String(e?.message ?? e).slice(0, 80), fileWritten: true }
  }

  /* ③ 换内存 */
  try {
    live.log.length = 0
    for (const ev of rebuilt.log) live.log.push(ev)
    live.eventsSnapshot = undefined
    live.surfaceManager = rebuilt.surfaceManager
    try { live.surfaceManager.log = live.log } catch { /* 自证兜底 */ }
    live.firstLiveSeq = rebuilt.firstLiveSeq
    // requestHeader()/requestContext() 是按 log 位置增量折叠的缓存；log 原地换短后
    // headerFoldSeq 会大于新 log 长度 → 永远返回术前旧 header、新 header 不再入 fold。
    // 后果：provider 相同时新 request/header 被静默跳过（retry 悬空 → 宿主拒载），
    // 不同时每次请求都白写 change header。必须清零（2026-12-07 实证）。
    live.headerFold = undefined
    live.headerFoldSeq = 0
    live.contextFold = undefined
    live.contextFoldSeq = 0
  } catch (e) {
    return { ok: false, reason: 'swap: ' + String(e?.message ?? e).slice(0, 60), fileWritten: true }
  }

  /* ④ 作废投影 cells（增量状态只认事件流驱动，换 log 不会通知它们） */
  let projectionsReset = 0
  try {
    const registry = ctx.get?.('sessionProjections')
    const regs = registry?.registrations?.values?.()
    if (regs) {
      for (const reg of regs) {
        try { if (reg?.cells?.delete?.(live)) projectionsReset += 1 } catch { /* ignore */ }
      }
    }
  } catch { /* 跳过 */ }

  /* ④.5 **把新投影写回缓存**（SK turns-del 同款，2026-10-08 的教训原文：
     「活体投影落盘（否则客户端 baseline 比它旧）」。此前这里错写成删 projcache，
     客户端拿不到新 baseline 就一直用旧渲染 → 用户看到「点了瘦身但没变化」。 */
  /* 2026-12-08 用户实测实锤（session-3aa67783）：「你的只写盘不写缓存」——
     实测两次瘦身前后 projcache 的 mtime 变了（17:01:48），但 turnOutline 长度
     完全没变（3732 → 3732）。说明 `cache.write(live)` **写出去的是瘦身前的旧投影**：
     内存里的投影 cells 虽然被第④步 delete 过，但 write 内部并没有从新 log 重算，
     而是把手上已有的（旧）结果原样落盘。于是 UI 读缓存 → 永远显示瘦身前内容。
     **正解是删掉缓存让宿主重建**：物理删除该会话的 projcache 文件，下次访问时
     宿主从（已瘦身的）磁盘日志重新 fold 出投影。删掉后客户端 baseline 会重建，
     不存在「比它旧」的问题——那条注释针对的是 SK 的删除场景（客户端自己持有 baseline），
     这里是瘦身且我们会同时通知前端重载。 */
  let projectionWritten = false
  let projectionRemoved = false
  if (typeof home === 'string' && home) {
    try { rmProjcache(home, sessionId); projectionRemoved = true } catch { /* ignore */ }
  }
  /* 删除后仍尝试让内存里的缓存对象丢弃该会话，避免它稍后又被写回旧值。 */
  if (!projectionRemoved) {
    try {
      const cache = ctx.get?.('sessionProjectionCache')
      if (cache && typeof cache.delete === 'function' && live) { await cache.delete(live); projectionWritten = true }
    } catch { /* ignore */ }
  }

  /* ⑤ 修写游标 */
  let cursorApplied = false
  let writerDroppedLate = false
  try {
    if (handle && handle.state && typeof handle.state === 'object') {
      handle.state.cursor = back.events.length
      handle.observedLength = back.events.length
      /* inheritedEventCount 也一并收敛到新长度：瘦身后事件数变少，旧值会让后续
         fromRestore / 冷快照继续报「继承条数超出事件日志」（2026-12-06 实锤）。 */
      if (handle.state.inheritedEventCount !== undefined) handle.state.inheritedEventCount = inherited
      cursorApplied = true
    }
    /* 没有写句柄 = 没有旧 cursor 会回写，跳过本步是安全的（不是失败）。 */
  } catch {
    /* handle.state 可能是只读/冻结对象（严格模式下赋值抛 TypeError）。
       2026-12-07 用户实测 cursor-write-failed 就是这个。**不该阻断手术**：
       拿不到游标就丢弃写句柄——没有旧 cursor，也就没有东西会用旧 seq 回写，
       宿主下次访问时按新文件重建。 */
    try {
      const w = ctx?.get?.('sessionPersistence')?.tracker?.writers
      if (typeof w?.delete === 'function') { w.delete(sessionId); writerDroppedLate = true }
    } catch { /* 丢不掉只能放弃 */ }
    if (!writerDroppedLate) return { ok: false, reason: 'cursor-unavailable-and-writer-stuck', fileWritten: true }
  }

  /* ⑥ 修轮次计数 */
  let lastTurn = null
  try {
    let maxTurn = 0
    for (const ev of rebuilt.log) {
      if (ev.type === 'turn/start' && Number.isSafeInteger(ev.data?.turn) && ev.data.turn > maxTurn) maxTurn = ev.data.turn
    }
    if (agent && (agent.phase?.kind === 'idle' || agent.phase?.kind === 'maintenance')) {
      lastTurn = { from: agent.phase.lastTurn, to: maxTurn }
      agent.phase.lastTurn = maxTurn
    }
    try { if (agent && typeof live.surface?.contentGeneration === 'number') agent.requestSurfaceGeneration = live.surface.contentGeneration } catch { /* ignore */ }
  } catch { /* ignore */ }

  /* ⑦ 自证 */
  try {
    const check = readSession(file)
    if (!check.events.every((ev, i) => ev.seq === i)) throw new Error('disk-seq-not-dense')
    if (live.log.length !== check.events.length) throw new Error(`mem-vs-disk(mem=${live.log.length},disk=${check.events.length})`)
    if (live.surfaceManager?.log !== live.log) throw new Error('surfaceManager-unbound')
  } catch (e) {
    return { ok: false, reason: 'verify: ' + String(e?.message ?? e).slice(0, 70), fileWritten: true }
  }
  return { ok: true, mode: 'in-place', path: 'session-six-step', projectionsReset, projectionWritten, projectionRemoved, cursorApplied, writerDroppedLate, lastTurn, rowsAfter: back.events.length }
}

/* ── 路线 B：清 writer + 重挂（不需要 Session 类） ───────────────────── */
async function surgeryByRemount(ctx, sessionId, file, r, deps) {
  const { writeSession, readSession, home } = deps
  const sessions = ctx?.get?.('sessions')
  const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
  const agents = ctx?.get?.('agents')
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  const persistence = ctx?.get?.('sessionPersistence')
  const writers = persistence?.tracker?.writers
  const handle = typeof writers?.get === 'function' ? writers.get(sessionId) : undefined
  /* 只有写句柄、内存里没有 live 实例：最简单的安全路径就是「写盘 + 丢弃句柄」——
     内存里没有旧 log 需要同步，句柄一删就没有任何东西会用旧 cursor 回写，
     宿主下次访问时自然按新文件重建。不碰 detach/attach（那条路实测不重建实例）。 */
  if (!live && handle) {
    try { writeSession(file, r.header, r.slimmed) } catch (e) {
      return { ok: false, reason: 'write: ' + String(e?.message ?? e).slice(0, 60) }
    }
    const back2 = readSession(file)
    if (!back2?.events?.every?.((ev, i) => ev.seq === i)) return { ok: false, reason: 'readback-seq-not-dense', fileWritten: true }
    try {
      if (typeof writers?.delete === 'function') writers.delete(sessionId)
      else return { ok: false, reason: 'writer-not-droppable', fileWritten: true }
    } catch (e) {
      return { ok: false, reason: 'writer-drop: ' + String(e?.message ?? e).slice(0, 50), fileWritten: true }
    }
    try { rmProjcache(home, sessionId) } catch { /* ignore */ }
    try { const svc = ctx?.get?.('sessions'); if (typeof svc?.refresh === 'function') await svc.refresh() } catch { /* ignore */ }
    return { ok: true, mode: 'in-place', path: 'writer-drop-only', writerDropped: true, remounted: false, rowsAfter: back2.events.length }
  }
  if (!live && !handle) return { ok: false, reason: 'not-held' }

  try { writeSession(file, r.header, r.slimmed) } catch (e) {
    return { ok: false, reason: 'write: ' + String(e?.message ?? e).slice(0, 60) }
  }
  const back = readSession(file)
  if (!back?.events?.every?.((ev, i) => ev.seq === i)) {
    return { ok: false, reason: 'readback-seq-not-dense', fileWritten: true }
  }

  /* 丢弃旧写句柄（92552af4 事故真凶） */
  let writerDropped = false
  try {
    if (typeof writers?.get === 'function' && writers.get(sessionId) !== undefined) {
      if (typeof writers.delete === 'function') { writers.delete(sessionId); writerDropped = true }
      else return { ok: false, reason: 'writer-not-droppable', fileWritten: true }
    } else writerDropped = true
  } catch (e) {
    return { ok: false, reason: 'writer-drop: ' + String(e?.message ?? e).slice(0, 50), fileWritten: true }
  }

  /* detach + attach 让宿主从磁盘重建 */
  let remounted = false
  try {
    await ctx.inject(['workspaceRegistry'], async (svcs) => {
      const reg = svcs?.workspaceRegistry
      if (!reg) return
      let ws = null
      let cwd = null
      try { cwd = sessions?.get?.(sessionId)?.header?.cwd ?? null } catch { /* ignore */ }
      if (!cwd) cwd = readHeaderCwd(home, sessionId)
      try { if (cwd && typeof reg.resolveByPath === 'function') ws = await reg.resolveByPath(cwd) } catch { /* ignore */ }
      if (!ws && typeof reg.list === 'function') {
        try { ws = reg.list().find((w) => Array.isArray(w?.sessionIds) && w.sessionIds.includes(sessionId)) ?? null } catch { /* ignore */ }
      }
      if (!ws) return
      try { await ws.detachSession(sessionId) } catch { /* 未挂载无妨 */ }
      try { await ws.attachSession(sessionId); remounted = true } catch { /* 留待下次打开 */ }
    })
  } catch { /* 无 registry */ }

  try { rmProjcache(home, sessionId) } catch { /* ignore */ }
  try { const svc = ctx?.get?.('sessions'); if (typeof svc?.refresh === 'function') await svc.refresh() } catch { /* ignore */ }

  if (!remounted) {
    /* 2026-12-07 用户实测 remount-failed：detach/attach 在这台机器上会失败。
       那就**不依赖它**——直接把内存 log 原地替换成磁盘内容（数组引用保持），
       并尽力把 surfaceManager 重绑到同一数组。这比「重挂」更土但更可靠：
       宿主的前端渲染读的是 live.log，长度与内容对齐后就不会再写旧 seq。
       关键前提「旧写句柄已删」在上方已完成，所以没有旧 cursor 能回写。 */
    let spliced = false
    try {
      const inst = sessions?.get?.(sessionId)
      if (inst && Array.isArray(inst.log)) {
        const diskRows = readSession(file).events
        inst.log.length = 0
        for (const ev of diskRows) inst.log.push(ev)
        inst.eventsSnapshot = undefined
        // Same position-indexed fold problem as the main surgery path: a shorter
        // log leaves headerFoldSeq past the end, so requestHeader() keeps returning
        // the pre-rewrite header (2026-12-07).
        inst.headerFold = undefined
        inst.headerFoldSeq = 0
        inst.contextFold = undefined
        inst.contextFoldSeq = 0
        try { if (inst.surfaceManager) inst.surfaceManager.log = inst.log } catch { /* 绑不上就看下面的长度自证 */ }
        remounted = true
        spliced = true
      }
    } catch { /* fallthrough */ }
    if (!spliced) {
      let stillLive = false
      let memLen = null
      try {
        const inst = sessions?.get?.(sessionId)
        stillLive = inst !== undefined
        if (inst && Array.isArray(inst.log)) memLen = inst.log.length
      } catch { /* ignore */ }
      const diskLen = (() => { try { return readSession(file).events.length } catch { return -1 } })()
      if (stillLive && memLen !== null && memLen !== diskLen) {
        return { ok: false, reason: 'remount-failed(mem=' + memLen + ',disk=' + diskLen + ')', fileWritten: true }
      }
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 300))
  try {
    const check = readSession(file)
    if (!check.events.every((ev, i) => ev.seq === i)) throw new Error('disk-seq-not-dense')
    const after = sessions?.get?.(sessionId)
    if (after && Array.isArray(after.log)) {
      const memLen = after.log.length
      const diskLen = check.events.length
      /* attach 走 fromRestore 会多一个 detached end-seed，+1 属正常 */
      if (memLen !== diskLen && memLen !== diskLen + 1) {
        return { ok: false, reason: `verify: mem-vs-disk(mem=${memLen},disk=${diskLen})`, fileWritten: true }
      }
    }
  } catch (e) {
    return { ok: false, reason: 'verify: ' + String(e?.message ?? e).slice(0, 60), fileWritten: true }
  }
  return { ok: true, mode: 'in-place', path: 'writer-drop-remount', writerDropped, remounted, rowsAfter: back.events.length }
}

export async function applyInPlaceSlim(ctx, sessionId, file, r, deps = {}) {
  const { writeSession, readSession, backupPath } = deps
  if (typeof writeSession !== 'function' || typeof readSession !== 'function') {
    return { ok: false, reason: 'missing-deps' }
  }
  const agents = ctx?.get?.('agents')
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  if (agent?.status === 'running') return { ok: false, reason: 'agent-running' }

  const restore = () => {
    if (!backupPath) return false
    try { copyFileSync(backupPath, file); return true } catch { return false }
  }

  const Session = await loadSessionCtor()
  let first = null
  if (Session) {
    first = await surgeryWithSession(Session, ctx, sessionId, file, r, deps)
    if (first.ok) return first
    restore()
  } else {
    first = { ok: false, reason: 'no-session-ctor' }
  }

  const second = await surgeryByRemount(ctx, sessionId, file, r, deps)
  if (second.ok) return { ...second, firstAttempt: first.reason }
  restore()
  return { ok: false, reason: `${first.reason} | ${second.reason}`, fileWritten: false }
}
