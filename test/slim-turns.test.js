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

test('A线 keepTurns=1：最近一轮原文保留，更早的切除', () => {
  const r = slimSession(file, { keepTurns: 1 })
  assert.equal(r.ok, true)
  /* turn 3 的 tool 事件保留原文（按 data.turn 区分轮次——fixture 各轮正文相同） */
  const left = r.slimmed.filter((e) => e.type === 'tool/result')
  assert.deepEqual([...new Set(left.map((e) => e.data.turn))], [3], '只剩最后一轮的工具事件')
  assert.ok(left[0].data.message.content[0].text.includes('第三行输出'))
  /* turn 1/2 的被切除（整条不存在） */
  assert.ok(!r.slimmed.some((e) => e.type === 'tool/result' && e.data.turn < 3))
  assert.ok(r.saved > 0)
  assert.equal(r.keptTurns, 1)
})

test('A线 keepTurns 大于总轮数：一条都不瘦（untouched）', () => {
  const r = slimSession(file, { keepTurns: 99 })
  assert.equal(r.ok, true)
  assert.equal(r.saved, 0)
  assert.equal(r.untouched, true)
})

test('瘦身产物仍过 verify（对基线不新增问题）', () => {
  const r = slimSession(file, { keepTurns: 2 })
  assert.equal(r.ok, true)
  const v = verify(r.header, r.slimmed, { id: header.id })
  const norm = (p) => String(p).replace(/\d+/g, '#')
  const baseK = new Set((r.baselineProblems ?? []).map(norm))
  assert.equal((v.problems ?? []).filter((p) => !baseK.has(norm(p))).length, 0, v.problems?.slice(0, 3).join('; '))
})
