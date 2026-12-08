/**
 * dsh-adapter-compat/slim.js — 会话瘦身 v2（物理切除式，2026-12-01 用户拍板）
 *
 * 旧版（改正文保结构 + [内容已清除] 占位）被用户否掉：不要占位符、要直接删除重排。
 * 新版复用 true-delete.js 的 excise 引擎（与三插件真删除同一条链），删除集：
 *   ① 整条删：tool/call、tool/result、assistant/attempt、llm/retry*、注入 user
 *      （source.kind !== 'user'：dsh-session-kit-* 快照/通知、model-selection/notice、
 *      runtime-context 等）、model/selection、session/title-llm-request、
 *      agent/inbox/spliced、剥块后无正文的 assistant/message、引用失效的孤儿标题。
 *   ② 字段剥除：request/header 的 data.header.tools（工具目录快照——实测占会话体积
 *      73%，33KB/条）。事件本身保留：带 tool-addition 的 developer/message 硬性要求
 *      headerSeq 指向幸存的 request/header（verify 规则），删事件会级联不可解。
 *   ③ 剥块：assistant/message 的 content 只留**最后一个非空 text 块**——思考链中间
 *      夹杂的正文一律不要（用户 2026-12-01 拍板「只留最后的正文」）。
 * 保留：turn/step 结构、真实 user（kind=user）、最终回复、request/header（tools 已剥）。
 *
 * 实测（session-f72c608e，12266 行 35.7MB）：删 4417 条 + 剥 700 条 header →
 * 4.31MB（-87.9%），excise 0 conflicts，verify PASS。
 *
 * 落盘放行语义：**瘦身不得新增 verify problems**——老会话可能本来就带历史问题
 * （如插件自定义事件不在词汇表），基线有的问题瘦身不负责修，也不因它拒瘦。
 */
import { readSession, excise, verify } from './true-delete.js'

/** 整条删除的事件类型（记录性/可再生，正文零价值）。 */
export const SLIM_DEL_TYPES = new Set([
  'tool/call', 'tool/result',
  'assistant/attempt', 'llm/retry', 'llm/retry-started',
  'model/selection', 'session/title-llm-request',
  'agent/inbox/spliced',
  'request/context',
  /* 2026-12-06 用户点名「工具已更新 新增 63 个」也是注入残留：developer/message 是工具注册表
     变化声明（source.kind=tool-registry），UI 会渲染成一条「工具已更新」条目。删掉它不影响
     工具可用性（工具列表在 request/header.tools 里），反而让对话干净。 */
  'developer/message',
])

/** 注入判定：user/message 的 source.kind 凡不是 'user' 的都是机器注入（上下文注入/通知）。 */
export function isInjectUser(event) {
  return event?.type === 'user/message' && typeof event?.data?.source?.kind === 'string'
    && event.data.source.kind !== 'user'
}

/**
 * assistant/message 剥块（纯函数）：content 只留最后一个非空 text 块。
 * 返回 null = 没有可留正文（纯工具轮/纯思考轮）→ 调用方整条删；
 * 返回原引用 = 本来就是单个 text 块，无需剥。
 */
export function peelAssistant(event) {
  const c = event?.data?.message?.content
  if (!Array.isArray(c)) return event
  let last = -1
  for (let i = c.length - 1; i >= 0; i--) {
    const b = c[i]
    if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '') { last = i; break }
  }
  if (last === -1) return null
  if (c.length === 1 && last === 0) return event
  const out = structuredClone(event)
  out.data.message.content = [c[last]]
  return out
}

/**
 * system/message 受保护头剥小（纯函数）：content 只留第一块，source.sections 只留
 * contentIndex 0 的那条。
 *
 * 为什么连 sections 一起剥：UI 的「上下文注入」展示读的就是 message.source.sections
 * （每项 {name, order, state, contentIndex} 对应一个注入分节：harness:identity、
 * deployment:persona-prefix、长期记忆说明、工具说明…）。只清正文不清分节，界面上
 * 注入条目照样一条不少地列着——2026-12-02 用户点名的「注入上下文还是有残留」。
 */
