// 测试替身：只提供 chatAttachmentParser 需要的 `fallbackSha256Hex`。
// 生产实现住在 ./productionAssembly.ts，import 它会一路拉进整个生产装配（react-native / expo），
// 单测里跑不动。这份替身由 rollback-toggle.test.mjs 通过 installTsResolve({ stubs }) 注入。
export const fallbackSha256Hex = async (bytes) => {
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(bytes).digest('hex')
}
