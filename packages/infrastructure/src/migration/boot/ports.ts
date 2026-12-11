/**
 * boot 子切片的端口入口。
 *
 * 端口真源已经上提到切片的公共层（`../ports.ts` = `@jingluo/contracts/migration` + `ByteChecksum`），
 * 本文件只保留一层转发，让 boot 的 9 个文件里的 `from './ports.js'` **一个字都不用改** ——
 * 迁移的形状与原来逐字对应，评审只需要看 `../ports.ts` 一处就知道端口从哪来。
 */
export * from '../ports.js'
