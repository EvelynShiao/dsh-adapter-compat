/**
 * dsh-adapter-compat — UI 顺序复刻层（2026-12-05）。
 *
 * 为什么需要它：面板里的会话列表过去按 workspace.json 的 sessionIds 排，而宿主侧栏
 * 显示的**不是**这个顺序——侧栏由 @deepseek-ai/dsh-client-ui-workspace 的 tree.ts 现算：
 *
 *   1. 基础顺序
 *      · orderBy='updated'（宿主默认）：组内按 updatedAt 倒序（新的在上，同刻按 id）
 *      · orderBy='manual'：手动顺序 sessionOrderByAccount[工作区id] 打头，其中未记录的
 *        成员按「钉住优先、其余按 updatedAt 倒序、归档垫底」补齐
 *   2. 分区：钉住（且未归档）的行提到本组最前（保持第 1 步的相对顺序）
 *   3. 可见性：origin='subagent' 永不显示；归档会话默认隐藏（archivedFilter='default'）
 *   4. 不属于任何工作区的会话归「未分组」，排在所有工作区之后
 *
 * 手动顺序的真源在宿主浏览器的 localStorage（dsh.workspace.view.v5），插件拿不到；
 * session-kit 的顺序桥已经把它落成 $DSH_HOME/manual-order.json，这里直接读那份。
 *
 * 只要宿主升级改了 tree.ts，这个文件必须跟着改——它是「照抄」而不是「近似」。
 */

import { readFileSync, statSync } from 'node:fs'

/** DSH 主目录推导（与 index.js 的 dshHomeDir 同一套，避免循环 import）。 */
function homeOf(home) {
  return typeof home === 'string' && home !== '' ? home : '.dsh'
}

/** 读 manual-order.json（session-kit 的顺序桥产物）。缺文件 → 宿主默认 updated。 */
export function readManualOrderView(home) {
  const out = { orderBy: 'updated', sessionOrderByAccount: {}, archivedFilter: 'default', savedAt: 0 }
  try {
    const raw = JSON.parse(readFileSync(homeOf(home) + '/manual-order.json', 'utf8'))
    const value = raw && typeof raw === 'object' && raw.value !== undefined ? raw.value : raw
    if (value && typeof value === 'object') {
      if (value.orderBy === 'manual' || value.orderBy === 'updated') out.orderBy = value.orderBy
      if (value.sessionOrderByAccount && typeof value.sessionOrderByAccount === 'object') out.sessionOrderByAccount = value.sessionOrderByAccount
      if (value.archivedFilter === 'default' || value.archivedFilter === 'show' || value.archivedFilter === 'only') out.archivedFilter = value.archivedFilter
    }
    if (raw && typeof raw === 'object' && typeof raw.savedAt === 'number') out.savedAt = raw.savedAt
  } catch { /* 没有文件 = 还没桥接过 */ }
  return out
}

/** 探一个服务：优先 ctx.get，退回属性访问（与 order.js 同款，都不抛）。 */
function serviceOf(ctx, name) {
  try {
    const viaGet = ctx?.get?.(name)
    if (viaGet !== undefined && viaGet !== null) return viaGet
  } catch { /* ignore */ }
  try {
    return ctx?.[name]
  } catch {
    return undefined
  }
}

/** 宿主 sessions 投影的 byId（含 updatedAt / origin / blank / title）。拿不到给 {}。
 *  注意：宿主 ctx.sessions 服务是**live 会话表**（list() 返回内存里开着的会话、没有
 *  getSnapshot），所以这里通常取不到东西——updatedAt 必须再往下兜（projcache / mtime）。 */
function summariesOf(ctx) {
  try {
    const byId = serviceOf(ctx, 'sessions')?.list?.getSnapshot?.()?.byId
    return byId && typeof byId === 'object' ? byId : {}
  } catch {
    return {}
  }
}

/** 归档 / 钉住集合：优先 registry getter，退回 workspace.json 的 global 段。 */
function flagsOf(ctx, home) {
  const fallback = { pinnedSessionIds: [], archivedSessionIds: [] }
  try {
    const doc = JSON.parse(readFileSync(homeOf(home) + '/storages/workspace.json', 'utf8'))
    if (Array.isArray(doc?.global?.pinnedSessionIds)) fallback.pinnedSessionIds = doc.global.pinnedSessionIds
    if (Array.isArray(doc?.global?.archivedSessionIds)) fallback.archivedSessionIds = doc.global.archivedSessionIds
  } catch { /* ignore */ }
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const pick = (name) => {
    try {
      const value = registry?.[name]
      return Array.isArray(value) ? [...value] : null
    } catch {
      return null
    }
  }
  return {
    pinnedSessionIds: pick('pinnedSessionIds') ?? fallback.pinnedSessionIds,
    archivedSessionIds: pick('archivedSessionIds') ?? fallback.archivedSessionIds,
  }
}

