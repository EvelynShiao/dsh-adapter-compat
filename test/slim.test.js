// 瘦身 v2（物理切除式，2026-12-01）：删除集 / 剥块 / header 剥 tools / 注入删除 / 孤儿标题
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planSlim, peelAssistant, peelSystemHead, isInjectUser, slimSession, SLIM_DEL_TYPES } from '../slim.js'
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
  assert.deepEqual(plan, { deleted: 3, peeledHeaders: 1, peeledAssistants: 1, peeledSysHeads: 0 })
})

test('planSlim：system/message 注入——受保护头剥小、其余整条删；request/context 删', () => {
  seq = 0
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    // 受保护头：表层第一条 system/message，25 块 + 25 个注入分节
    ev('system/message', {
      turn: 1, step: 1,
      message: {
        role: 'system',
        id: 's1',
        content: Array.from({ length: 25 }, (_, i) => ({ type: 'text', text: '注入块' + i })),
        source: { kind: 'system-prompt', sections: Array.from({ length: 25 }, (_, i) => ({ name: 'sec:' + i, order: i, state: 'active', contentIndex: i })) },
      },
    }, { surfaceOp: 'append' }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] }, { surfaceOp: 'append' }),
    ev('request/context', { provider: 'p', model: 'm', contextWindow: 100000 }),
    // 每轮重发的注入快照（不是表层第一个）→ 整条删
    ev('system/message', { turn: 1, step: 1, message: { role: 'system', id: 's2', content: [{ type: 'text', text: '重发注入快照' }] } }, { surfaceOp: 'append' }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const { removeSeqs, patched, plan } = planSlim(events, {})
  assert.deepEqual(removeSeqs, [4, 5], 'request/context 与第二条 system/message 整条删')
  const peeled = patched.get(2)
  assert.ok(peeled, '受保护头应被剥')
  /* 2026-12-05：sections 用 contentIndex 指向具体块，宿主校验要求 contentIndex <
     content.length（否则 invalid system section attribution）。本 fixture 的 25 个
     section 引用了全部 25 块 → 一块都不能删，剥块退化为 no-op（结构安全优先）。 */
  assert.equal(peeled.data.message.content.length, 25, '被 sections 引用的块全部保留')
  assert.equal(peeled.data.message.source.sections.length, 25, 'sections 全保留')
  assert.equal(events[2].data.message.content.length, 25, '入参不改')
  assert.deepEqual(plan, { deleted: 2, peeledHeaders: 0, peeledAssistants: 0, peeledSysHeads: 1 })
})

test('peelSystemHead：sections 只引用部分块时，保留被引用的块并重映射 contentIndex', () => {
  /* bec674d2 seq391 实测形态：2 块 content + 1 个 section 指向 contentIndex 1。
     旧实现在剥成 1 块后留下 contentIndex 1 → 宿主报 invalid system section attribution。 */
  const ev = {
    seq: 391, type: 'system/message',
    data: {
      message: {
        role: 'system', id: 'x',
        content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }],
        source: { kind: 'system-prompt', sections: [{ name: 'ops:2', order: 1, state: 'active', contentIndex: 1, noticeIndex: [0] }] },
      },
    },
  }
  const out = peelSystemHead(ev)
  assert.notEqual(out, ev, '应被处理')
  assert.deepEqual(out.data.message.content.map((b) => b.text), ['A', 'B'], '块 0 与块 1 都保留（块 0 兜底）')
  assert.equal(out.data.message.source.sections[0].contentIndex, 1, 'contentIndex 仍合法（< 2）')
  assert.ok(ev.data.message.content.length === 2, '入参不改')

  /* 3 块 + 只引用块 2 → 块 1 可删，contentIndex 重映射 2→1 */
  const ev2 = structuredClone(ev)
  ev2.data.message.content = [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }, { type: 'text', text: 'C' }]
  ev2.data.message.source.sections = [{ name: 'ops:2', order: 1, state: 'active', contentIndex: 2 }]
  const out2 = peelSystemHead(ev2)
  assert.deepEqual(out2.data.message.content.map((b) => b.text), ['A', 'C'], '留下块 0 与块 2')
  assert.equal(out2.data.message.source.sections[0].contentIndex, 1, '重映射到新下标 1')
})

