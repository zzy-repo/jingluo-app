// 测试替身：正常路径与 backup.mjs 行为一致（记一笔已导入，返回结果摘要）；
// 给了 globalThis.__importError 就在「解析归档」这一步抛出它 —— 用来模拟
// FileReader / File.slice().arrayBuffer() 在读取阶段抛 DOMException 的现场（issue #195）。
// P0-8：生产 importHistory 自 #390 起返回摘要对象（urlImport.ts 读 summary.count），
// 此前这里仍返回数字，导致 count 为 undefined；与 backup.mjs 对齐。
export const importHistory = async (file, options) => {
  globalThis.__imported.push({ size: file.size, name: file.name, type: file.type })
  const failure = globalThis.__importError
  if (failure !== undefined) {
    throw failure
  }
  options?.onProgress?.({ sessions: 1, totalSessions: 1, images: 0 })
  const count = globalThis.__importCount ?? 1
  return {
    mode: options?.mode ?? 'merge',
    count,
    added: count,
    overwritten: 0,
    skipped: 0,
    skippedTitles: [],
  }
}
