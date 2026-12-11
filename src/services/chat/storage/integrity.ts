/**
 * 过渡门面：会话存储的三方共用序列化口径（D1 / D2 / D3 + `StorageIntegrityError`）的真源已下沉到
 * `packages/infrastructure/src/storage/integrity.ts`（SQLite 仓储搬进包后，包不许反向依赖根 `src/*`，
 * 所以这份口径必须住在包里）。
 *
 * 本文件只有一行 `export *`：类对象仍是同一个（`error instanceof StorageIntegrityError` 在
 * IDB / SQLite / 内存 fake 三方仍然成立）。`tests/helpers/fake-repository.mjs` 因为是在 `.js→.ts` 解析 hook
 * 之前静态 import，直接指向包内真源文件（该文件零 import，见其文件头）。
 */
export * from '../../../../packages/infrastructure/src/storage/integrity.js'
