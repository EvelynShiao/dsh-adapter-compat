// 消息序列规范化（2026-12-04）：任何删除/瘦身插件造成的「有问无答」都能在发送层兜住
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeMessageSequence, hasSubstantiveContent } from '../egress.js'

test('hasSubstantiveContent：空 text/空数组算无内容；工具块/图片算有', () => {
  assert.equal(hasSubstantiveContent({ role: 'assistant', content: '' }), false)
  assert.equal(hasSubstantiveContent({ role: 'assistant', content: [] }), false)
  assert.equal(hasSubstantiveContent({ role: 'assistant', content: [{ type: 'text', text: '  ' }] }), false)
  assert.equal(hasSubstantiveContent({ role: 'assistant', content: 'x' }), true)
  assert.equal(hasSubstantiveContent({ role: 'assistant', content: [{ type: 'text', text: 'x' }] }), true)
  assert.equal(hasSubstantiveContent({ role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'n', arguments: '{}' }] }), true)
  assert.equal(hasSubstantiveContent({ role: 'user', content: [{ type: 'file', receiptId: 'r' }] }), true)
})

test('连续 user 合并：内容一块不丢（瘦身/删除留下「有问无答」的主因）', () => {
  const input = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '第一问' },
    { role: 'user', content: [{ type: 'text', text: '第二问' }] },
    { role: 'user', content: '第三问' },
    { role: 'assistant', content: '答' },
  ]
  const r = normalizeMessageSequence(input)
  assert.equal(r.merged, 2)
  const users = r.messages.filter((m) => m.role === 'user')
  assert.equal(users.length, 1, '三条连续 user 合成一条')
  assert.deepEqual(users[0].content.map((b) => b.text), ['第一问', '第二问', '第三问'], '一个字都不丢')
  assert.equal(r.messages.at(-1).role, 'assistant')
})

test('空 assistant 丢弃，带 tool-call 的 assistant 保留', () => {
  const input = [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: [] },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
    { role: 'tool', content: 'result' },
  ]
  const r = normalizeMessageSequence(input)
  assert.equal(r.dropped, 1, '只丢空的那条')
  assert.equal(r.messages.filter((m) => m.role === 'assistant').length, 1, '带工具的保留')
})

test('末尾空 assistant 丢弃（严格 provider 常拒），末尾 user 保留', () => {
  const r1 = normalizeMessageSequence([{ role: 'user', content: 'q' }, { role: 'assistant', content: '' }])
  assert.equal(r1.messages.at(-1).role, 'user', '末尾空 assistant 被丢')
  const r2 = normalizeMessageSequence([{ role: 'user', content: 'q' }])
  assert.equal(r2.messages.at(-1).role, 'user', '末尾 user 保持（模型就该回答它）')
})

test('空骨架产物（旧策略）经规范化后与无骨架产物等价', () => {
  /* 两种历史产物：有空骨架 / 直接删掉空 assistant —— 规范化后序列必须一致 */
  const withSkeleton = [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: [] },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'a2' },
  ]
  const withoutSkeleton = [
    { role: 'user', content: 'q1' },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'a2' },
  ]
  const a = normalizeMessageSequence(withSkeleton).messages
  const b = normalizeMessageSequence(withoutSkeleton).messages
  assert.deepEqual(a.map((m) => m.role), b.map((m) => m.role), '角色序列一致')
  assert.equal(a.filter((m) => m.role === 'user').length, 1, '两条提问都合并进一条')
})

test('纯函数：不改入参', () => {
  const input = [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }]
  const snapshot = JSON.stringify(input)
  normalizeMessageSequence(input)
  assert.equal(JSON.stringify(input), snapshot)
})

test('fail-open：非数组/异常结构原样返回', () => {
  assert.deepEqual(normalizeMessageSequence(null).messages, null)
  const weird = [{ role: 'user', content: { notBlocks: true } }, { role: 'assistant' }]
  const r = normalizeMessageSequence(weird)
  assert.ok(Array.isArray(r.messages), '不抛错')
})

test('无变化时返回原数组引用（不制造无谓副本）', () => {
  const input = [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }]
  const r = normalizeMessageSequence(input)
  assert.equal(r.changed, false)
  assert.equal(r.messages, input, '未改动应返回原引用')
})