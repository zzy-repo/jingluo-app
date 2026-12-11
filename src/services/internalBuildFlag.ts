/**
 * 是否内测构建：由 rspack 的 DefinePlugin 注入（`INTERNAL_BUILD=1 pnpm build:internal`）。
 * 非打包环境（node 单测直接 import 源码、dev server 默认构建）取不到该常量，
 * 用 typeof 兜底成 false，避免 ReferenceError。
 *
 * 单独成文件、不依赖任何模块：i18n 需要它，api 层（providers.ts）也需要它。
 * 以前定义在 api/internalBuild.ts，i18n 为此依赖 api 目录，与 api/client.ts → i18n
 * 形成 api ↔ i18n 双向边（P2-1 解开）。`api/internalBuild.ts` 仍 re-export，旧路径不变。
 */
import { isInternalBuild } from '@jingluo/app-config'

export const INTERNAL_BUILD: boolean = isInternalBuild()