/** 宿主 tree.ts 的 orderByRecency：updatedAt 倒序，同刻按 id 升序（确定性）。 */
export function orderByRecency(ids, updatedAtOf) {
  return ids
    .map((id) => ({ id, rank: Number(updatedAtOf(id)) || 0 }))
    .sort((a, b) => (a.rank !== b.rank ? b.rank - a.rank : (a.id < b.id ? -1 : 1)))
    .map((member) => member.id)
}

/** 宿主 tree.ts 的 reconcileManualOrder：存档顺序 → 钉住补位 → 其余按时间 → 归档垫底。 */
export function reconcileManualOrder(memberIds, savedOrder, updatedAtOf, pinnedIds, archivedSet) {
  const members = new Map(memberIds.map((id) => [String(id), id]))
  const included = new Set()
  const ordered = []
  for (const key of Array.isArray(savedOrder) ? savedOrder : []) {
    const id = members.get(String(key))
    if (id === undefined || included.has(String(key))) continue
    ordered.push(id)
    included.add(String(key))
  }
  const pins = []
  for (const sessionId of Array.isArray(pinnedIds) ? pinnedIds : []) {
    const id = members.get(String(sessionId))
    if (id === undefined || included.has(id) || archivedSet.has(id)) continue
    pins.push(id)
    included.add(id)
  }
  const ordinary = []
  const archives = []
  const pending = [...members.values()].filter((id) => !included.has(id))
  for (const id of orderByRecency(pending, updatedAtOf)) {
    if (archivedSet.has(id)) archives.push(id)
    else ordinary.push(id)
  }
  return { ids: [...pins, ...ordered, ...ordinary, ...archives], savedCovered: included }
}

/** 宿主 tree.ts 的 sectionMembers：钉住（未归档）行前置，其余保持原相对顺序。 */
export function sectionMembers(ids, pinned, archived) {
  const leading = []
  const rest = []
  for (const id of ids) {
    if (!archived.has(id) && pinned.has(id)) leading.push(id)
    else rest.push(id)
  }
  return [...leading, ...rest]
}

/**
 * 算出「宿主侧栏此刻会怎么排」。
 * @param {string} home - $DSH_HOME。
 * @param {object} ctx - cordis 上下文（可用则读 registry / sessions 投影）。
 * @param {{includeArchived?:boolean, archivedFilter?:'default'|'show'|'only'}} [options]
 *   includeArchived:true 时不按 UI 隐藏归档，而是把归档行排在组尾（面板要能看见才能管理）。
 * @returns {{orderBy:string, archivedFilter:string, pinned:Set<string>, archived:Set<string>,
 *   updatedAtOf:(id:string)=>number, groups:Array<{workspaceId:string, title:string, path:string, ids:string[]}>,
 *   ungrouped:string[], known:Set<string>, manualSavedAt:number, source:string}}
 */
