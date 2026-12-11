/**
 * C 线：旧库设置（`chat-demo:*`）→ 原生宿主的落点与映射。
 *
 * ## 为什么这件事不能沿用 Web 的结论
 *
 * Web 侧不迁设置的理由是一条**前提**：「新壳按同一批 `chat-demo:*` 键从 `localStorage` 读，
 * 旧库的键还在那儿，所以不用搬」（`targetApply.ts` 的 `SETTINGS_NOT_APPLIED_REASON`）。
 * 原生宿主没有 `localStorage`：`apps/mobile` 的 KeyValue 层在原生上落到别的介质，
 * 那批 `chat-demo:*` 键**从来没到过**原生侧。于是这条前提在 Android 上失效 ——
 * 照搬结论的后果是「设置看起来迁完了，打开一看全是默认值」，这正是「假装成功」。
 *
 * ## 落点（三处，各有各的道理，不合并）
 *
 *  1. **主库 `settings` 表**（`key` / `value` / `is_default` / `updated_at` / `schema_version`）：
 *     迁移期的「保真存档」。值按旧库原样写入（`is_default = 0` = 用户显式设过），
 *     键名不改，因此**数据无损**；但原生侧目前没有读这批键的消费者，
 *     所以报告里单列 `pendingConsumer`，**不写成「已生效」**。
 *  2. **KeyValue 同键**：`chat-demo:announcement-read-v1` 在原生侧本来就是同一个键、
 *     同一个语义（经 `KeyValueStore`，原生实现是 `expo-sqlite`），可以**无损且立即生效**。
 *  3. **安全存储**：`chat-demo:api-key` 是明文凭据镜像（真凭据在 `chat-demo:secure:api-key`，
 *     由 `SecureStorePort` 管）。**绝不写进 `settings` 表**（那是明文 SQLite）。
 *     没有安全存储端口时如实报告为未迁，不给「先明文放着」这种降级。
 *
 * ## 明确不可无损映射的（逐条给理由，不猜落点）
 *
 *  - `chat-demo:location`：值是**结构化 JSON**（选择器的完整对象，含坐标/名称/时区等），
 *    新宿主没有「位置」这个设置项，写进 `settings` 只是存档，语义等于没迁；
 *  - 全部外观/对话类键：值能原样存档，但**没有读者**（见上「落点 1」），语义未生效；
 *  - 未登记的键：不猜落点，原样留在 staging，进 `unmappable` —— 猜错比不迁更糟
 *    （会把一个键写到另一个语义上，用户改了 A 动了 B）。
 */
import { LEGACY_SETTING_VALUES } from './types.js'

/** 一条旧设置的落点。 */
export type NativeSettingRoute =
  | {
      readonly kind: 'setting'
      readonly targetKey: string
      /** 原生侧当前有没有消费者。false ⇒ 只做到「数据存档」，语义未生效。 */
      readonly consumed: boolean
      readonly note: string
    }
  | { readonly kind: 'key-value'; readonly targetKey: string; readonly note: string }
  | { readonly kind: 'secret'; readonly targetKey: string; readonly note: string }
  | { readonly kind: 'unmappable'; readonly reason: string }

const PENDING = '原生侧尚无消费者：值原样存档（键名不变），语义未生效'

/**
 * 旧键 → 落点。键名一律保持原样：改名就等于让未来的消费者读不到，
 * 而「键名不变」是这批数据唯一还能被认出来的依据。
 */
export const NATIVE_SETTINGS_MAPPING: Readonly<Record<string, NativeSettingRoute>> = {
  'chat-demo:locale': { kind: 'setting', targetKey: 'chat-demo:locale', consumed: false, note: PENDING },
  'chat-demo:theme-preference': {
    kind: 'setting',
    targetKey: 'chat-demo:theme-preference',
    consumed: false,
    note: PENDING,
  },
  'chat-demo:tts-voice': { kind: 'setting', targetKey: 'chat-demo:tts-voice', consumed: false, note: PENDING },
  'chat-demo:chat-mode': { kind: 'setting', targetKey: 'chat-demo:chat-mode', consumed: false, note: PENDING },
  'chat-demo:thinking': { kind: 'setting', targetKey: 'chat-demo:thinking', consumed: false, note: PENDING },
  'chat-demo:thinking-display': {
    kind: 'setting',
    targetKey: 'chat-demo:thinking-display',
    consumed: false,
    note: PENDING,
  },
  'chat-demo:reading-font-size': {
    kind: 'setting',
    targetKey: 'chat-demo:reading-font-size',
    consumed: false,
    note: PENDING,
  },
  'chat-demo:reading-font-weight': {
    kind: 'setting',
    targetKey: 'chat-demo:reading-font-weight',
    consumed: false,
    note: PENDING,
  },
  'chat-demo:reading-line-height': {
    kind: 'setting',
    targetKey: 'chat-demo:reading-line-height',
    consumed: false,
    note: PENDING,
  },
  'chat-demo:enter-key-mode': {
    kind: 'setting',
    targetKey: 'chat-demo:enter-key-mode',
    consumed: false,
    note: PENDING,
  },
  'chat-demo:search': { kind: 'setting', targetKey: 'chat-demo:search', consumed: false, note: PENDING },
  'chat-demo:sider-collapsed': {
    kind: 'setting',
    targetKey: 'chat-demo:sider-collapsed',
    consumed: false,
    note: PENDING,
  },
  'chat-demo:location': {
    kind: 'unmappable',
    reason: '值是结构化 JSON（完整的位置对象），新宿主没有「位置」设置项：原样留在 staging，不猜落点',
  },
  'chat-demo:announcement-read-v1': {
    kind: 'key-value',
    targetKey: 'chat-demo:announcement-read-v1',
    note: '原生侧读的是同一个键（KeyValueStore → expo-sqlite），可无损迁移并立即生效',
  },
  'chat-demo:api-key': {
    kind: 'secret',
    targetKey: 'chat-demo:secure:api-key',
    note: '明文凭据镜像只能进安全存储；写进 settings 表等于把密钥落到明文库里',
  },
}

