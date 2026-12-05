// UI 顺序复刻（2026-12-05）：照抄宿主 dsh-client-ui-workspace/src/client/tree.ts 的排法
// —— manual/updated 两模式、钉住前置、归档可见性、未分组殿后。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uiOrderPlan, orderUngrouped, orderByRecency, reconcileManualOrder, sectionMembers } from '../ui-order.js'

const S = (name) => 'session-' + name
const W = 'ws-1'
const W2 = 'ws-2'

/** 造一个最小 $DSH_HOME：只有 workspace.json / storages 与可选 manual-order.json。 */
function makeHome({ sessionIds = [], pinned = [], archived = [], workspaces = [[W, '组一', sessionIds]], manual = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ui-order-'))
  mkdirSync(join(home, 'storages'), { recursive: true })
  const table = {}
  const ids = []
  for (const [id, title, members] of workspaces) {
    table[id] = { path: 'C:/work/' + title, title, sessionIds: members, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
    ids.push(id)
  }
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    version: 1,
    global: { workspaceIds: ids, archivedSessionIds: archived, pinnedSessionIds: pinned },
    tables: { workspaces: table },
  }))
  if (manual) writeFileSync(join(home, 'manual-order.json'), JSON.stringify(manual))
  return home
}

/** 假 sessions 投影：只给 updatedAt（宿主侧栏也是拿这个排）。 */
function ctxWith(updatedAt) {
  const byId = {}
  for (const [id, at] of Object.entries(updatedAt)) byId[id] = { id, updatedAt: at, origin: 'user' }
  return { get: (name) => (name === 'sessions' ? { list: { getSnapshot: () => ({ byId }) } } : undefined) }
}

test('orderByRecency：updatedAt 倒序，同刻按 id 升序（与宿主 tie-break 一致）', () => {
  const at = { a: 100, b: 300, c: 100 }
  assert.deepEqual(orderByRecency(['a', 'b', 'c'], (id) => at[id]), ['b', 'a', 'c'])
})

test('updated 模式（宿主默认）：组内按更新时间倒序，不看 sessionIds 落盘顺序', () => {
  const members = [S('a'), S('b'), S('c')]
  const home = makeHome({ sessionIds: members })
  const ctx = ctxWith({ [S('a')]: 10, [S('b')]: 30, [S('c')]: 20 })
  const plan = uiOrderPlan(home, ctx)
  assert.equal(plan.orderBy, 'updated')
  assert.deepEqual(plan.groups[0].ids, [S('b'), S('c'), S('a')])
})

test('manual 模式：手动顺序打头，钉住行组内前置，未记录成员按时间补在后面', () => {
  const members = [S('a'), S('b'), S('c'), S('d')]
  const home = makeHome({
    sessionIds: members,
    pinned: [S('d')],
    manual: { savedAt: 1, value: { orderBy: 'manual', sessionOrderByAccount: { [W]: [S('c'), S('a')] } } },
  })
  const ctx = ctxWith({ [S('a')]: 10, [S('b')]: 40, [S('c')]: 20, [S('d')]: 5 })
  const plan = uiOrderPlan(home, ctx)
  assert.equal(plan.orderBy, 'manual')
  // manual: c,a 打头 → 未记录 b(40) d(5) 按时间 → c a b d；钉住 d 提到最前 → d c a b
  assert.deepEqual(plan.groups[0].ids, [S('d'), S('c'), S('a'), S('b')])
})

test('归档：默认隐藏（与侧栏 archivedFilter=default 一致）；includeArchived 时混入原位', () => {
  const members = [S('a'), S('b')]
  const home = makeHome({ sessionIds: members, archived: [S('b')] })
  const ctx = ctxWith({ [S('a')]: 10, [S('b')]: 20 })
  assert.deepEqual(uiOrderPlan(home, ctx).groups[0].ids, [S('a')])
  const shown = uiOrderPlan(home, ctx, { includeArchived: true })
  assert.deepEqual(shown.groups[0].ids, [S('b'), S('a')])
  assert.equal(shown.archivedFilter, 'show')
})

