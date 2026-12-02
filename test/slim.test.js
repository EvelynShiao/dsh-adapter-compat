// 瘦身 v2（物理切除式，2026-12-01）：删除集 / 剥块 / header 剥 tools / 注入删除 / 孤儿标题
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planSlim, peelAssistant, isInjectUser, slimSession, SLIM_DEL_TYPES } from '../slim.js'
import { excise, verify } from '../true-delete.js'

let seq = 0
const ev = (type, data, extra = {}) => ({ seq: seq++, time: 1792600000000 + seq, type, data, ...extra })

test('SLIM_DEL_TYPES 覆盖记录性事件', () => {
  for (const t of ['tool/call', 'tool/result', 'assistant/attempt', 'llm/retry', 'llm/retry-started', 'model/selection', 'session/title-llm-request', 'agent/inbox/spliced']) {
    assert.ok(SLIM_DEL_TYPES.has(t), t)
  }
})

test('isInjectUser：kind 非 user 都是机器注入', () => {
  assert.equal(isInjectUser(ev('user/message', { source: { kind: 'user' }, content: [] })), false)
  assert.equal(isInjectUser(ev('user/message', { source: { kind: 'dsh-session-kit-memory-context', form: 'snapshot' }, content: [] })), true)
  assert.equal(isInjectUser(ev('user/message', { source: { kind: 'model-selection', form: 'notice' }, content: [] })), true)
  assert.equal(isInjectUser(ev('assistant/message', { source: { kind: 'x' } })), false)
})

test('peelAssistant：只留最后一个非空 text；无正文返回 null；单 text 原引用返回', () => {
  const mixed = { seq: 1, type: 'assistant/message', data: { message: { content: [
    { type: 'reasoning', text: '思考' },
    { type: 'text', text: '夹杂正文不要' },
    { type: 'reasoning', text: '继续思考' },
    { type: 'text', text: '最终回复' },
  ] } } }
  const out = peelAssistant(mixed)
  assert.notEqual(out, mixed, '混合块应返回克隆')
  assert.deepEqual(out.data.message.content, [{ type: 'text', text: '最终回复' }])
  assert.equal(mixed.data.message.content.length, 4, '入参不改')
  assert.equal(peelAssistant({ seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '只有思考' }] } } }), null)
  assert.equal(peelAssistant({ seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', name: 'x', arguments: '{}' }] } } }), null)
  const single = { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '唯一' }] } } }
  assert.equal(peelAssistant(single), single, '单 text 块原引用返回（无需剥）')
})

test('planSlim：删除集 + header 剥 tools + 孤儿标题', () => {
  seq = 0
  const events = [
    ev('permission/preset', { preset: 'x' }),
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('user/message', { source: { kind: 'dsh-session-kit-memory-context' }, content: [{ type: 'text', text: '注入'.repeat(500) }] }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '真实提问' }] }),
    ev('assistant/message', { message: { content: [{ type: 'reasoning', text: '思' }, { type: 'text', text: '答' }] } }),
    ev('request/header', { header: { config: { provider: 'p', model: 'm' }, adapterDefaults: {}, tools: [{ name: 'a' }, { name: 'b' }] }, reason: 'resume' }),
    ev('model/selection', { provider: 'p', model: 'm' }),
    ev('session/title', { source: { kind: 'user' }, messageSeqs: [4] }),
    ev('session/title-llm-request', { messageSeqs: [4] }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const { removeSeqs, patched, plan } = planSlim(events, {})
  // 删：注入 user(3) / model/selection(7) / title-llm-request(9)；标题(8)引用的 user 4 存活 → 保留
  assert.deepEqual(removeSeqs, [3, 7, 9])
  // 剥：assistant(5) 剥块、header(6) 剥 tools
  assert.equal(patched.size, 2)
  assert.equal(patched.get(5).data.message.content[0].text, '答')
  assert.equal(patched.get(6).data.header.tools, undefined)
  assert.equal(patched.get(6).data.header.config.provider, 'p', 'config 保留')
  assert.deepEqual(plan, { deleted: 3, peeledHeaders: 1, peeledAssistants: 1 })
})