/** 原生设置写入端口（由宿主装配；包内不碰具体介质）。 */
export type NativeSettingsWritePort = {
  /** 主库 `settings` 表：写显式值（`isDefault: true` 表示「旧库没设过」）。 */
  readonly writeSetting?: (key: string, value: string, options?: { readonly isDefault?: boolean }) => Promise<void>
  /** KeyValue 存储（原生 = expo-sqlite 上的 KV 表）。 */
  readonly writeKeyValue?: (key: string, value: string) => Promise<void>
  /** 安全存储（`SecureStorePort` 那一层）。 */
  readonly writeSecret?: (key: string, value: string) => Promise<void>
}

/** staging `settings` 表里的一行（见 `staging.ts:settingsRows`）。 */
export type LegacySettingRow = {
  readonly key: string
  readonly explicit?: boolean
  readonly value?: string | null
  readonly semantics?: string
}

export type SettingsApplyReport = {
  /** 真正写进主库 settings 表的键。 */
  readonly written: readonly string[]
  /** 写了但没有消费者（数据在、语义未生效）。**不许当成「设置已迁移」**。 */
  readonly pendingConsumer: readonly string[]
  /** 走 KeyValue 同键、已生效的键。 */
  readonly applied: readonly string[]
  /** 走安全存储的键。 */
  readonly deferredToSecret: readonly string[]
  /** 明确不迁的键 + 理由。 */
  readonly unmappable: readonly { readonly key: string; readonly reason: string }[]
  /** 旧库里就是脏值（不在取值域内）——原样存档，但没人该把它当有效设置。 */
  readonly dirty: readonly { readonly key: string; readonly value: string }[]
  /** 需要的端口没提供（如实记，不降级）。 */
  readonly portMissing: readonly string[]
  /** 整体失败原因（有值 = 设置这一步没做完，迁移数据本身不受影响）。 */
  readonly failed?: string
}

const dirtyOf = (row: LegacySettingRow, value: string): boolean => {
  const allowed = LEGACY_SETTING_VALUES[row.key]
  if (allowed === undefined) {
    // 取值域没有登记的键（如 `chat-demo:api-key` / `announcement-read-v1`）：没有判据就不判它脏。
    return false
  }
  return !allowed.includes(value)
}

/**
 * 按映射写一遍旧设置。**幂等**：同样输入重复跑，写的是同样的键值。
 *
 * 只处理「旧库显式设过」的行：`explicit === false` 表示旧库里没这个键（只是取值域里有它），
 * 把它写进主库等于凭空造一条设置——用户从没选过的东西不该出现在他的设置表里。
 */
export const applyLegacySettingsMapping = async (input: {
  readonly rows: readonly LegacySettingRow[]
  readonly port?: NativeSettingsWritePort
}): Promise<SettingsApplyReport> => {
  const written: string[] = []
  const pendingConsumer: string[] = []
  const applied: string[] = []
  const deferredToSecret: string[] = []
  const unmappable: { key: string; reason: string }[] = []
  const dirty: { key: string; value: string }[] = []
  const portMissing: string[] = []
  const port = input.port

  for (const row of input.rows) {
    const key = row.key
    if (typeof key !== 'string' || key.length === 0) {
      continue
    }
    const value = typeof row.value === 'string' ? row.value : null
    if (row.explicit === false || value === null) {
      // 旧库没设过这个键（或值是空）：不写 —— 不替用户造一条他从没做过的选择。
      continue
    }
    const route = NATIVE_SETTINGS_MAPPING[key]
    if (route === undefined) {
      unmappable.push({ key, reason: '未登记的旧键：不猜落点（原样留在 staging，待人工判定）' })
      continue
    }
    if (dirtyOf(row, value)) {
      dirty.push({ key, value })
    }
    if (route.kind === 'unmappable') {
      unmappable.push({ key, reason: route.reason })
      continue
    }
    if (route.kind === 'setting') {
      if (port?.writeSetting === undefined) {
        portMissing.push(`writeSetting:${route.targetKey}`)
        continue
      }
      await port.writeSetting(route.targetKey, value, { isDefault: false })
      written.push(route.targetKey)
      if (!route.consumed) {
        pendingConsumer.push(route.targetKey)
      }
      continue
    }
    if (route.kind === 'key-value') {
      if (port?.writeKeyValue === undefined) {
        portMissing.push(`writeKeyValue:${route.targetKey}`)
        continue
      }
      await port.writeKeyValue(route.targetKey, value)
      applied.push(route.targetKey)
      continue
    }
    if (port?.writeSecret === undefined) {
      portMissing.push(`writeSecret:${route.targetKey}`)
      deferredToSecret.push(route.targetKey)
      continue
    }
    await port.writeSecret(route.targetKey, value)
    deferredToSecret.push(route.targetKey)
  }

  return { written, pendingConsumer, applied, deferredToSecret, unmappable, dirty, portMissing }
}
