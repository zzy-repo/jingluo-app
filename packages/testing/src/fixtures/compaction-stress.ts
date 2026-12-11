/**
 * 长会话**压测夹具**（C4 / 方案 §七 C4「1,000 条消息 / 50 万中文字符」）。
 *
 * ## 为什么它现在住在 `packages/testing`（M2 切片从生产树搬过来）
 *
 * 它原来叫 `apps/mobile/src/presentation/chat/compactionStressFixture.ts` —— 279 行、零业务 import、
 * 只被单测使用的压测夹具，却和「用户会看到的那个聊天 ViewModel」摆在同一棵生产源码树里：
 * 打包器不区分「生产入口有没有引用」，夹具就在产物的可达图边缘；读代码的人也会以为屏幕层需要用它。
 * 所以它搬到本包 `src/fixtures/`，与 `src/fakes/` 同一条口径：只允许 `tests/**` 引用 ——
 * 生产代码一 import 就命中 `MONO-NO-FAKE-IN-PROD`（该规则按包名匹配 `@jingluo/testing(/|$)`，不看文件名）。
 *
 * 依赖口径：**零 import**。本包允许 import `@jingluo/contracts/context`，但这份夹具连契约都不需要 ——
 * 它产出的是「1000 条纯中文消息」这种与业务无关的字节，任何业务类型混进来都会让夹具跟着契约漂移。
 *
 * 用法（单测里）：`import { buildStressSession } from '@jingluo/testing/fixtures/compaction-stress'`
 *
 * ## 为什么夹具要进仓库、还要可复现
 *C1（窗口/四段组装 + 前缀字节不变性）与 C3（后端压缩适配器）
 * 的压测断言必须跑在**同一份**输入上，否则「上次 45/50 轮前缀一致、这次 43/50」无从判断是代码退化
 * 还是夹具变了。所以：
 *   · 固定种子 `STRESS_FIXTURE_SEED`，PRNG 是自带的 mulberry32（不用 `Math.random`）；
 *   · 每条消息**恰好 500 个中文字符** × 1000 条 = 500,000 —— 整除关系写死在常量里，用例直接核对；
 *   · 文本只用中日韩统一表意文字（`U+4E00–U+9FFF`），不含数字/英文/标点，
 *     所以「50 万**中文字符**」是字面意义上的真（不是等价字符数或字节数）；
 *   · `digest` 是整份会话的 64 位指纹（两条 FNV-1a 32 位车道拼成），同种子必须同指纹；
 *   · 全部 result 冻结（`Object.freeze`），谁也不许在断言里顺手改夹具来「修绿」。
 *
 * 形态对齐 `contextBudget` 的「一轮 = 提问 + 回答」：1000 条 = 500 轮，`turns` 直接给出配对，
 * C1 的 `selectRoundWindow()` / C3 的切片二分可以直接用。
 *
 * 纪律：纯函数 + 常量，只用 `Math.imul`（跨引擎确定性），不 import 任何东西。
 */

/** 默认种子：固定值（2026-11-30，C4 切片落地日），改它就意味着旧基线全部失效 */
export const STRESS_FIXTURE_SEED = 20261130
/** 消息条数（方案 §七 C4 原文：1,000 条消息） */
export const STRESS_FIXTURE_MESSAGE_COUNT = 1000
/** 目标总字符数（方案 §七 C4 原文：50 万中文字符） */
export const STRESS_FIXTURE_TOTAL_CHARS = 500000
/** 每条消息的字符数：50 万 ÷ 1000，整除，不留零头 */
export const STRESS_FIXTURE_CHARS_PER_MESSAGE = STRESS_FIXTURE_TOTAL_CHARS / STRESS_FIXTURE_MESSAGE_COUNT

export type StressFixtureRole = 'user' | 'assistant'

export interface StressFixtureMessage {
  readonly id: string
  readonly role: StressFixtureRole
  /** 恰好 500 个中文字符 */
  readonly text: string
  readonly charCount: number
}

/** 一轮 = 提问 + 回答（与 `contextBudget` 的成对裁剪口径一致） */
export interface StressFixtureTurn {
  readonly index: number
  readonly userMessageId: string
  readonly assistantMessageId: string
}

export interface StressSessionFixture {
  readonly seed: number
  readonly messageCount: number
  readonly totalChars: number
  /** 全表里落在 `U+4E00–U+9FFF` 的字符数（本夹具等于 totalChars，用例两条都核对） */
  readonly cjkChars: number
  readonly turnCount: number
  /** 整份会话的 64 位指纹：同种子同指纹 */
  readonly digest: string
  readonly messages: readonly StressFixtureMessage[]
  readonly turns: readonly StressFixtureTurn[]
}

/**
 * 词表：只含中文字符（人名 / 物件 / 动作 / 场景），拼出来像创作稿而不是乱码，
 * 这样压测日志里的人肉抽查还能看出「这是第几轮的正文」。
 */
