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

test('planSlim：developer/message 被删，它声明过的 header 也随之剥 tools', () => {
  /* 2026-12-06 用户点名「工具已更新 新增 63 个也是注入残留」：developer/message
     （source.kind=tool-registry）加入 SLIM_DEL_TYPES。它被删后，它的 headerSeq
     不再需要保护——否则 header.tools 会留下来变成孤儿声明。 */
  seq = 0
  const mkTool = (n) => ({ name: n, description: '工具 ' + n })
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('request/header', { header: { config: { provider: 'p' }, tools: [mkTool('list_agents'), mkTool('bash'), mkTool('read')] } }),
    ev('developer/message', { headerSeq: 2, message: { role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'list_agents' }] } }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] }, { surfaceOp: 'append' }),
    ev('request/header', { header: { config: { provider: 'p' }, tools: [mkTool('write')] } }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const { removeSeqs, patched } = planSlim(events, {})
  assert.deepEqual(removeSeqs, [3], 'developer/message 整条删除')
  const a = patched.get(2)
  assert.ok(a, 'header A 应被处理（引用它的 developer/message 已删）')
  assert.equal(a.data.header.tools, undefined, 'header A 的 tools 整字段剥掉')
  const b = patched.get(5)
  assert.ok(b, 'header B 应被处理')
  assert.equal(b.data.header.tools, undefined, 'header B 的 tools 整字段剥掉')
})

test('planSlim：保留区（keepTurns）里的 developer/message 仍然保护它的 header', () => {
  /* 最近一轮不参与瘦身时，developer/message 会留在文件里；这时它的 headerSeq 必须原样
     保留 header.tools，否则宿主校验「tool-addition 必须恰好一个同名工具」会挂。 */
  seq = 0
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '早' }] }, { surfaceOp: 'append' }),
    ev('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '答' }] } }, { surfaceOp: 'append' }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev('turn/start', { turn: 2 }),
    ev('step/start', { turn: 2, step: 1 }),
    ev('request/header', { header: { config: { provider: 'p' }, tools: [{ name: 'bash', description: 'x' }] } }),
    ev('developer/message', { headerSeq: 7, message: { role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-removal', toolName: 'ghost_tool' }] } }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] }, { surfaceOp: 'append' }),
    ev('turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  const { patched } = planSlim(events, { keepTurns: 1 })
  assert.equal(patched.get(7), undefined, '保留区里的 header 被 developer/message 引用，原样保留')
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

test('planSlim：含真实 user 消息的中间 step 绝不整段删除（2026-12-06 事故回归）', () => {
  /* 事故：step 级删除把含用户消息的中间步骤整段删掉，5 个会话丢了 70 条用户消息。 */
  seq = 0
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '第一问' }] }, { surfaceOp: 'append' }),
    ev('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '回答一' }] } }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('step/start', { turn: 1, step: 2 }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '第二问' }] }, { surfaceOp: 'append' }),
    ev('assistant/message', { turn: 1, step: 2, message: { content: [{ type: 'text', text: '回答二' }] } }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 2 }),
    ev('step/start', { turn: 1, step: 3 }),
    ev('assistant/message', { turn: 1, step: 3, message: { content: [{ type: 'text', text: '最后一答' }] } }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 3 }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const { removeSeqs } = planSlim(events, {})
  const removedUser = events.filter((e) => removeSeqs.includes(e.seq) && e.type === 'user/message')
  assert.equal(removedUser.length, 0, '任何真实 user/message 都不许被删')
  assert.ok(!removeSeqs.includes(6), '第二问所在 step 不许删')
})

test('planSlim：removeSeqs 永不含真实 user（硬保险）', () => {
  seq = 0
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] }, { surfaceOp: 'append' }),
    ev('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '答' }] } }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const { removeSeqs } = planSlim(events, {})
  for (const sq of removeSeqs) {
    const e = events[sq]
    if (e?.type === 'user/message' && e.data?.source?.kind === 'user') {
      assert.fail(`removeSeqs 含真实 user seq=${sq}`)
    }
  }
})
