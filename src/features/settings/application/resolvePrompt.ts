/**
 * 自定义指令 → 最终 system prompt 片段。
 *
 * 为什么不在这里写内置文案：文案归 i18n / 产品配置（D06 唯一来源），由调用方作为
 * `builtinInstruction` 传入。模块只做「用谁的、怎么拼」这一层判定。
 *
 * 失败关闭：自定义指令存储损坏时**抛错**，绝不退回内置文案 —— 那会把用户写的内容
 * 静默顶掉，是最典型的「伪成功」。
 */
import { SettingsError, type SettingState } from '../domain/settingRecord.js'

export type PromptResolveInput = {
  /** 内置文案（调用方给，通常来自 i18n）；用户没显式写过自定义指令时用它 */
  readonly builtinInstruction: string
  readonly customInstruction: SettingState<string>
  /** 追加片段（可选）：跟在内置/自定义指令之后 */
  readonly appendInstruction?: SettingState<string>
}

export type PromptResolution = {
  readonly text: string
  /** true = 用户没显式写过自定义指令，用的是内置文案 */
  readonly usesBuiltin: boolean
}

const textOf = (label: string, state: SettingState<string>): string => {
  if (state.status === 'corrupt') {
    throw new SettingsError('corrupt-value', `${label}的存储内容无法解析，拒绝用内置文案顶替`)
  }
  return state.status === 'explicit' ? state.value.trim() : ''
}

export const resolvePrompt = (input: PromptResolveInput): PromptResolution => {
  const custom = textOf('自定义指令', input.customInstruction)
  const parts: string[] = []
  if (custom === '') {
    parts.push(input.builtinInstruction.trim())
  } else {
    parts.push(custom)
  }

  if (input.appendInstruction !== undefined) {
    const append = textOf('追加指令', input.appendInstruction)
    if (append !== '') {
      parts.push(append)
    }
  }

  return { text: parts.filter((part) => part !== '').join('\n\n'), usesBuiltin: custom === '' }
}
