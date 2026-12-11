// Test-only stateful request policy; the SDK remains responsible for continuation validation.
import { installTsResolve, loadTsModule } from './dom-env.mjs'

installTsResolve()
const { mapStatelessRoundRequest } = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundMapping.ts')

export const deltaItemsOf = (assembled) => assembled.segments.input.map(({ role, content }) => ({ role, content }))

export const mapRoundRequest = (input) => {
  const notes = []
  const lineage = input.lineage ?? 'continue'
  if (input.lineage === undefined) {
    notes.push({
      code: 'lineage-not-expressed',
      detail:
        'ChatRoundRequest 不含 lineage 信息（ChatContext 只有 history/question/prefix），按 continue 处理；' +
        '是否真的连续由调用方负责，缺省不发增量。',
    })
  }

  const { store: _store, ...full } = mapStatelessRoundRequest(input)
  const { instructions, input: items } = full

  const semantics = {
    model: input.model,
    ...(instructions === undefined ? {} : { instructions }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
  }

  // ── 增量资格：任一保守条件成立就不发 delta，由 prepare 走 full（empty-delta） ──────
  let incremental = lineage === 'continue' && input.allowIncremental === true
  if (input.request.context.prefix !== undefined) {
    incremental = false
    notes.push({
      code: 'prefix-forces-full',
      detail: '续写（context.prefix 存在）改写了历史尾部，续接点无法与旧链对齐。',
    })
  }
  if (input.request.switches.thinking === true) {
    incremental = false
    notes.push({
      code: 'thinking-forces-full',
      detail:
        'thinking 开关改变请求体，但 RequestSemantics 只指纹 model/instructions/tools，表达不了这个差异。',
    })
  }
  if (input.request.switches.search === true) {
    incremental = false
    notes.push({
      code: 'search-forces-full',
      detail: 'search 开关改变渠道语义（工具声明之外的字段），同上不进 RequestSemantics。',
    })
  }
  if (lineage !== 'continue') {
    incremental = false
  }

  const delta = incremental ? deltaItemsOf(input.assembled) : []
  if (delta.length > 0 && delta.length > items.length) {
    // 构造上不可能发生；真发生就是装配与映射脱节，宁可退全量也不发一个非法后缀
    notes.push({ code: 'delta-dropped', detail: 'delta 不是 input 的后缀，已退回全量。' })
  }
  const safeDelta = delta.length > 0 && delta.length <= items.length ? delta : []

  return {
    round: {
      key: input.key,
      full,
      delta: safeDelta,
      semantics,
      lineage,
      ...(input.now === undefined ? {} : { now: input.now }),
    },
    notes,
  }
}
