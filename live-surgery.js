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