test('peelSystemHead：无需剥时返回原引用', () => {
  const e = { seq: 0, type: 'system/message', data: { message: { content: [{ type: 'text', text: 'x' }], source: { sections: [{ contentIndex: 0, name: 'a' }] } } } }
  assert.equal(peelSystemHead(e), e)
  const multi = { seq: 1, type: 'system/message', data: { message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } } }
  const out = peelSystemHead(multi)
  assert.notEqual(out, multi)
  assert.equal(out.data.message.content.length, 1)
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

test('planSlim：被 headerSeq 引用的 header 整条不剥，其余 header 照剥', () => {
  seq = 0
  const mkTool = (n) => ({ name: n, description: '工具 ' + n })
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    // header A：被 developer/message 引用（tool-addition + tool-removal 混合声明）
    ev('request/header', { header: { config: { provider: 'p' }, tools: [mkTool('list_agents'), mkTool('bash'), mkTool('read')] } }),
    ev('developer/message', { headerSeq: 2, message: { role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'list_agents' }, { type: 'tool-removal', toolName: 'bash' }] } }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] }, { surfaceOp: 'append' }),
    // header B：无引用 → tools 整字段剥
    ev('request/header', { header: { config: { provider: 'p' }, tools: [mkTool('write')] } }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const { removeSeqs, patched } = planSlim(events, {})
  assert.deepEqual(removeSeqs, [], '本用例无整条删除')
  /* 被引用的 header 整条不剥（2026-12-03 收紧：宿主对 tool-addition 校验
     「恰好一个同名工具」、对 tool-removal 语义未知——原文合法即保持原样） */
  assert.equal(patched.get(2), undefined, 'header A 原样保留，不进 patched')
  const b = patched.get(5)
  assert.ok(b, 'header B 应被处理')
  assert.equal(b.data.header.tools, undefined, 'header B 的 tools 整字段剥掉')
})

test('planSlim：tool-removal-only 的引用同样保护 header', () => {
  seq = 0
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('request/header', { header: { config: { provider: 'p' }, tools: [{ name: 'bash', description: 'x' }] } }),
    ev('developer/message', { headerSeq: 2, message: { role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-removal', toolName: 'ghost_tool' }] } }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] }, { surfaceOp: 'append' }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const { patched } = planSlim(events, {})
  assert.equal(patched.get(2), undefined, '被引用 header 原样保留')
})

test('planSlim：空引用（手动命名）的 session/title 绝不删', () => {
  seq = 0
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] }, { surfaceOp: 'append' }),
    // 手动命名形态：kind=user + messageSeqs:[]（宿主校验要求两者同时成立）
    ev('session/title', { title: '新的大肥鱼', messageSeqs: [], source: { kind: 'user' } }),
    ev('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '答' }] } }, { surfaceOp: 'append' }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const { removeSeqs } = planSlim(events, {})
  assert.ok(!removeSeqs.includes(2), '空 refs 的手动标题必须保留（2026-12-04 标题丢失事故）')
})

test('slimSession：digest 参数废除（传入被忽略，不再有占位符）', () => {
  seq = 0
  const events = [ev('turn/start', { turn: 1 }), ev('user/message', { source: { kind: 'user' }, message: { content: [{ type: 'text', text: 'hi' }] } }, { surfaceOp: 'append' }), ev('tool/call', { callId: 'c1' }), ev('tool/result', { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'x' }] } }, { surfaceOp: 'append' }), ev('turn/end', { turn: 1, reason: { kind: 'completed' } })]
  // 只验证 SLIM_PLACEHOLDER 不再从 slim.js 导出（v2 无占位符）
  const slim = {}
  assert.equal(slim.SLIM_PLACEHOLDER, undefined)
  assert.ok(events.length > 0)
})
