// A线测试 v2：slim keepTurns 边界 + 自动瘦身选项 + 子代理判据（2026-10-24 / 2026-12-01 v2 化）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { slimSession } from '../slim.js'

import { writeSession, verify } from '../true-delete.js'

const tmp = mkdtempSync(join(tmpdir(), 'slim-turns-'))

/** 造一个 3 轮会话：每轮 1 条长工具结果。 */
function makeEvents() {
  const events = []
  let seq = 0
  const push = (e) => { events.push({ seq: seq++, time: 1792600000000 + seq, ...e }) }
  push({ type: 'session/end-seed', data: { inherited: true } })
  for (let turn = 1; turn <= 3; turn++) {
    push({ type: 'turn/start', data: { turn } })
    push({ type: 'step/start', data: { turn, step: 1 } })
    push({ type: 'user/message', surfaceOp: 'append', data: { turn, step: 1, message: { id: 'u' + turn, role: 'user', content: [{ type: 'text', text: '问 ' + turn }], source: { kind: 'user' } } } })
    push({ type: 'assistant/message', surfaceOp: 'append', data: { turn, step: 1, message: { id: 'a' + turn, role: 'assistant', content: [{ type: 'text', text: '答 ' + turn }] } } })
    push({ type: 'tool/call', data: { turn, step: 1, callId: 'c' + turn, name: 'read', arguments: '{}' } })
    push({ type: 'tool/result', surfaceOp: 'append', data: { turn, step: 1, message: { id: 't' + turn, role: 'tool', toolCallId: 'c' + turn, source: { kind: 'tool', callId: 'c' + turn }, content: [{ type: 'text', text: '第一行输出\n第二行输出\n第三行输出' + 'x'.repeat(200) }], isError: false } } })
    push({ type: 'step/end', data: { turn, step: 1 } })
    push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  return events
}

const header = { id: 'session-slim-test', version: 4, createdAt: 1792600000000, cwd: 'C:\\t', isSeeded: false, delegationDepth: 0 }
const file = join(tmp, 'session.v4.jsonl.zstd')
writeSession(file, header, makeEvents())

test('v2 全量瘦：tool 事件物理消失（无占位符）、verify 不新增问题', () => {
  const r = slimSession(file)
  assert.equal(r.ok, true)
  assert.ok(r.saved > 0)
  assert.ok(!r.slimmed.some((e) => e.type === 'tool/call' || e.type === 'tool/result'), '工具事件整条删除')
  assert.ok(!JSON.stringify(r.slimmed).includes('[内容已清除]'), 'v2 不产任何占位符')
  const norm = (p) => String(p).replace(/\d+/g, '#')
  const baseK = new Set((r.baselineProblems ?? []).map(norm))
  assert.equal(r.problems.filter((p) => !baseK.has(norm(p))).length, 0)
})

test('A线 keepTurns=1：保留区只豁免真实 user + assistant 原文，工具链与注入照删', () => {
  const r = slimSession(file, { keepTurns: 1 })
  assert.equal(r.ok, true)
  /* 2026-12-03 用户令「所有的注入上下文都要清掉」：保留区只豁免真实 user 与
     assistant 原文，工具链/注入/工具目录全部照删——不再有「最后一轮的工具事件」。 */
  assert.equal(r.slimmed.filter((e) => e.type === 'tool/result').length, 0, 'tool/result 全部整条删（含保留区）')
  assert.equal(r.slimmed.filter((e) => e.type === 'tool/call').length, 0, 'tool/call 全部整条删（含保留区）')
  /* 真实 user 在保留区保留 */
  const keptUsers = r.slimmed.filter((e) => e.type === 'user/message')
  assert.ok(keptUsers.length >= 1, '真实 user 在保留区保留')
  /* assistant 原文保留（含思考块，保留区唯一剩余价值） */
  const keptAsst = r.slimmed.filter((e) => e.type === 'assistant/message')
  assert.ok(keptAsst.length >= 1, 'assistant 在保留区保留')
  assert.ok(r.saved > 0)
  assert.equal(r.keptTurns, 1)
})

test('A线 keepTurns 大于总轮数：真实对话保留，注入与工具链仍被清', () => {
  const r = slimSession(file, { keepTurns: 99 })
  assert.equal(r.ok, true)
  /* 2026-12-03 语义：保留区只豁免真实 user + assistant 原文，工具链/注入在保留区
     也照删——keepTurns=99 时工具事件仍被清掉，但 saved 可以较小（fixture 体积小）。 */
  assert.equal(r.slimmed.filter((e) => e.type === 'tool/call').length, 0, 'tool/call 全删')
  assert.equal(r.slimmed.filter((e) => e.type === 'tool/result').length, 0, 'tool/result 全删')
  /* 真实 user 全保留（keepTurns=99 覆盖全部轮） */
  assert.ok(r.slimmed.filter((e) => e.type === 'user/message').length >= 1, '真实 user 保留')
})

test('瘦身产物仍过 verify（对基线不新增问题）', () => {
  const r = slimSession(file, { keepTurns: 2 })
  assert.equal(r.ok, true)
  const v = verify(r.header, r.slimmed, { id: header.id })
  const norm = (p) => String(p).replace(/\d+/g, '#')
  const baseK = new Set((r.baselineProblems ?? []).map(norm))
  assert.equal((v.problems ?? []).filter((p) => !baseK.has(norm(p))).length, 0, v.problems?.slice(0, 3).join('; '))
})