export function uiOrderPlan(home, ctx, options = {}) {
  const view = readManualOrderView(home)
  /* 模式以「问的那台设备自己 UI 上选的」为准（客户端从 localStorage 读来、按 ?mode= 传下来）：
     服务端文件里的 orderBy 只是跨设备种子的副产物，拿它当全局模式会让一台按时间排的
     设备把另一台手动排的面板改掉。没有显式 mode 才退回文件值。 */
  if (options.orderBy === 'manual' || options.orderBy === 'updated') view.orderBy = options.orderBy
  const flags = flagsOf(ctx, home)
  const pinned = new Set(flags.pinnedSessionIds.map(String))
  const archived = new Set(flags.archivedSessionIds.map(String))
  const summaries = summariesOf(ctx)
  /* 「最后活动时间」三级兜底：宿主投影 updatedAt → projcache 的 lastPromptAt → 文件 mtime。
     为什么要兜：宿主的 ctx.sessions 是 live 表（只有开着的会话），平时一个都取不到；
     只靠它会让 updated 模式退化成「按 id 排」。projcache 与 mtime 都是盘上真相。 */
  const projCache = new Map()
  const projOf = (id) => {
    if (projCache.has(id)) return projCache.get(id)
    let meta = null
    try {
      const pc = JSON.parse(readFileSync(homeOf(home) + '/storages/session_projcache/sessions/' + id + '.json', 'utf8'))
      meta = pc?.record?.rows?.sessionListMetadata?.val ?? null
    } catch { /* 没投影 */ }
    projCache.set(id, meta)
    return meta
  }
  const updatedAtOf = (id) => {
    const fromSummary = Number(summaries?.[id]?.updatedAt)
    if (Number.isFinite(fromSummary) && fromSummary > 0) return fromSummary
    const fromPrompt = Number(projOf(id)?.lastPromptAt)
    if (Number.isFinite(fromPrompt) && fromPrompt > 0) return fromPrompt
    const fromFile = Number(options?.mtimeOf?.(id))
    if (Number.isFinite(fromFile) && fromFile > 0) return fromFile
    return 0
  }

  const includeArchived = options.includeArchived === true
  const archivedFilter = includeArchived ? 'show' : view.archivedFilter

  /** 宿主 sessionVisible：subagent 永不显示；blank（空白新会话）只有当前选中那条显示，
 *  面板没法知道「当前」，索性整类不列（少一条无内容的行，好过多一串空行）；归档按 archivedFilter。 */
  const visible = (id) => {
    const summary = summaries?.[id]
    if (summary && summary.origin === 'subagent') return false
    if (summary && summary.blank === true) return false
    if (projOf(id)?.blank === true) return false
    switch (archivedFilter) {
      case 'show': return true
      case 'only': return archived.has(id)
      default: return !archived.has(id)
    }
  }

  const source = (() => {
    const registry = serviceOf(ctx, 'workspaceRegistry')
    return registry && typeof registry.list === 'function' ? 'registry' : 'workspace.json'
  })()

  let workspaces = []
  try {
    const registry = serviceOf(ctx, 'workspaceRegistry')
    if (registry && typeof registry.list === 'function') {
      workspaces = (registry.list() ?? []).map((w) => ({
        workspaceId: String(w?.id ?? w?.workspaceId ?? ''),
        title: String(w?.title ?? ''),
        path: String(w?.path ?? ''),
        sessionIds: Array.isArray(w?.sessionIds) ? w.sessionIds.map(String) : [],
      }))
    }
  } catch { /* 落到下面的文件退路 */ }
  if (workspaces.length === 0) {
    try {
      const doc = JSON.parse(readFileSync(homeOf(home) + '/storages/workspace.json', 'utf8'))
      const table = doc?.tables?.workspaces ?? {}
      const ids = Array.isArray(doc?.global?.workspaceIds) ? doc.global.workspaceIds : Object.keys(table)
      workspaces = ids.flatMap((id) => {
        const w = table?.[id]
        if (!w || typeof w !== 'object') return []
        return [{
          workspaceId: String(id),
          title: String(w.title ?? ''),
          path: String(w.path ?? ''),
          sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds.map(String) : [],
        }]
      })
    } catch { /* 两个来源都拿不到 → 全部进未分组 */ }
  }

  const known = new Set()
  const subagentIds = new Set()
  for (const [id, summary] of Object.entries(summaries)) {
    if (summary && summary.origin === 'subagent') subagentIds.add(id)
  }
  const groups = []
  const seenInGroups = new Set()
  for (const workspace of workspaces) {
    const members = workspace.sessionIds.filter((id) => visible(id))
    for (const id of workspace.sessionIds) known.add(id)
    const saved = view.sessionOrderByAccount?.[workspace.workspaceId]
    const base = view.orderBy === 'manual'
      ? reconcileManualOrder(members, saved, updatedAtOf, flags.pinnedSessionIds, archived).ids
      : orderByRecency(members, updatedAtOf)
    const ordered = sectionMembers(base, pinned, archived)
    for (const id of ordered) seenInGroups.add(id)
    groups.push({ workspaceId: workspace.workspaceId, title: workspace.title, path: workspace.path, ids: ordered })
  }

  return {
    orderBy: view.orderBy,
    archivedFilter,
    pinned,
    archived,
    updatedAtOf,
    groups,
    ungrouped: [],
    known,
    subagentIds,
    /** 已进各组的会话（面板据此把剩下没归组、又不在任何工作区名额里的算成未分组）。 */
    seenInGroups,
    /** 宿主 sessionVisible 的同款判定：面板用它在未分组兜底时排除子代理与被隐藏的归档。 */
    visible,
    manualSavedAt: view.savedAt,
    source,
  }
}

/**
 * 把盘上会话文件里「不属于任何工作区」的那些算成未分组顺序（宿主 tree.ts 的 orderedUngrouped）。
 * @param {string[]} strayIds - 不在任何工作区 sessionIds 里的会话 id。
 * @param {object} plan - uiOrderPlan 的返回值。
 * @param {string} home - $DSH_HOME（读 manual-order 的未分组键）。
 * @returns {string[]} 未分组显示顺序。
 */
export function orderUngrouped(strayIds, plan, home) {
  const view = readManualOrderView(home)
  const saved = view.sessionOrderByAccount?.['']
  if (plan.orderBy === 'manual') {
    return reconcileManualOrder(strayIds, saved, plan.updatedAtOf, [...plan.pinned], plan.archived).ids
  }
  return orderByRecency(strayIds, plan.updatedAtOf)
}

/** 文件 mtime 兜底（投影里查不到 updatedAt 时用）。永不抛。 */
export function fileMtimeOf(file) {
  try { return statSync(file).mtimeMs } catch { return 0 }
}