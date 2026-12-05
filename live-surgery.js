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

/** 运行态：'cold' | 'open' | 'running'；判定不了按 running（保守拒写）。 */
export function sessionRuntimeState(ctx, sessionId) {
  try {
    const agents = ctx?.get?.('agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (agent?.status === 'running') return 'running'
    const sessions = ctx?.get?.('sessions')
    const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    return live !== undefined ? 'open' : 'cold'
  } catch {
    return 'running' // 判定不了 = 当它正在跑（旧 isSessionLive 同款保守方向）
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
  const state = sessionRuntimeState(ctx, sessionId)
  /* 2026-12-05 用户实锤「瘦身不及时生效」最后一块拼图：**冷会话写盘也必须重挂**。
     旧逻辑只对 open 重挂——但 sessions.get()===undefined ≠ 宿主没有该会话的旧状态：
     agent/持久化层可能仍持有旧内存（UI 显示的注入/工具更新就是它，92552af4 实锤）。
     detach 幂等（没挂载就空操作），attach 从磁盘加载（dsh-sync 落地补挂同款）——
     对「宿主不认识」的会话同样安全；running 已被上游 stop-first/skip 拦住。 */
  if (state !== 'running') {
    try {
      await ctx.inject(['workspaceRegistry'], async (svcs) => {
        const reg = svcs?.workspaceRegistry
        if (!reg) return
        let ws = null
        /* cwd 三级解析 */
        let cwd = null
        try { cwd = ctx.get('sessions')?.get?.(sessionId)?.header?.cwd ?? null } catch { /* ignore */ }
        if (!cwd) cwd = readHeaderCwd(home, sessionId)
        try { if (cwd && typeof reg.resolveByPath === 'function') ws = await reg.resolveByPath(cwd) } catch { /* fallthrough */ }
        if (!ws && typeof reg.list === 'function') {
          try { ws = reg.list().find((w) => Array.isArray(w?.sessionIds) && w.sessionIds.includes(sessionId)) ?? null } catch { /* ignore */ }
        }
        if (ws) {
          try { await ws.detachSession(sessionId) } catch { /* 未挂载时 detach 失败无妨 */ }
          try { await ws.attachSession(sessionId) } catch { /* attach 失败留待下次打开自愈 */ }
        }
      })
    } catch { /* 宿主无 workspaceRegistry 时退化为只刷列表 */ }
  }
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