export function peelSystemHead(event) {
  const msg = event?.data?.message
  if (!msg || typeof msg !== 'object') return event
  const blocks = Array.isArray(msg.content) ? msg.content : null
  const sections = Array.isArray(msg.source?.sections) ? msg.source.sections : null
  const needContent = blocks !== null && blocks.length > 1
  const needSections = sections !== null && sections.length > 1
  if (!needContent && !needSections) return event
  const out = structuredClone(event)
  if (needContent) {
    /* 2026-12-05 修复：不能无条件只留 blocks[0]。system/message 的 source.sections
       用 contentIndex 指向具体块，宿主校验要求 contentIndex < content.length
       （assertSystemSectionMetadata：越界即「invalid system section attribution」）。
       实测 bec674d2 seq391：源 2 块 + contentIndex 1（合法），剥成 1 块后越界 → corrupt。
       正解：sections 引用了哪些块就留哪些块（按 contentIndex 升序去重），
       再把 sections 的 contentIndex 重映射到新下标。 */
    const keepIdx = new Set([0])
    if (sections !== null) {
      for (const s of sections) {
        /* contentIndex 与 noticeIndex 引用的块都必须保留——宿主 assertSystemSectionMetadata
           会展开 noticeIndex 同样校验 0≤i<content.length（2026-12-05 bec674d2 seq6965：
           源 4 块、noticeIndex:[2] 指向「The following replaces…」块，只按 contentIndex
           保留把块 2 删掉 → noticeIndex 悬空 → invalid system section attribution）。 */
        if (Number.isSafeInteger(s?.contentIndex) && s.contentIndex >= 0 && s.contentIndex < blocks.length) keepIdx.add(s.contentIndex)
        if (Array.isArray(s?.noticeIndex)) {
          for (const ni of s.noticeIndex) {
            if (Number.isSafeInteger(ni) && ni >= 0 && ni < blocks.length) keepIdx.add(ni)
          }
        }
      }
    }
    const sorted = [...keepIdx].sort((a, b) => a - b)
    out.data.message.content = sorted.map((i) => blocks[i])
    if (sections !== null) {
      const remap = new Map(sorted.map((orig, next) => [orig, next]))
      out.data.message.source.sections = sections
        .map((s) => {
          const next = Number.isSafeInteger(s?.contentIndex) ? remap.get(s.contentIndex) : undefined
          if (next === undefined) return null
          const copy = { ...s, contentIndex: next }
          if (Array.isArray(s.noticeIndex)) {
            const ni = s.noticeIndex.map((x) => (Number.isSafeInteger(x) ? remap.get(x) : undefined)).filter((x) => x !== undefined)
            if (ni.length > 0) copy.noticeIndex = ni
            else delete copy.noticeIndex
          }
          return copy
        })
        .filter(Boolean)
    }
    return out
  }
  if (needSections) out.data.message.source.sections = sections.filter((s) => s?.contentIndex === 0)
  return out
}

/**
 * 构造瘦身计划（纯函数，不改入参）。
 * @param {object[]} events 原事件数组
 * @param {{keepTurns?: number}} [options]
 *   keepTurns：最近 N 个 turn 完整保留（事件不删不剥）。0/缺省 = 全部参与瘦身。
 * @returns {{removeSeqs:number[], patched:Map<number,object>, keptFromSeq:number|null,
 *            plan:{deleted:number, peeledHeaders:number, peeledAssistants:number}}}
 */