const WORD_POOL: readonly string[] = [
  '沈砚',
  '抬眉',
  '看向',
  '窗外',
  '的青',
  '石阶',
  '碑文',
  '旧宅',
  '雨声',
  '忽然',
  '停了',
  '他',
  '把',
  '卷宗',
  '压在',
  '砚台',
  '之下',
  '低声',
  '道',
  '这条',
  '路',
  '走了',
  '三十',
  '年',
  '仍',
  '没有',
  '尽头',
  '灵石',
  '微光',
  '映',
  '在',
  '墙上',
  '像',
  '潮水',
  '退去',
  '后',
  '留下',
  '的',
  '盐霜',
  '她',
  '记得',
  '那年',
  '冬天',
  '宗门',
  '大殿',
  '里',
  '钟声',
  '一下',
  '敲',
  '脊背',
  '上',
  '没人',
  '回答',
  '这',
  '问题',
  '只',
  '剩下',
  '炭火',
  '噼啪',
  '作响',
  '门外',
  '传来',
  '脚步',
  '声',
  '与',
  '争执',
  '合上',
  '书',
  '灯',
  '挑亮',
  '了',
  '一',
  '寸',
  '又',
  '风',
  '从',
  '窗缝',
  '钻',
  '进来',
  '带着',
  '雪',
  '味道',
  '远处',
  '河',
  '已经',
  '冻',
  '住',
  '只有',
  '桥下',
  '的',
  '水',
  '还',
  '在',
  '流',
  '他不',
  '说话',
  '指尖',
  '停在',
  '纸',
  '边缘',
  '轻轻',
  '摩挲',
  '一行',
  '小字',
  '写',
  '得',
  '极',
  '稳',
  '像是',
  '怕',
  '惊动',
  '谁',
  '门外',
  '的',
  '人',
  '终于',
  '敲',
  '了',
  '三',
  '下',
  '然后',
  '静',
  '了',
]

/** mulberry32：32 位状态、单函数推进、跨引擎结果一致（不依赖 `Math.random`） */
const createRandom = (seed: number): (() => number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1) >>> 0
    value = (value ^ (value + Math.imul(value ^ (value >>> 7), value | 61))) >>> 0
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/** 生成恰好 `length` 个中文字符：按词表拼，超出部分截断（词表全是单码元汉字，截断不会切坏代理对） */
const buildChineseText = (next: () => number, length: number): string => {
  let text = ''
  while (text.length < length) {
    text += WORD_POOL[Math.floor(next() * WORD_POOL.length)]
  }
  return text.slice(0, length)
}

const CJK_PATTERN = /^[\u4e00-\u9fff]+$/

/** 单条消息是不是纯中文（夹具的自我描述必须可核对，而不是靠注释承诺） */
export const isChineseOnly = (text: string): boolean => CJK_PATTERN.test(text)

/**
 * 整份会话的 64 位指纹（两条 32 位车道）。**只用于相等性判断**（同种子同指纹），不是密码学哈希。
 */
export const digestMessages = (messages: readonly StressFixtureMessage[]): string => {
  let laneA = 0x811c9dc5
  let laneB = 0x01000193
  for (const message of messages) {
    for (const part of [message.id, message.role, message.text]) {
      for (let index = 0; index < part.length; index += 1) {
        const code = part.charCodeAt(index)
        laneA = Math.imul(laneA ^ code, 0x01000193) >>> 0
        laneB = Math.imul(laneB + code + index, 0x85ebca6b) >>> 0
      }
    }
  }
  return `${laneA.toString(16).padStart(8, '0')}${laneB.toString(16).padStart(8, '0')}`
}

/**
 * 生成压测会话。**同种子必然同输出**（用例用两次调用的指纹相等来守这条）。
 *
 * @param seed 默认 `STRESS_FIXTURE_SEED`；改种子只用于「对照组」，不要拿它当随机源。
 */
export const buildStressSession = (seed: number = STRESS_FIXTURE_SEED): StressSessionFixture => {
  const next = createRandom(seed)
  const messages: StressFixtureMessage[] = []
  const turns: StressFixtureTurn[] = []
  let totalChars = 0
  let cjkChars = 0
  for (let index = 0; index < STRESS_FIXTURE_MESSAGE_COUNT; index += 1) {
    const role: StressFixtureRole = index % 2 === 0 ? 'user' : 'assistant'
    const text = buildChineseText(next, STRESS_FIXTURE_CHARS_PER_MESSAGE)
    totalChars += text.length
    if (isChineseOnly(text)) {
      cjkChars += text.length
    }
    messages.push(
      Object.freeze({
        id: `stress-${String(index + 1).padStart(4, '0')}`,
        role,
        text,
        charCount: text.length,
      }),
    )
    if (role === 'assistant') {
      turns.push(
        Object.freeze({
          index: turns.length + 1,
          userMessageId: messages[index - 1]!.id,
          assistantMessageId: messages[index]!.id,
        }),
      )
    }
  }
  return Object.freeze({
    seed,
    messageCount: messages.length,
    totalChars,
    cjkChars,
    turnCount: turns.length,
    digest: digestMessages(messages),
    messages: Object.freeze(messages),
    turns: Object.freeze(turns),
  })
}
