// bridge 迁移用例（w13-01 / w14-08 / …）共用的 staging 内存替身。
// 原先 w14-08 按 w13-01 的形状又抄了一份（check:test-duplication R1：基线外 ≥20 行逐字重复），抽到这里；
// 返回值是两份用例各自所需的超集（tables / originals / meta / rowsOf / port），用例按需取用。
/** staging 内存替身：按表收行（upsert 语义），原件按键存字节。 */
export const memoryStaging = () => {
  const tables = new Map()
  const originals = new Map()
  const meta = new Map()
  return {
    tables,
    originals,
    meta,
    rowsOf: (table) => tables.get(table) ?? [],
    port: {
      async transaction(work) {
        return work({
          async putRows(table, rows) {
            const current = tables.get(table) ?? []
            const byKey = new Map(current.map((row) => [row.id ?? row.key, row]))
            for (const row of rows) {
              byKey.set(row.id ?? row.key, row)
            }
            tables.set(table, [...byKey.values()])
          },
          async putOriginal(fileId, bytes) {
            originals.set(fileId, Uint8Array.from(bytes))
          },
          async putMeta(key, value) {
            meta.set(key, value)
          },
        })
      },
      async count(table) {
        return (tables.get(table) ?? []).length
      },
      async readAll(table) {
        return tables.get(table) ?? []
      },
      async readOriginal(fileId) {
        return originals.get(fileId)
      },
      async readMeta(key) {
        return meta.get(key)
      },
      async close() {},
    },
  }
}