export function planSlim(events, options = {}) {
  const keepTurns = Number.isFinite(options.keepTurns) && options.keepTurns > 0 ? Math.floor(options.keepTurns) : 0
  /* 保留边界：最近 keepTurns 个 turn 的起始 seq。
     总轮数 ≤ keepTurns 时 keptFromSeq=0（整个文件都在保留区）。 */
  let keptFromSeq = null
  if (keepTurns > 0) {
    const starts = events.filter((e) => e?.type === 'turn/start').map((e) => e.seq)
    keptFromSeq = starts.length > keepTurns ? starts[starts.length - keepTurns] : 0
  }
  /* 保留区语义（2026-12-03 用户怒令「所有的注入上下文都没被清掉」后收紧）：
     旧版把保留区整轮原封不动——keepTurns=10 时最近 10 轮的注入、header 工具目录、
     工具链全被豁免，用户看到的就是这些（31 条 header/23 条注入大头在保留区）。
     新语义：keepTurns 只豁免「对话正文」——真实 user、assistant 原文（含思考块，
     这是保留区唯一剩余价值）、结构事件；注入/工具链/header/system 注入分节
     照常删除与剥除，无论 keepTurns 多少。 */
  const inKeepZone = (e) => keptFromSeq !== null && e.seq >= keptFromSeq

  const removeSeqs = []
  const patched = new Map()
  let deleted = 0, peeledHeaders = 0, peeledAssistants = 0, peeledSysHeads = 0

  /* 第三遍（前置）：按 turn 收集 assistant/message，确定「每轮必须保留的那条」。
     2026-12-04 用户实测：纯工具轮（assistant 只有 reasoning+tool-call、无 text）全被删后，
     该轮只剩 user 没有 assistant 响应 → 会话看起来「只有自己发的消息」，新消息发不出去。
     宿主本身就有 content:[] 的 assistant/message 形态（实测大会话 90 条先例），
     所以无正文轮保留最后一条、content 剥成 [] 即可当响应锚点。 */
  const assistantsByTurn = new Map() // turn -> [seq...]（只收 data.turn 是整数的）
  for (const e of events) {
    if (e?.type !== 'assistant/message') continue
    const t = e.data?.turn
    if (!Number.isSafeInteger(t)) continue
    if (!assistantsByTurn.has(t)) assistantsByTurn.set(t, [])
    assistantsByTurn.get(t).push(e.seq)
  }
  const keptAnchorSeq = new Set() // 必须无条件保留的 assistant/message
  /* 2026-12-06 用户要求「一轮里只要最后那段总结，中间的正文不要」——
     **不能只撕 assistant 的 text**：每条中间 assistant 都带着 tool-call 宣告，
     撕一半会让 tool/call、tool/result 变成悬空链（实测 25 个会话 step/end:openTools）。
     正确做法与 delete-turn 删整轮同理：把中间的 step 整段删掉（step/start..step/end
     连同其中的 assistant / tool/call / tool/result 一起走），轮内 step 由 excise 重编号。 */
  const stepRanges = []
  {
    let cur = null
    for (const e of events) {
      if (e?.type === 'step/start') cur = { turn: e.data?.turn, step: e.data?.step, start: e.seq }
      if (e?.type === 'step/end' && cur) { cur.end = e.seq; stepRanges.push(cur); cur = null }
    }
  }
  /* 含真实 user 消息的 step **绝对不许整段删**：用户自己发的话不是「中间叙述」。
     2026-12-06 事故：step 级删除把含 user 的中间步骤整段删掉，5 个会话丢了 70 条用户消息。
     这里先标出禁区，dropStepSeqs 计算时跳过。 */
  const stepHasRealUser = new Set() // step 起始 seq -> 是否含真实 user
  const userStepRanges = [] // 含真实 user 的 step 区间（这些步不删，但里面 assistant 正文要清）
  const keeperStepByTurn = new Map() // turn -> 保留的 step range
  for (const sr of stepRanges) {
    /* 先扫一遍：该 step 里有没有真实 user 消息（kind=user 且正文非空） */
    let hasRealUser = false
    for (let s = sr.start; s <= sr.end; s++) {
      const ev0 = events[s]
      if (ev0?.type !== 'user/message') continue
      if (String(ev0.data?.source?.kind ?? '') !== 'user') continue
      const c0 = ev0.data?.content
      if (Array.isArray(c0) && c0.some((b) => b?.type === 'text' && String(b.text ?? '').trim() !== '')) { hasRealUser = true; break }
    }
    if (hasRealUser) stepHasRealUser.add(sr.start)
    if (hasRealUser) userStepRanges.push({ start: sr.start, end: sr.end })
    if (!Number.isSafeInteger(sr.turn)) continue
    let hasText = false
    for (let s = sr.start; s <= sr.end; s++) {
      const ev = events[s]
      if (ev?.type !== 'assistant/message') continue
      const c = ev.data?.message?.content
      if (Array.isArray(c) && c.some((b) => b?.type === 'text' && String(b.text ?? '').trim() !== '')) { hasText = true; break }
    }
    if (hasText) keeperStepByTurn.set(sr.turn, sr) // 后出现的覆盖 → 天然取最后一个含正文的 step
  }
  /* 受保护系统头（表层第一个 system/message，宿主 protectedHead 硬要求）所在的 step 绝不删：
     删掉它 → no-system-head 拒载。2026-12-06 全库实测 15 例。 */
  let firstSystemSeq = null
  for (const e of events) { if (e?.type === 'system/message') { firstSystemSeq = e.seq; break } }
  const dropStepSeqs = new Set()
  for (const sr of stepRanges) {
    if (stepHasRealUser.has(sr.start)) continue // 含用户消息的 step 永删不得
    const keeper = Number.isSafeInteger(sr.turn) ? keeperStepByTurn.get(sr.turn) : undefined
    if (!keeper || keeper === sr) continue
    /* 含受保护系统头的 step：**只留 system/message 与 step 包裹**，其余事件照删——
       整段跳过会让该步的正文留下（实测 79 轮里漏 1 轮）。 */
    if (firstSystemSeq !== null && firstSystemSeq >= sr.start && firstSystemSeq <= sr.end) {
      for (let s = sr.start; s <= sr.end; s++) {
        if (s === firstSystemSeq) continue
        const ev2 = events[s]
        if (ev2?.type === 'step/start' || ev2?.type === 'step/end') continue
        dropStepSeqs.add(s)
      }
      continue
    }
    for (let s = sr.start; s <= sr.end; s++) dropStepSeqs.add(s)
  }
  for (const [, seqs] of assistantsByTurn) {
    const last = seqs[seqs.length - 1]
    const hasText = (seq) => {
      const e = events[seq]
      const c = e?.data?.message?.content
      return Array.isArray(c) && c.some((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '')
    }
    /* 该轮没有任何一条 assistant 带正文 → 最后一条必须留（剥成空骨架） */
    if (!seqs.some(hasText)) keptAnchorSeq.add(last)
  }

  /* 第三遍（前置）：收集「被压缩摘要遮蔽的表层节点」——这些事件只许剥内容、不许删事件。
     2026-12-05 全库验收实锤（43816372/ba5abcb5）：compaction/summary 的 shadowedSeqs
     必须恰好构成当前 surface 上的一段连续 span（宿主 verify 硬规则）。删掉其中任一
     表层节点，这段 span 就断 → verify 报「shadowedSeqs 与当前表层区间不一致」。
     这些节点本来就被摘要遮蔽、模型看不到，删它们只省文件体积；保护它们换绝对安全。
     进一步（实测保护单个节点仍会因表层整体收缩而断）：**只要有压缩摘要，就整体不删事件**，
     只做剥块瘦身——surface 完全不动，span 恒成立。 */
  const hasCompaction = events.some((e) => e?.type === 'compaction/summary' || e?.type === 'compaction/prune')
  const protectedByCompaction = new Set()
  for (const e of events) {
    if (e?.type !== 'compaction/summary' && e?.type !== 'compaction/prune') continue
    const sh = e.data?.shadowedSeqs
    if (Array.isArray(sh)) for (const seq of sh) if (Number.isSafeInteger(seq)) protectedByCompaction.add(seq)
  }

  /* 第三遍（前置）：扫描 developer/message 的工具增删声明所引用的 header。
     宿主校验（2026-12-03 实锤，app.asar 规则）：带 tool-addition 的 developer/message，
     其 data.headerSeq 指向的 request/header 必须仍含有**恰好一个**同名工具——
     剥 header.tools 时把声明引用的工具剥光 = stored log is corrupt（session-73d1e659 事故）。
     tool-removal 的语义宿主侧未知（可能有「不得存在」之类校验），无法从错误文案穷举，
     所以统一保守：凡被 headerSeq 引用的 header 一律整条不剥。 */
  const headerReferenced = new Set()
  for (const e of events) {
    if (e?.type !== 'developer/message') continue
    /* developer/message 本身在 SLIM_DEL_TYPES 里会被删；只有保留区里的才需要保护它声明的 header。 */
    if (!inKeepZone(e)) continue
    const hs = e.data?.headerSeq
    if (Number.isSafeInteger(hs)) headerReferenced.add(hs)
  }

  /* 第一遍：标出将被删的注入 user seq（供标题引用预判）。
     注入在任何轮（含保留区）都删——2026-12-03 用户令「所有的注入上下文都要清掉」。 */
  const doomedUsers = new Set()
  for (const e of events) if (isInjectUser(e)) doomedUsers.add(e.seq)

  /* 第二遍：找出表层第一条 system/message（受保护系统头）。
     它是模型可见的最大一块上下文注入（系统提示 + 记忆说明 + 工具说明，实测 12.8KB/条），
     但不能整条删：宿主门禁 protectedHead 只认「表层第一个 system/message」，删掉即
     no-system-head 拒载（SK exciseGate 实测 PASS→FAIL）。所以保留它、把 content 剥成
     最小头；其余每轮重发的注入快照整条删。受保护头判定不受保留区影响。 */
  const surfaceTypes = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
  let sysHeadSeq = null
  for (const e of events) {
    if (e?.type === 'system/message') { sysHeadSeq = e.seq; break }
    if (surfaceTypes.has(e?.type)) break // 表层已被非 system 事件占位 → 后面不可能再是受保护头
  }

  for (const e of events) {
    /* 中间 step 整段删除（见上方 keeperStepByTurn 说明） */
    if (dropStepSeqs.has(e.seq)) {
      if (e?.type !== 'step/start' && e?.type !== 'step/end') deleted += 1
      removeSeqs.push(e.seq)
      continue
    }
    const t = e?.type
    /* 被压缩摘要遮蔽的节点：只剥内容、绝不删事件（保 compaction span 连续，见上方注释）。 */
    if (protectedByCompaction.has(e.seq)) {
      if (t === 'request/header') {
        const tools = e?.data?.header?.tools
        if (Array.isArray(tools) && tools.length > 0 && !headerReferenced.has(e.seq)) {
          const out = structuredClone(e)
          delete out.data.header.tools
          /* 宿主要求 adapterDefaults 的键必须存在于 config（表示「取适配器默认值」）。剥掉 tools 后
             必须同步清 adapterDefaults.tools，否则该 header 变 invalid adapterDefaults
             （2026-12-05 实锤：4c9ad3cf seq7435 只清 config.reasoningEffort、漏清 adapterDefaults → corrupt）。 */
          if (out.data.header.adapterDefaults && Object.hasOwn(out.data.header.adapterDefaults, 'tools')) delete out.data.header.adapterDefaults.tools
          patched.set(e.seq, out)
          peeledHeaders += 1
        }
      } else if (t === 'assistant/message') {
        const p = peelAssistant(e)
        if (p !== null && p !== e) { patched.set(e.seq, p); peeledAssistants += 1 }
      }
      continue
    }
    /* system/message 与 request/header 在保留区也处理（注入分节/工具目录照剥）。 */
    if (t === 'system/message') {
      if (e.seq === sysHeadSeq) {
        const peeled = peelSystemHead(e)
        if (peeled !== e) { patched.set(e.seq, peeled); peeledSysHeads += 1 }
      } else {
        removeSeqs.push(e.seq); deleted += 1
      }
      continue
    }
    if (t === 'request/header') {
      const tools = e?.data?.header?.tools
      if (Array.isArray(tools) && tools.length > 0) {
        /* 被 headerSeq 引用的 header 整条不剥（2026-12-03 c38b4e8→本版再收紧）：
           宿主对 tool-addition 校验「恰好一个同名工具」，对 tool-removal 可能还有
           「不得存在」之类的语义无法从错误文案穷举——原文本来就合法，被引用的
           header 保持原文最稳。未被引用的照旧 delete tools（体积大头）。 */
        if (headerReferenced.has(e.seq)) continue
        const out = structuredClone(e)
        delete out.data.header.tools
        /* 宿主要求 adapterDefaults 的键必须存在于 config（表示「取适配器默认值」）。剥掉 tools 后
           必须同步清 adapterDefaults.tools，否则该 header 变 invalid adapterDefaults
           （2026-12-05 实锤：4c9ad3cf seq7435 只清 config.reasoningEffort、漏清 adapterDefaults → corrupt）。 */
        if (out.data.header.adapterDefaults && Object.hasOwn(out.data.header.adapterDefaults, 'tools')) delete out.data.header.adapterDefaults.tools
        patched.set(e.seq, out)
        peeledHeaders += 1
      }
      continue
    }
    /* 保留区豁免（keepTurns 语义，2026-12-03 收紧后只豁免「对话正文」）：
       真实 user 保留、assistant 原文保留（含思考块，保留区唯一剩余价值）。
       注入/工具链/记录事件在保留区照删（上面已处理的不在此列）。 */
    if (inKeepZone(e)) {
      if (t === 'user/message' && e.data?.source?.kind === 'user') continue
      if (t === 'assistant/message') continue
      if (isInjectUser(e) || SLIM_DEL_TYPES.has(t)) { removeSeqs.push(e.seq); deleted += 1 }
      continue
    }
    /* 孤儿标题：**只有引用了 user 消息（refs 非空）**、且这些 user 将全部失效时才算孤儿。
       空 refs 是「用户手动命名」形态（kind=user + messageSeqs:[]，宿主 §session/title
       校验里两者必须同时成立），不是孤儿——2026-12-04 事故：旧判定对空 refs 也
       `!refs.some(...)` = true → 手动标题全被删，四个大会话标题集体丢失。 */
    if (t === 'session/title' && e.data?.source?.kind === 'user') {
      const refs = Array.isArray(e.data?.messageSeqs) ? e.data.messageSeqs : []
      if (refs.length > 0 && !refs.some((s) => !doomedUsers.has(s))) { removeSeqs.push(e.seq); deleted += 1; continue }
    }
    if (SLIM_DEL_TYPES.has(t) || isInjectUser(e)) { removeSeqs.push(e.seq); deleted += 1; continue }
    if (t === 'assistant/message') {
      /* 含真实 user 的 step：不删（保用户消息），但其中的 assistant 正文要清——
         否则「中间正文消失」在这类步上失效（实测 42 轮残留）。只清 text 内容，
         保留块结构与 reasoning/tool-call，避免破坏工具链。 */
      {
        const inUserStep = userStepRanges.some((rg) => e.seq >= rg.start && e.seq <= rg.end)
        if (inUserStep) {
          const turn0 = e.data?.turn
          const keeperStep0 = Number.isSafeInteger(turn0) ? keeperStepByTurn.get(turn0) : undefined
          const isKeeper0 = keeperStep0 ? (e.seq >= keeperStep0.start && e.seq <= keeperStep0.end) : false
          if (keeperStep0 !== undefined && !isKeeper0) {
            const cc0 = e.data?.message?.content
            if (Array.isArray(cc0) && cc0.some((b) => b?.type === 'text' && String(b.text ?? '').trim() !== '')) {
              const out0 = structuredClone(e)
              /* 关键（2026-12-07 实锤 session-2dab85de seq95）：tool/call 事件在 SLIM_DEL_TYPES 里
                 会被删除，而 assistant 的 tool-call **块**若留着，就变成「宣告了工具但没执行」
                 → 宿主 gate 报 step/end:openTools。所以这里必须把 text 与 tool-call 块一并去掉，
                 只留 reasoning（纯思考块宿主不校验配对）。 */
              /* 2026-12-08 实锤（session-3aa67783 残留 4 条纯思维链）：这里此前只过滤
                 text 与 tool-call，**漏了 reasoning** → 含 user 的 step 里留下成片思维链
                 （38514 字/26752 字都有）。思维链一律剥掉。 */
              out0.data.message.content = cc0.filter((b) => b?.type !== 'text' && b?.type !== 'tool-call' && b?.type !== 'reasoning')
              if (out0.data.stream !== undefined) out0.data.stream = []
              patched.set(e.seq, out0)
              peeledAssistants += 1
              continue
            }
          }
        }
      }
      const p = peelAssistant(e)
      /* 空骨架锚点（2026-12-04）：该轮没有任何带正文的 assistant 时，最后一条必须保留，
         否则轮里只剩 user 没有响应 → 会话「只有自己发的消息」，新消息发不出去。
         保留形态与宿主自产的 content:[] assistant 一致（实测大会话 90 条先例），
         同时清空 stream（chunk 记录是大头）。 */
      if (p === null && keptAnchorSeq.has(e.seq)) {
        const out = structuredClone(e)
        out.data.message.content = []
        if (out.data.stream !== undefined) out.data.stream = []
        patched.set(e.seq, out)
        peeledAssistants += 1
        continue
      }
      if (p === null) { removeSeqs.push(e.seq); deleted += 1 }
      else if (p !== e) { patched.set(e.seq, p); peeledAssistants += 1 }
    }
  }
  /* 含压缩摘要的会话：surface 一个事件都不能删（否则 summary 的连续 span 断裂），
     assistant/message 也不能剥块（tool-call 宣告必须与 tool/call 事件一一对应，
     剥掉宣告块会 call-noadv）——只允许剥 request/header.tools 和 system 注入分节。 */
  if (hasCompaction && removeSeqs.length > 0) {
    for (const s of removeSeqs) {
      const e = events.find((x) => x.seq === s)
      if (e?.type === 'request/header' && !headerReferenced.has(e.seq)) {
        const tools = e?.data?.header?.tools
        if (Array.isArray(tools) && tools.length > 0) {
          const out = structuredClone(e)
          delete out.data.header.tools
          /* 宿主要求 adapterDefaults 的键必须存在于 config（表示「取适配器默认值」）。剥掉 tools 后
             必须同步清 adapterDefaults.tools，否则该 header 变 invalid adapterDefaults
             （2026-12-05 实锤：4c9ad3cf seq7435 只清 config.reasoningEffort、漏清 adapterDefaults → corrupt）。 */
          if (out.data.header.adapterDefaults && Object.hasOwn(out.data.header.adapterDefaults, 'tools')) delete out.data.header.adapterDefaults.tools
          patched.set(e.seq, out)
          peeledHeaders += 1
        }
      } else if (e?.type === 'system/message') {
        const p = peelSystemHead(e)
        if (p && p !== e) { patched.set(e.seq, p); peeledSysHeads += 1 }
      }
    }
    removeSeqs.length = 0
    deleted = 0
  }
  /* 撤销 assistant 剥块：保留 tool/call 事件时，其宣告块必须原样留在 assistant 里
     （否则 tool/call 无宣告 → call-noadv）。主循环可能已把剥块塞进 patched，这里回滚。 */
  if (hasCompaction) {
    for (const k of [...patched.keys()]) {
      if (patched.get(k)?.type === 'assistant/message') { patched.delete(k); peeledAssistants = Math.max(0, peeledAssistants - 1) }
    }
  }
  /* 最后一道硬保险（2026-12-06 事故后加）：removeSeqs 里绝不允许出现真实 user/message。
     任何逻辑分支漏判都在这里兜住——宁可不瘦，也不能删用户的话。 */
  const userGuard = removeSeqs.filter((sq) => {
    const ev = events[sq]
    if (ev?.type !== 'user/message') return false
    if (String(ev.data?.source?.kind ?? '') !== 'user') return false
    return true
  })
  if (userGuard.length > 0) {
    const drop = new Set(userGuard)
    for (let i = removeSeqs.length - 1; i >= 0; i--) if (drop.has(removeSeqs[i])) removeSeqs.splice(i, 1)
  }
  return { removeSeqs, patched, keptFromSeq, plan: { deleted, peeledHeaders, peeledAssistants, peeledSysHeads }, hasCompaction }
}

/**
 * 瘦身整个会话（纯读算，不碰盘；落盘由调用方走备份/活体手术路径）。
 * @param {string} file
 * @param {{keepTurns?: number}} [options]
 * @returns {{ok, problems, baselineProblems, before, after, saved, events, header, slimmed,
 *            removed, conflicts, keptTurns}}
 *   ok = 瘦身**未新增** verify problems（基线自带问题不背锅）。
 */
/**
 * 轮内 step 重编号（2026-12-06）：删掉中间的 step 后，剩下来的 step 编号会从 2、3 起，
 * 而宿主门禁要求每轮 step 从 1 连续（step/start@N 报错）。这里按出现顺序重排 1..n，
 * 并把该 step 内所有带 data.step 的事件一起改（与 delete-turn 的轮内重编号同款）。
 */
export function renumberTurnSteps(rows) {
  const stepMap = new Map()
  let next = 1
  for (const e of rows) {
    if (e?.type === 'turn/start') { stepMap.clear(); next = 1; continue }
    if (e?.type === 'turn/end') { stepMap.clear(); continue }
    if (e?.type === 'step/start') {
      const old = e.data?.step
      if (Number.isSafeInteger(old)) stepMap.set(old, next)
      e.data.step = next
      next += 1
      continue
    }
    if (Number.isSafeInteger(e?.data?.step) && stepMap.has(e.data.step)) {
      e.data.step = stepMap.get(e.data.step)
    }
  }
  return rows
}

export function slimSession(file, options = {}) {
  const keepTurns = Number.isFinite(options.keepTurns) && options.keepTurns > 0 ? Math.floor(options.keepTurns) : 0
  const { header, events } = readSession(file)
  const before = JSON.stringify(events).length

  const baseline = verify(header, events, { id: header.id })
  const baselineProblems = baseline.problems ?? []

  const { removeSeqs, patched, plan, keptFromSeq } = planSlim(events, { keepTurns })
  if (removeSeqs.length === 0 && patched.size === 0) {
    return { ok: true, problems: baselineProblems, baselineProblems, before, after: before, saved: 0, events: events.length, header, slimmed: events, removed: [], conflicts: [], keptTurns: keepTurns, keptFromSeq, untouched: true, plan }
  }
  const prepped = events.map((e) => patched.get(e.seq) ?? e)
  const r = excise(header, prepped, removeSeqs, {})
  /* 中间 step 被整段删除后，剩下的 step 编号会断层 → 按出现顺序重排 1..n */
  try { renumberTurnSteps(r.events) } catch { /* 重编号失败交给 verify 拦 */ }
  const after = JSON.stringify(r.events).length
  const v = verify(r.header, r.events, { id: header.id })
  const problems = v.problems ?? []
  /* 放行判定（2026-12-01 实测定稿）：**归一化（抹数字）后的问题种类不新增** 即放行。
     ① 不能逐条比文本：重排后 seq 变了，同一种问题的行号全变，逐条比会把基线问题误判成新增。
     ② 老会话普遍自带历史问题（插件自定义事件不在词汇表等），宿主本就能容忍，瘦身不背锅也不负责修；
        实测两个问题会话（97c20671/1184cd25）瘦身后「新增问题种类=0」。
     ③ excise 的载体自愈（replace-carrier-orphaned/narrowed 等 conflicts）是设计内保守动作，只透出不阻断。 */
  const norm = (p) => String(p).replace(/\d+/g, '#')
  const baselineKinds = new Set(baselineProblems.map(norm))
  const newProblems = problems.filter((p) => !baselineKinds.has(norm(p)))
  return {
    ok: newProblems.length === 0,
    problems: newProblems,
    baselineProblems,
    before,
    after,
    saved: before - after,
    events: r.events.length,
    header: r.header,
    slimmed: r.events,
    removed: r.report.removed?.seqs ?? removeSeqs,
    conflicts: r.report.conflicts ?? [],
    keptTurns: keepTurns,
    keptFromSeq,
    plan,
  }
}
