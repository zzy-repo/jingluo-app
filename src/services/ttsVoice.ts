/**
 * 朗读音色的类型。
 *
 * 单独成文件、不依赖任何模块：settings.ts 需要它，speech.ts（网络层）也需要它。
 * 以前它定义在 api/speech.ts，settings 为了一个类型就得依赖整个语音接口，
 * 连成 client → i18n → settings → speech → client 的环（P2-1 解开）。
 * `api/speech.ts` 仍 re-export，旧导入路径不变。
 */
export type TtsVoice = 'stella' | 'tide'