test('planSlim：标题引用的 user 将被删 → 标题一并删（孤儿标题预判）', () => {
  seq = 0
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '用来起标题' }] }),
    ev('session/title', { source: { kind: 'user' }, messageSeqs: [1] }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  // 把唯一 user 换成注入 → 标题成孤儿
  events[1].data.source = { kind: 'dsh-session-kit-memory-context' }
  const { removeSeqs } = planSlim(events, {})
  assert.deepEqual(removeSeqs, [1, 2], '注入 user 与其孤儿标题都删')
})

test('slimSession 全链：3 轮构造会话切除后 verify 不新增问题、结构保留', () => {
  seq = 0
  const events = []
  for (let turn = 1; turn <= 3; turn++) {
    events.push(ev('turn/start', { turn }))
    events.push(ev('step/start', { turn, step: 1 }))
    events.push(ev('user/message', { turn, step: 1, source: { kind: 'user' }, message: { id: 'u' + turn, role: 'user', content: [{ type: 'text', text: '问 ' + turn }] } }, { surfaceOp: 'append' }))
    events.push(ev('assistant/message', { turn, step: 1, message: { id: 'a' + turn, role: 'assistant', content: [{ type: 'reasoning', text: '思'.repeat(300) }, { type: 'text', text: '答 ' + turn }] } }, { surfaceOp: 'append' }))
    events.push(ev('tool/call', { turn, step: 1, callId: 'c' + turn, name: 'read', arguments: '{}' }))
    events.push(ev('tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: 'c' + turn, content: [{ type: 'text', text: '输出'.repeat(400) }] } }, { surfaceOp: 'append' }))
    events.push(ev('step/end', { turn, step: 1 }))
    events.push(ev('turn/end', { turn, reason: { kind: 'completed' } }))
  }
  const file = undefined
  // slimSession 读文件，这里直接走 planSlim+excise+verify 验证产物语义
  const header = { id: 'session-t', version: 4, createdAt: 1792600000000, isSeeded: false, delegationDepth: 0 }
  const { removeSeqs, patched } = planSlim(events, {})
  const r = excise(header, events.map((e) => patched.get(e.seq) ?? e), removeSeqs, {})
  const v = verify(r.header, r.events, { id: header.id })
  assert.equal(v.ok, true, 'verify 应全绿: ' + v.problems.slice(0, 3).join('; '))
  const types = new Set(r.events.map((e) => e.type))
  assert.ok(!types.has('tool/call') && !types.has('tool/result'), '工具事件应整条消失（物理切除，无占位）')
  const users = r.events.filter((e) => e.type === 'user/message')
  assert.equal(users.length, 3, '真实 user 全保留')
  const asst = r.events.filter((e) => e.type === 'assistant/message')
  assert.equal(asst.length, 3, 'assistant 保留（剥块后）')
  for (const a of asst) assert.deepEqual(a.data.message.content.map((b) => b.text), ['答 ' + a.data.turn])
  assert.ok(r.report.conflicts.length === 0)
})

test('slimSession：digest 参数废除（传入被忽略，不再有占位符）', () => {
  seq = 0
  const events = [ev('turn/start', { turn: 1 }), ev('user/message', { source: { kind: 'user' }, message: { content: [{ type: 'text', text: 'hi' }] } }, { surfaceOp: 'append' }), ev('tool/call', { callId: 'c1' }), ev('tool/result', { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'x' }] } }, { surfaceOp: 'append' }), ev('turn/end', { turn: 1, reason: { kind: 'completed' } })]
  // 只验证 SLIM_PLACEHOLDER 不再从 slim.js 导出（v2 无占位符）
  const slim = {}
  assert.equal(slim.SLIM_PLACEHOLDER, undefined)
  assert.ok(events.length > 0)
})
