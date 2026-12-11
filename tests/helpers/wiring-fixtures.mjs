// W14-01 一族（启动序列 / 装配 / 入口接线）共用的「假槽位」夹具。
//
// 为什么抽出来：w14-01-assembly / w14-01-bootstrap / w15-06-layout-entry-wiring 三个文件各抄了一份逐字相同的
// platformAdapters / featurePorts / memoryStore（check:test-duplication 的 R1：基线外 ≥20 行逐字重复）。
// 口径只有一条：**宁可抛错也不假装有值** —— 夹具里每个端口默认是「被调用就抛」的 outOfScope，用例要用哪个再显式覆盖。
// 各文件只在「被调用时的报错文案」上不同，所以文案由调用方传入。

/** 一个可用能力的快照（与 apps/mobile/src/bootstrap/capabilities 的形状一致） */
export const capability = () => ({ status: 'available', reason: 'supported', detail: '' })

/** 内存版的 read/write/keys 存储（journal / state 槽位用） */
export const memoryStore = () => {
  const rows = new Map()
  return {
    read: async (key) => rows.get(key),
    write: async (key, text) => {
      rows.set(key, text)
    },
    keys: () => [...rows.keys()],
  }
}

/**
 * @param {{ FEATURE_PORT_REQUIREMENTS: Record<string, readonly string[]>, message: (name: string) => string }} options
 *   message：被调用时的报错文案（各用例自己的口径，例如「X 不该在启动序列里被调用」）
 */
export const createWiringFixtures = ({ FEATURE_PORT_REQUIREMENTS, message }) => {
  const outOfScope = (name) => async () => {
    throw new Error(message(name))
  }

  /** 每个 feature 的每个必需端口成员都是 outOfScope；`overrides` 按 feature 浅合并 */
  const featurePorts = (overrides = {}) => {
    const base = Object.fromEntries(
      Object.entries(FEATURE_PORT_REQUIREMENTS).map(([feature, members]) => [
        feature,
        Object.fromEntries(members.map((member) => [member, outOfScope(`${feature}.${member}`)])),
      ]),
    )
    for (const [feature, patch] of Object.entries(overrides)) {
      base[feature] = { ...base[feature], ...patch }
    }
    return base
  }

  const platformAdapters = () => ({
    lifecycle: { capability, snapshot: outOfScope('lifecycle.snapshot'), subscribe: outOfScope('lifecycle.subscribe') },
    clipboardAudio: {
      capability: () => ({ clipboard: capability(), audio: capability() }),
      writeText: outOfScope('clipboardAudio.writeText'),
      readText: outOfScope('clipboardAudio.readText'),
      playCue: outOfScope('clipboardAudio.playCue'),
    },
    checkout: { capability, openPayPage: outOfScope('checkout.openPayPage'), verifyPayment: outOfScope('checkout.verifyPayment') },
    deviceIdentity: { capability, read: outOfScope('deviceIdentity.read'), rotate: outOfScope('deviceIdentity.rotate') },
    appUpdate: { capability, installed: outOfScope('appUpdate.installed'), check: outOfScope('appUpdate.check'), apply: outOfScope('appUpdate.apply') },
  })

  const WITNESS_EMPTY = { committedAt: '', hasData: false }

  /** 四个启动槽位的最小假实现；`over.journalStore / stateStore` 让用例观察/注入持久化行为 */
  const slotFixtures = (over = {}) => ({
    sqlite: () => ({
      target: {
        ensureStore: async () => {},
        writeAll: async () => {},
        count: async () => 0,
        readIds: async () => [],
        witness: async () => WITNESS_EMPTY,
        markCommitted: async () => {},
        close: async () => {},
      },
      witness: async () => WITNESS_EMPTY,
      journalStore: over.journalStore ?? memoryStore(),
      stateStore: over.stateStore ?? memoryStore(),
    }),
    'legacy-idb': () => ({
      source: {
        version: async () => 12,
        storeNames: async () => ['sessions'],
        count: async () => 0,
        readAll: async () => [],
        close: async () => {},
      },
      sourceSnapshot: async () => ({ available: true, version: 12, recordCount: 0 }),
    }),
    'host-ports': () => ({ network: {}, secureStore: {}, files: {} }),
    'native-adapters': () => ({ adapters: platformAdapters() }),
  })

  return { capability, memoryStore, outOfScope, featurePorts, platformAdapters, slotFixtures, WITNESS_EMPTY }
}