test('归档且钉住：不算「钉住行」，不会越过普通行（宿主 sectionMembers 的硬规则）', () => {
  // a 更新（时间序在前）；b 既是钉住又是归档 —— 若错误地按钉住前置就会变成 b 打头。
  const members = [S('a'), S('b')]
  const home = makeHome({ sessionIds: members, archived: [S('b')], pinned: [S('b')] })
  const ctx = ctxWith({ [S('a')]: 20, [S('b')]: 10 })
  const plan = uiOrderPlan(home, ctx, { includeArchived: true })
  assert.deepEqual(plan.groups[0].ids, [S('a'), S('b')])
})

test('reconcileManualOrder：saved 里的外来 id 与重复 id 不占位', () => {
  const at = { a: 1, b: 2 }
  const out = reconcileManualOrder(['a', 'b'], ['zzz', 'b', 'b'], (id) => at[id], [], new Set())
  assert.deepEqual(out.ids, ['b', 'a'])
})

test('sectionMembers：钉住前置但保持各自相对顺序，归档不前置', () => {
  const out = sectionMembers(['a', 'b', 'c', 'd'], new Set(['a', 'c']), new Set(['d']))
  assert.deepEqual(out, ['a', 'c', 'b', 'd'])
})

test('未分组：manual 模式读 manual-order.json 的 "" 键；updated 模式按时间倒序', () => {
  const home = makeHome({
    sessionIds: [],
    workspaces: [[W, '组一', []]],
    manual: { savedAt: 1, value: { orderBy: 'manual', sessionOrderByAccount: { '': [S('y'), S('x')] } } },
  })
  const ctx = ctxWith({ [S('x')]: 10, [S('y')]: 20 })
  const plan = uiOrderPlan(home, ctx)
  assert.deepEqual(orderUngrouped([S('x'), S('y')], plan, home), [S('y'), S('x')])

  const home2 = makeHome({ sessionIds: [], workspaces: [[W, '组一', []]] })
  const plan2 = uiOrderPlan(home2, ctx)
  assert.deepEqual(orderUngrouped([S('x'), S('y')], plan2, home2), [S('y'), S('x')])
})

test('visible：子代理会话永远不可见；归档按 archivedFilter 判定（未分组兜底靠它筛）', () => {
  const members = [S('a'), S('b')]
  const home = makeHome({ sessionIds: members, archived: [S('b')] })
  const byId = {
    [S('a')]: { id: S('a'), updatedAt: 10, origin: 'user' },
    [S('b')]: { id: S('b'), updatedAt: 20, origin: 'user' },
    'session-sub': { id: 'session-sub', updatedAt: 30, origin: 'subagent' },
  }
  const ctx = { get: (name) => (name === 'sessions' ? { list: { getSnapshot: () => ({ byId }) } } : undefined) }
  const plan = uiOrderPlan(home, ctx)
  assert.equal(plan.visible(S('a')), true)
  assert.equal(plan.visible(S('b')), false)
  assert.equal(plan.visible('session-sub'), false)
  assert.deepEqual([...plan.subagentIds], ['session-sub'])
  const shown = uiOrderPlan(home, ctx, { includeArchived: true })
  assert.equal(shown.visible(S('b')), true)
  assert.equal(shown.visible('session-sub'), false)
})

test('工作区顺序 = workspace.json 的 workspaceIds；组内互不串台', () => {
  const home = makeHome({
    workspaces: [[W2, '组二', [S('b')]], [W, '组一', [S('a')]]],
  })
  const ctx = ctxWith({ [S('a')]: 1, [S('b')]: 2 })
  const plan = uiOrderPlan(home, ctx)
  assert.deepEqual(plan.groups.map((g) => g.workspaceId), [W2, W])
  assert.deepEqual(plan.groups[0].ids, [S('b')])
  assert.deepEqual(plan.groups[1].ids, [S('a')])
})