// P3-h 公共装配：真实 db.ts + fake-indexeddb，真实 history/*（只换 errors.ts 的等价替身与 @capacitor/core）。
// 不对 ../db.js 做替身：同一进程（合并批次）里多个 p3h 文件共享同一份 importArchive/db 模块，行为一致。
// 用法：const env = await setupP3hEnv()；env.resetStores() 在每个用例前清空三类正式 store 与暂存。
import * as fakeIdb from 'fake-indexeddb'
import { installBuildDefines, installHooks, stubOf } from '../fixtures/domain05/hooks.mjs'

let hooked = false
let loaded

const errorsStub = new URL('../fixtures/import-archive-stubs/errors.mjs', import.meta.url).href

export const setupP3hEnv = async () => {
  // 每个文件都重挂全局：合并批次会在文件之间还原 globalThis，已缓存的 db.ts 连接不受影响。
  for (const [name, value] of Object.entries(fakeIdb)) {
    if (name !== 'default') { globalThis[name] = value }
  }
  if (!hooked) {
    hooked = true
    installHooks((specifier) => {
      if (specifier === './errors.js') { return errorsStub }
      if (specifier === '@capacitor/core') { return stubOf('../url-import-stubs/capacitor.mjs') }
      return null
    })
    await installBuildDefines()
  }
  if (!loaded) {
    const history = '../../src/services/chat/history/'
    const [db, imp, exp, zip, toArchive, toLocal, schema, errors] = await Promise.all([
      import('../../src/services/chat/db.ts'),
      import(`${history}importArchive.ts`),
      import(`${history}exportArchive.ts`),
      import(`${history}zipReader.ts`),
      import(`${history}toArchive.ts`),
      import(`${history}toLocal.ts`),
      import(`${history}schema.ts`),
      import(errorsStub),
    ])
    loaded = { db, ...imp, ...exp, ...zip, ...toArchive, ...toLocal, ...schema, BackupError: errors.BackupError }
  }
  const { openDB } = await import('idb')
  const resetStores = async () => {
    await loaded.db.loadSessionSummaries() // 触发 db.ts 建库
    const raw = await openDB('chat-demo')
    for (const store of ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging']) {
      await raw.clear(store)
    }
    raw.close()
  }
  return { ...loaded, resetStores }
}

/** 读正式 store 的原始记录（绕开 db.ts 的任何转换），用于断言「没被污染」。 */
export const rawDump = async () => {
  const { openDB } = await import('idb')
  const raw = await openDB('chat-demo')
  const out = {}
  for (const store of ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging']) {
    out[store] = (await raw.getAll(store)).map((row) => (row?.blob ? { id: row.id, size: row.blob.size } : row))
  }
  raw.close()
  return out
}

/** 导出 Blob → { 条目名: 文本 }（只解包 JSON 条目；图片条目只记字节数）。 */
export const unpack = async (env, blob) => {
  const file = blob instanceof File ? blob : new File([blob], 'x.zip', { type: 'application/zip' })
  const out = {}
  for await (const entry of env.readArchive(file)) {
    const data = await env.readEntry(entry)
    out[entry.path] = entry.path.endsWith('.json') ? await data.text() : `#bytes:${data.size}`
  }
  return out
}

/** 走完整条导入链路：清暂存 → importArchive → commitStaging（覆盖）/ mergeStaging。 */
export const importInto = async (env, file, mode = 'overwrite') => {
  await env.db.clearStaging()
  try {
    const result = await env.importArchive(file)
    const plan = mode === 'overwrite' ? await env.db.commitStaging() : await env.db.mergeStaging(mode)
    return { ...result, plan }
  } catch (error) {
    await env.db.clearStaging() // 与 backup.ts 失败路径一致
    throw error
  }
}

/** 断言 fn 以 BackupError(key) 失败（结构化错误，不是泛 Error）。 */
export const rejectsWithKey = async (assert, env, fn, key) => {
  try {
    await fn()
  } catch (error) {
    assert.ok(error instanceof env.BackupError, `期望 BackupError，实际 ${error?.name}: ${error?.message}`)
    assert.equal(error.key, key)
    return error
  }
  return assert.fail(`期望以 ${key} 失败，但成功了`)
}
