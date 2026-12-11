/**
 * W11-02：从真设备上把旧 WebView 的 IndexedDB **取出来**（08 §5.2 第 2 步「在受控 WebView 里
 * 用原 origin 访问旧 IDB」的那一段实现）。
 *
 * 为什么需要这一步：线上旧版是 Capacitor 8 + WebView + IndexedDB，新版是 Expo + RN + SQLite，
 * 包名与签名不变、用户是覆盖安装。覆盖安装后旧 WebView 的 IDB 仍然留在
 * `/data/data/<pkg>/app_webview/Default/IndexedDB`，但新 App 不再是 WebView 壳 —— 它读不到。
 * W8-12 的 `runBridgeMigration` 只定义了「读旧库」的**端口**（`LegacySourcePort` /
 * `LegacySettingsPort`），端口后面那段「真的去碰旧 IDB」的实现原本不存在。本文件就是那段实现：
 * 加载一页内联 HTML（在旧 origin 下执行），页面用 `indexedDB.open(<旧库名>)` 读出全部
 * objectStore，把结果 `postMessage` 回 RN 侧，再由本文件**逐字段校验**成 `LegacyExport`。
 *
 * 三条口径（每一条都对应一次真实的「数据凭空消失」）：
 *  1. **库名 / 版本 / store 清单不许猜**：全部抄自 `src/services/chat/db.ts`
 *     ——库名 `db.ts:100`（`openDB<ChatDB>('chat-demo', DB_VERSION, …)`，同一字面量在 `db.ts:452`
 *     的 `APP_DB_NAME` 再出现一次）、版本 `db.ts:34`（`const DB_VERSION = 15`；W13-01 之前是 12）、
 *     store 清单 `db.ts:103`（`['sessions', 'files', 'sessionsStaging', 'filesStaging']` 的建库循环）
 *     + `db.ts:110`（`sessionSummaries`）+ `db.ts:116`（`appAssets`）。
 *  2. **不创建库**：`indexedDB.open(name)` 在库不存在时会**新建一个空库**，那正好把「旧数据不见了」
 *     伪装成「旧数据是空的」。所以页面先查 `indexedDB.databases()`，查不到就报错；
 *     万一还是走进 `onupgradeneeded`（= 库其实不存在），当场 abort 并报错。
 *  3. **失败关闭**：WebView 装载失败、读库失败、消息不是 JSON、形状不符、缺 store、超时 ——
 *     一律抛 `LegacyIdbExtractError`。**绝不**返回一份空导出冒充「没有旧数据」：
 *     那会让用户以为数据没了，也会让上层的 `planBridgeMigration` 给出「可以迁（0 条）」的假结论。
 *
 * 与 W8-12 的接线方式（本文件不 import `react-native-webview`，依赖是否在包里见 W11-02 报告）：
 *
 *   const host: WebViewIdbHost = {
 *     exchange: ({ html }) => new Promise<string>((resolve, reject) => {
 *       // 壳侧：<WebView source={{ html, baseUrl: 'https://localhost' }}
 *       //          onMessage={(event) => resolve(event.nativeEvent.data)}
 *       //          onError={(event) => reject(new Error(event.nativeEvent.description))} />
 *       // baseUrl 必须是旧壳当年的 origin：IDB 按 origin 分账，换了 origin 就读到另一个（空的）库。
 *     }),
 *     abort: (reason) => setMounted(false), // 超时/失败后卸载 WebView，别留一个半边活着的读库连接
 *   }
 *   const extractor = createWebViewIdbExtractor({ host, timeout: systemTimeoutPort, timeoutMs })
 *   const exported = await extractor.extract()
 *   const deps = { ...otherDeps, ...legacyBridgePortsFromExport(exported) }
 *   await runBridgeMigration(deps)
 *
 * 本文件里没有 `Date` / `performance` / `setTimeout` / 全局 `indexedDB`：超时只经 `TimeoutPort`，
 * 访问旧库只发生在注入的 `WebViewIdbHost` 里（页面脚本是字符串，不在本进程执行）。
 */
import { withTransportedMime } from '../canonical.js'
import { BridgeRefusedError } from './errors.js'
import type { LegacySettingsPort, LegacySourcePort } from './ports.js'
import type { BridgeFailureCode, LegacyRow } from './types.js'

// ───────────────────────── 抄自 db.ts 的旧库身份（出处见文件头，逐条带行号） ─────────────────────────

/** 旧库名。出处 `src/services/chat/db.ts:100` / `:452`（`'chat-demo'`）。 */
export const LEGACY_IDB_NAME = 'chat-demo'

/**
 * 旧库基线 schema 版本。出处 `src/services/chat/db.ts:28`（`const DB_VERSION = 15`）。
 *
 * **它不用来拒绝真机读数**：真机上的旧库可能是 v12–v15（白名单见 `types.ts` 的
 * `BRIDGE_SUPPORTED_SOURCE_VERSIONS`，版本判定只有导出器一处口径）。本常量只回答
 * 「本仓库当前建库是第几版」，页面读到的**真实版本原样上报**。
 */
export const LEGACY_IDB_SCHEMA_VERSION = 15

/**
 * **v12 就有的 6 个 object store —— 强制层**（逐字抄自 `db.ts` 的 v12 建库语句）：
 *   · `db.ts:103` 的建库循环：`['sessions', 'files', 'sessionsStaging', 'filesStaging']`
 *   · `db.ts:110`：`sessionSummaries`
 *   · `db.ts:116`：`appAssets`
 *
 * 为什么提取器要这份清单：页面报的 store 必须覆盖它。缺一个就说明「没读完」，
 * 这时返回 0 条等于把用户的会话/原件记成「本来就没有」—— 那是本 WP 最不能出的错。
 */
export const LEGACY_IDB_REQUIRED_STORES: readonly string[] = [
  'sessions',
  'sessionSummaries',
  'files',
  'sessionsStaging',
  'filesStaging',
  'appAssets',
]

/**
 * **v13–v15 才有的 3 个 object store —— 可选层**（W13-01 A）。
 *
 * 为什么分两层：v12 设备上的旧库**根本没有**这三张表，把它们塞进「缺失即失败」的强制层，
 * 等于把每一台 v12 设备都判成「没读完」，迁移直接被打回 —— 那才是真事故。
 * 反过来，v13+ 设备上它们**在就必须读**（页面脚本按 `objectStoreNames` 全量导出），
 * 少读一张就是静默丢失，所以它们只影响「读到了什么」，不影响「v12 是否合格」。
 *
 * 判定口径：缺失 = 允许（不是错误，只是「这个旧库没有」）；存在 = 必须出现在提取结果里
 * （页面是全量导出的，报了名字却不给数据属于形状错误，`parseLegacyIdbMessage` 会拒）。
 */
export const LEGACY_IDB_OPTIONAL_STORES: readonly string[] = ['attachments', 'attachmentTexts', 'sessionMemory']

/**
 * 旧库**可能**出现的全部 object store（强制层 + 可选层），与 `db.ts` 当前建库语句一一对应。
 *
 * 它回答的是「本仓库现在会建哪些 store」，不是「必须读到哪些」。版本演进后新增 store 时，
 * 这里与 `db.ts` 必须一起动（`tests/unit/w11-02-webview-idb-extractor.test.mjs` 现场读 `db.ts` 源码比对）。
 */
export const LEGACY_IDB_BASELINE_STORES: readonly string[] = [
  'appAssets',
  'attachmentTexts',
  'attachments',
  'files',
  'filesStaging',
  'sessionMemory',
  'sessionSummaries',
  'sessions',
  'sessionsStaging',
]

/** 页面 → RN 侧的唯一消息种类。对不上就是「加载的脚本不是这一版」，不许猜着解析。 */
export const LEGACY_IDB_MESSAGE_KIND = 'legacy-idb-export'

/** 原件（附件字节）在旧库里的位置：`files` store 的 `blob` 字段（与 `idbLegacySource.ts` 同口径）。 */
const LEGACY_ORIGINALS_STORE = 'files'
const LEGACY_ORIGINALS_FIELD = 'blob'

// ───────────────────────── 类型：提取结果的形状（= bridgeMigration 的输入源） ─────────────────────────

/** 一个 object store 的全部行。行是**旧库原样**（只摘走了 Blob，见 `LegacyExportBlob`）。 */
export type LegacyExportStore = {
  readonly name: string
  readonly keyPath: string
  readonly rows: readonly LegacyRow[]
}

/**
 * 旧库里某个二进制字段（目前只有 `files.blob`，以及 appAssets 的背景图）的字节。
 *
 * 为什么单独列而不是塞进行里：Blob 无法进 `postMessage` 的 JSON，也无法进
 * `canonicalJson`（非纯对象一律抛）。所以页面把 Blob 转成 base64 单独记账，
 * 适配器再把同一个字节还原成 `Blob` 贴回行上 —— **原样往返，不丢也不补**。
 */
export type LegacyExportBlob = {
  readonly store: string
  readonly field: string
  /** 该行主键（`keyPath` 指向的那个值，字符串化）。 */
  readonly key: string
  readonly bytes: number
  readonly base64: string
  readonly mimeType?: string
}

/**
 * 从旧 WebView 取出来的原始导出。
 *
 * 它是 `exportLegacySnapshot` 的**唯一输入源**：`legacySourceFromExport` /
 * `legacySettingsFromExport` 把它折成 W8-12 的两个端口，导出器再算版本、计数、哈希、指纹。
 * 所以这里不做任何语义折算（不判版本、不筛设置前缀）——那些口径只有导出器一处。
 */
export type LegacyExport = {
  readonly dbName: string
  readonly version: number
  readonly storeNames: readonly string[]
  readonly stores: readonly LegacyExportStore[]
  readonly blobs: readonly LegacyExportBlob[]
  readonly settings: Readonly<Record<string, string>>
}

/** 提取器端口：只读、只产出一次。失败必抛，不存在「返回 undefined 表示没有旧数据」。 */
export type LegacyIdbExtractor = {
  extract(): Promise<LegacyExport>
}

/**
 * WebView 宿主端口 —— 「加载内联 HTML 并交付页面 postMessage 的文本」这件事的唯一入口。
 *
 * 为什么做成端口而不是直接 `import { WebView } from 'react-native-webview'`：
 *  1. 本层不碰渲染，同一份提取逻辑可以跑在 RN 壳、单测的假宿主、演练环境；
 *  2. 依赖是否已经装进包里由壳决定（本仓库当前 `node_modules` 里没有
 *     `react-native-webview`，见 W11-02 报告「未接线」一节）；
 *  3. 超时/卸载这类宿主噪声不污染解析口径。
 *
 * 合同：`exchange` 必须交付**页面发出的那一条文本**；装载失败、被拦、宿主自己放弃 → reject。
 */
export type WebViewIdbHost = {
  exchange(request: { readonly html: string; readonly timeoutMs: number }): Promise<string>
  /** 丢弃当前 WebView（超时或失败后调用）。实现不得吞掉异常 —— 清理失败不许掩盖原始失败。 */
  abort?(reason: string): void
}

export type TimeoutHandle = {
  cancel(): void
}

/** 超时端口（注入）。本文件不出现 `setTimeout`：定时只经这里，单测可以精确「拨表」。 */
export type TimeoutPort = {
  after(ms: number, onTimeout: () => void): TimeoutHandle
}

export type LegacyIdbExtractorOptions = {
  readonly host: WebViewIdbHost
  readonly timeout: TimeoutPort
  /** 旧库没有在限期内回消息就失败关闭。必填：本文件不写死任何阈值。 */
  readonly timeoutMs: number
  /** 缺省 `LEGACY_IDB_NAME`；显式传只给演练/多库场景用。 */
  readonly dbName?: string
}

// ───────────────────────── 失败码 ─────────────────────────

export type LegacyIdbExtractFailure =
  /** 宿主没能装载/交付消息（白屏、脚本被拦、进程边界没接上）。 */
  | 'webview-load-failed'
  /** 超时：旧库没有在限期内回消息。 */
  | 'timeout'
  /** 回的消息不是 JSON（空串也算）。 */
  | 'payload-not-json'
  /** 消息是 JSON 但形状不对（kind/版本/行/Blob/设置任一处不符）。 */
  | 'payload-shape'
  /** 页面读到的库名不是我们要的那个库。 */
  | 'db-name-mismatch'
  /** 缺 v12 基线的 store（没读完，或根本不是 chat-demo 库）。 */
  | 'missing-required-store'
  /** 旧库不存在 / 环境没有 IDB / 打开会新建空库 / 被阻塞。 */
  | 'legacy-unavailable'
  /** 页面里读库过程本身失败（getAll 报错、原字节读不出来、出现无法无损传输的值）。 */
  | 'read-failed'

/**
 * 提取失败码 → 桥接迁移的失败码。
 *
 * 为什么要有这张表：上层（`planBridgeMigration` 的 refuse 结论、journal 的 `failure.code`）
 * 只认 `types.ts` 那一套码。映射写死在一处，比在四处 `if (error instanceof …)` 里各判一遍可靠。
 */
const BRIDGE_CODES: Readonly<Record<LegacyIdbExtractFailure, BridgeFailureCode>> = {
  'webview-load-failed': 'legacy-unavailable',
  timeout: 'legacy-unavailable',
  'payload-not-json': 'legacy-unavailable',
  'payload-shape': 'record-corrupt',
  'db-name-mismatch': 'legacy-unavailable',
  'missing-required-store': 'missing-required-store',
  'legacy-unavailable': 'legacy-unavailable',
  'read-failed': 'legacy-unavailable',
}

/** 提取失败。带 `code`（本层细口径）与 `bridgeCode`（上层口径），调用方不必读 message 猜。 */
export class LegacyIdbExtractError extends Error {
  readonly code: LegacyIdbExtractFailure

  constructor(code: LegacyIdbExtractFailure, message: string) {
    super(message)
    this.name = 'LegacyIdbExtractError'
    this.code = code
  }

  get bridgeCode(): BridgeFailureCode {
    return BRIDGE_CODES[this.code]
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

// ───────────────────────── 页面脚本（真的在 WebView 里跑的那份） ─────────────────────────

/**
 * 生成读旧库的内联 HTML。
 *
 * 页面职责（顺序即失败关闭的顺序）：
 *   1. 没有 `indexedDB` / 没有 `indexedDB.databases()` → 报 legacy-unavailable（不猜、不开库）；
 *   2. `databases()` 里找不到旧库 → 报 legacy-unavailable（**绝不** `open()` 一个不存在的库）；
 *   3. `open(旧库名)` 不传 version（读到壳里当前 schema），走进 `onupgradeneeded` = 库其实不存在
 *      → abort 并报 legacy-unavailable；
 *   4. 一个只读事务读全部 objectStore（同一时点），每行照抄；Blob 走 base64 记账；
 *      出现 ArrayBuffer/TypedArray/Date 这类**无法无损 JSON 传输**的值 → 整体报 read-failed
 *      （宁可失败，也不把一个类型悄悄变成字符串）；
 *   5. `localStorage` 全量原样抄（前缀筛选是导出器的口径，页面不管）；
 *   6. `postMessage` 一条 `{ kind, ok, … }`，且只发一次。
 *
 * 注意：页面脚本里刻意不用 `console`（WebView 的 console 在 RN 侧收不到，写了只会骗人），
 * 状态写在 `<pre id="status">` 里，方便真机取证时截图。
 */
export const buildLegacyIdbExtractionHtml = (options?: { readonly dbName?: string }): string => {
  const dbName = options?.dbName ?? LEGACY_IDB_NAME
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>legacy-idb-extraction</title>
</head>
<body>
<pre id="status">reading legacy-indexeddb…</pre>
<script>
(function () {
  var KIND = ${JSON.stringify(LEGACY_IDB_MESSAGE_KIND)};
  var DB_NAME = ${JSON.stringify(dbName)};
  var SENT = false;
  var status = document.getElementById('status');

  function note(text) {
    if (status) {
      status.textContent = String(text);
    }
  }

  function post(message) {
    if (SENT) {
      return;
    }
    SENT = true;
    var bridge = window.ReactNativeWebView;
    if (!bridge || typeof bridge.postMessage !== 'function') {
      note('no-react-native-webview-bridge');
      return;
    }
    bridge.postMessage(JSON.stringify(message));
  }

  function fail(code, detail) {
    note(code + ': ' + String(detail));
    post({ kind: KIND, ok: false, code: code, detail: String(detail === undefined || detail === null ? '' : detail) });
  }

  function isBlob(value) {
    return typeof Blob !== 'undefined' && value instanceof Blob;
  }

  function isBinaryLike(value) {
    if (typeof ArrayBuffer === 'undefined') {
      return false;
    }
    return value instanceof ArrayBuffer || (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value));
  }

  function isDateLike(value) {
    return typeof Date !== 'undefined' && value instanceof Date;
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () {
        reject(new Error('blob-read-failed'));
      };
      reader.onload = function () {
        var url = String(reader.result);
        var comma = url.indexOf(',');
        if (comma < 0) {
          reject(new Error('blob-read-shape'));
          return;
        }
        resolve({ base64: url.slice(comma + 1), bytes: blob.size });
      };
      reader.readAsDataURL(blob);
    });
  }

  // 一个字段一个 Promise。闭包变量全部按参数传入 —— 不能在 for 循环里捕获（否则所有条目都会写最后一项）。
  function collectField(storeName, key, field, value, out, jobs) {
    if (isBlob(value)) {
      jobs.push(
        blobToBase64(value).then(function (encoded) {
          return { store: storeName, field: field, key: String(key), bytes: encoded.bytes, base64: encoded.base64 };
        })
      );
      return;
    }
    if (isBinaryLike(value) || isDateLike(value)) {
      throw new Error('untransmittable-value:' + storeName + '.' + field);
    }
    out[field] = value;
  }

  function normalizeRow(storeName, keyPath, row, jobs) {
    var out = {};
    var key = row === null || row === undefined ? null : row[keyPath];
    var fields = row === null || row === undefined ? [] : Object.keys(row);
    for (var i = 0; i < fields.length; i += 1) {
      collectField(storeName, key, fields[i], row[fields[i]], out, jobs);
    }
    return out;
  }

  function readStore(tx, name) {
    return new Promise(function (resolve, reject) {
      var store = tx.objectStore(name);
      var keyPath = typeof store.keyPath === 'string' ? store.keyPath : null;
      if (keyPath === null) {
        reject(new Error('key-path-unsupported:' + name));
        return;
      }
      var request = store.getAll();
      request.onerror = function () {
        reject(new Error('get-all-failed:' + name));
      };
      request.onsuccess = function () {
        var rows = [];
        var jobs = [];
        var all = request.result === undefined || request.result === null ? [] : request.result;
        try {
          for (var i = 0; i < all.length; i += 1) {
            rows.push(normalizeRow(name, keyPath, all[i], jobs));
          }
        } catch (error) {
          reject(error);
          return;
        }
        Promise.all(jobs).then(function (entries) {
          resolve({ store: { name: name, keyPath: keyPath, rows: rows }, blobs: entries });
        }, reject);
      };
    });
  }

  function readSettings() {
    var entries = {};
    var storage = window.localStorage;
    for (var i = 0; i < storage.length; i += 1) {
      var key = storage.key(i);
      if (typeof key !== 'string') {
        continue;
      }
      var value = storage.getItem(key);
      if (value === null || value === undefined) {
        continue;
      }
      entries[key] = String(value);
    }
    return entries;
  }

  function readAllStores(db, version) {
    var names = [];
    for (var i = 0; i < db.objectStoreNames.length; i += 1) {
      names.push(db.objectStoreNames.item(i));
    }
    if (names.length === 0) {
      fail('legacy-unavailable', 'no-object-store');
      return;
    }
    var settings;
    try {
      settings = readSettings();
    } catch (error) {
      fail('read-failed', 'local-storage:' + (error && error.message ? error.message : 'unknown'));
      return;
    }
    var tx;
    try {
      tx = db.transaction(names, 'readonly');
    } catch (error) {
      fail('read-failed', 'transaction:' + (error && error.message ? error.message : 'unknown'));
      return;
    }
    var jobs = [];
    for (var j = 0; j < names.length; j += 1) {
      jobs.push(readStore(tx, names[j]));
    }
    Promise.all(jobs).then(
      function (list) {
        var stores = [];
        var blobs = [];
        for (var k = 0; k < list.length; k += 1) {
          stores.push(list[k].store);
          blobs = blobs.concat(list[k].blobs);
        }
        try {
          db.close();
        } catch (ignored) {
          blobs = blobs;
        }
        post({
          kind: KIND,
          ok: true,
          dbName: DB_NAME,
          version: version,
          storeNames: names,
          stores: stores,
          blobs: blobs,
          settings: settings
        });
      },
      function (error) {
        try {
          db.close();
        } catch (ignored) {
          blobs: 0;
        }
        fail('read-failed', error && error.message ? error.message : error);
      }
    );
  }

  function openExisting() {
    if (typeof window.indexedDB === 'undefined' || window.indexedDB === null) {
      fail('legacy-unavailable', 'indexeddb-unavailable');
      return;
    }
    if (typeof window.indexedDB.databases !== 'function') {
      fail('legacy-unavailable', 'idb-databases-unavailable');
      return;
    }
    window.indexedDB.databases().then(
      function (list) {
        var found = false;
        var all = list === undefined || list === null ? [] : list;
        for (var i = 0; i < all.length; i += 1) {
          if (all[i] && all[i].name === DB_NAME) {
            found = true;
          }
        }
        if (!found) {
          fail('legacy-unavailable', 'legacy-db-not-found:' + DB_NAME);
          return;
        }
        var request = window.indexedDB.open(DB_NAME);
        request.onupgradeneeded = function () {
          if (request.transaction) {
            try {
              request.transaction.abort();
            } catch (ignored) {
              request.transaction.abort();
            }
          }
          fail('legacy-unavailable', 'legacy-db-would-be-created:' + DB_NAME);
        };
        request.onerror = function () {
          fail('read-failed', 'open-failed:' + (request.error && request.error.name ? request.error.name : 'unknown'));
        };
        request.onblocked = function () {
          fail('read-failed', 'open-blocked');
        };
        request.onsuccess = function () {
          var db = request.result;
          readAllStores(db, db.version);
        };
      },
      function (error) {
        fail('legacy-unavailable', 'databases-rejected:' + (error && error.message ? error.message : 'unknown'));
      }
    );
  }

  openExisting();
})();
</script>
</body>
</html>
`
}

// ───────────────────────── 消息解析（逐字段校验，失败关闭） ─────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const withoutPadding = (text: string): string => {
  if (text.endsWith('==')) {
    return text.slice(0, -2)
  }
  return text.endsWith('=') ? text.slice(0, -1) : text
}

/**
 * 只算长度、不真解码：用来核对页面声明的 `bytes` 与 base64 是否自洽。
 *
 * 为什么长度也要核：base64 被截断时 `JSON.parse` 一点意见都没有，而截断的原件字节会被
 * 写进 staging 再被 sha256 对账抓出来 —— 到那时才失败，旧数据已经被读了一遍。
 */
const declaredBase64Bytes = (text: string, where: string): number => {
  if (!BASE64_PATTERN.test(text)) {
    throw new LegacyIdbExtractError('payload-shape', `${where} 的 base64 含非法字符`)
  }
  const clean = withoutPadding(text)
  if (clean.length % 4 === 1) {
    throw new LegacyIdbExtractError('payload-shape', `${where} 的 base64 长度不合法（无法解出整字节）`)
  }
  return Math.floor((clean.length * 3) / 4)
}

/** base64 → 字节。手写解码而不是 `Buffer`：同一份代码要能跑在 Hermes 上。 */
const base64Bytes = (text: string, where: string): Uint8Array => {
  if (!BASE64_PATTERN.test(text)) {
    throw new LegacyIdbExtractError('payload-shape', `${where} 的 base64 含非法字符`)
  }
  const clean = withoutPadding(text)
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let buffer = 0
  let bits = 0
  let index = 0
  for (const char of clean) {
    const value = BASE64_ALPHABET.indexOf(char)
    if (value < 0) {
      throw new LegacyIdbExtractError('payload-shape', `${where} 的 base64 含非法字符`)
    }
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[index] = (buffer >> bits) & 0xff
      index += 1
    }
  }
  return out
}

/** 页面允许上报的失败类别（其余一切「页面说失败」都按形状不符处理，不去猜它的码）。 */
const PAGE_FAILURE_CODES: readonly LegacyIdbExtractFailure[] = ['legacy-unavailable', 'read-failed']

const shapeError = (detail: string): LegacyIdbExtractError =>
  new LegacyIdbExtractError('payload-shape', detail)

/**
 * 把页面回的文本解析成 `LegacyExport`。
 *
 * 单独导出是刻意的：真机上出错时，最容易复现的做法就是**拿那条原始消息**离线跑这个函数
 * （W11-02 用例就是这样做负向对照的），不用再架一次 WebView。
 */
export const parseLegacyIdbMessage = (
  text: string,
  expected: { readonly dbName: string },
): LegacyExport => {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new LegacyIdbExtractError(
      'payload-not-json',
      'WebView 没有交付任何文本：空消息不等于「旧库没有数据」，按失败处理',
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new LegacyIdbExtractError('payload-not-json', `WebView 回的消息不是 JSON：${messageOf(error)}`)
  }
  if (!isRecord(raw)) {
    throw shapeError('WebView 回的消息不是对象')
  }
  if (raw.kind !== LEGACY_IDB_MESSAGE_KIND) {
    throw shapeError(`消息 kind 不是 ${LEGACY_IDB_MESSAGE_KIND}（页面脚本版本不符，拒绝猜着解析）`)
  }
  if (raw.ok === false) {
    const code = PAGE_FAILURE_CODES.find((candidate) => candidate === raw.code) ?? 'payload-shape'
    const detail = typeof raw.detail === 'string' && raw.detail.length > 0 ? raw.detail : '（页面没有给 detail）'
    throw new LegacyIdbExtractError(code, `旧库读取失败（页面报告 ${String(raw.code ?? 'unknown')}）：${detail}`)
  }
  if (raw.ok !== true) {
    throw shapeError('消息没有 ok 标记（既不是成功也不是失败）')
  }
  if (raw.dbName !== expected.dbName) {
    throw new LegacyIdbExtractError(
      'db-name-mismatch',
      `页面读到的库名 ${String(raw.dbName)} 不是 ${expected.dbName}：拿到的是另一个库，不能当旧库用`,
    )
  }
  const version = raw.version
  if (typeof version !== 'number' || !Number.isInteger(version) || version <= 0) {
    throw shapeError(`页面报的库版本不是正整数：${String(version)}`)
  }
  if (!Array.isArray(raw.storeNames) || raw.storeNames.length === 0) {
    throw shapeError('页面没有报出任何 object store：空清单不等于「旧库没有数据」，按失败处理')
  }
  const storeNames: string[] = []
  for (const entry of raw.storeNames) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw shapeError('页面报的 store 名里有非空字符串以外的值')
    }
    if (storeNames.includes(entry)) {
      throw shapeError(`页面报的 store 名重复：${entry}`)
    }
    storeNames.push(entry)
  }
  // 只看**强制层**：v12 设备没有 v13–v15 的三张表是正常的（可选层见 LEGACY_IDB_OPTIONAL_STORES），
  // 把它们算进「缺失」会把每一台 v12 设备都误判成「没读完」。
  const missingBaseline = LEGACY_IDB_REQUIRED_STORES.filter((name) => !storeNames.includes(name))
  if (missingBaseline.length > 0) {
    const missingOptional = LEGACY_IDB_OPTIONAL_STORES.filter((name) => !storeNames.includes(name))
    throw new LegacyIdbExtractError(
      'missing-required-store',
      `提取结果缺少 v12 基线的 object store：${missingBaseline.join(', ')}` +
        `（没读完的 store 不许当成 0 条；真机上应出现的清单见 db.ts:103/110/116）` +
        `。可选层缺 ${missingOptional.length} 个（${missingOptional.length === 0 ? '无' : missingOptional.join(', ')}）` +
        '—— 可选层缺失本身不是错误，v12 设备本来就没有',
    )
  }

  if (!Array.isArray(raw.stores)) {
    throw shapeError('消息里没有 stores 数组')
  }
  const stores: LegacyExportStore[] = []
  for (const entry of raw.stores) {
    if (!isRecord(entry)) {
      throw shapeError('stores 里有一项不是对象')
    }
    const name = nonEmptyString(entry.name)
    if (name === undefined) {
      throw shapeError('stores 里有一项缺 name')
    }
    const keyPath = nonEmptyString(entry.keyPath)
    if (keyPath === undefined) {
      throw shapeError(`store ${name} 缺 keyPath：没有主键就无法按主键 upsert / 对账`)
    }
    if (!Array.isArray(entry.rows)) {
      throw shapeError(`store ${name} 的 rows 不是数组`)
    }
    const rows: LegacyRow[] = []
    for (const row of entry.rows) {
      if (!isRecord(row)) {
        throw shapeError(`store ${name} 里有一行不是对象`)
      }
      if (nonEmptyString(row[keyPath]) === undefined) {
        throw shapeError(`store ${name} 有一行缺主键 ${keyPath}（条数对得上也没有意义）`)
      }
      rows.push(row)
    }
    stores.push({ name, keyPath, rows })
  }
  const dumped = stores.map((store) => store.name)
  if (new Set(dumped).size !== dumped.length) {
    throw shapeError('stores 里同一个 store 出现了两次')
  }
  const undumped = storeNames.filter((name) => !dumped.includes(name))
  if (undumped.length > 0) {
    throw shapeError(`页面报了 store 但没有读出任何内容：${undumped.join(', ')}（读一半不许当读完）`)
  }
  const unreported = dumped.filter((name) => !storeNames.includes(name))
  if (unreported.length > 0) {
    throw shapeError(`页面读出了没有在 storeNames 里报过的 store：${unreported.join(', ')}`)
  }

  const rawBlobs = raw.blobs === undefined ? [] : raw.blobs
  if (!Array.isArray(rawBlobs)) {
    throw shapeError('消息里的 blobs 不是数组')
  }
  const blobs: LegacyExportBlob[] = []
  for (const entry of rawBlobs) {
    if (!isRecord(entry)) {
      throw shapeError('blobs 里有一项不是对象')
    }
    const store = nonEmptyString(entry.store)
    const field = nonEmptyString(entry.field)
    const key = nonEmptyString(entry.key)
    if (store === undefined || field === undefined || key === undefined) {
      throw shapeError('blobs 里有一项缺 store/field/key')
    }
    if (!dumped.includes(store)) {
      throw shapeError(`blobs 指向没有读出来的 store：${store}`)
    }
    const bytes = entry.bytes
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 0) {
      throw shapeError(`blob ${store}.${field}@${key} 的字节数不是非负整数：${String(bytes)}`)
    }
    if (typeof entry.base64 !== 'string') {
      throw shapeError(`blob ${store}.${field}@${key} 缺 base64`)
    }
    const declared = declaredBase64Bytes(entry.base64, `${store}.${field}@${key}`)
    if (declared !== bytes) {
      throw shapeError(
        `blob ${store}.${field}@${key} 自相矛盾：声明 ${bytes} 字节，base64 解出 ${declared} 字节（可能被截断）`,
      )
    }
    blobs.push({ store, field, key, bytes, base64: entry.base64 })
  }

  if (!isRecord(raw.settings)) {
    throw shapeError('消息里的 settings 不是对象')
  }
  const settings: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw.settings)) {
    if (typeof value !== 'string') {
      throw shapeError(`设置项 ${key} 的值不是字符串（旧壳里 localStorage 的值都是字符串）`)
    }
    settings[key] = value
  }

  return { dbName: expected.dbName, version, storeNames, stores, blobs, settings }
}

// ───────────────────────── 导出 → W8-12 的两个端口 ─────────────────────────

const blobLocation = (store: string, key: string, field: string): string => `${store}\u0000${key}\u0000${field}`

/**
 * `LegacyExport` → `LegacySourcePort`。
 *
 * 三点语义与 `idbLegacySource.ts` 对齐：
 *   · `readAll` 里 `files` 行的 `blob` 是**还原出来的 Blob**（导出器要用它判「行在、字节不在」的损坏）；
 *   · `readOriginal` 只认 `files.blob`（原件的唯一位置），其余一律 undefined —— 由导出器判损坏，不在这里猜；
 *   · store 不存在时抛 `BridgeRefusedError('missing-required-store')`，**不返回空数组**。
 */
export const legacySourceFromExport = (exported: LegacyExport): LegacySourcePort => {
  const storesByName = new Map(exported.stores.map((store) => [store.name, store]))
  const blobsByRow = new Map<string, LegacyExportBlob[]>()
  const blobsByLocation = new Map<string, LegacyExportBlob>()
  for (const blob of exported.blobs) {
    const rowKey = `${blob.store}\u0000${blob.key}`
    const list = blobsByRow.get(rowKey) ?? []
    list.push(blob)
    blobsByRow.set(rowKey, list)
    blobsByLocation.set(blobLocation(blob.store, blob.key, blob.field), blob)
  }
  const bytesOf = (blob: LegacyExportBlob): Uint8Array =>
    base64Bytes(blob.base64, `${blob.store}.${blob.field}@${blob.key}`)

  return {
    version: async () => exported.version,
    storeNames: async () => [...exported.storeNames],
    readAll: async (store) => {
      const found = storesByName.get(store)
      if (found === undefined) {
        throw new BridgeRefusedError(
          'missing-required-store',
          `提取结果里没有 object store：${store}（不按 0 条处理）`,
        )
      }
      return found.rows.map((row) => {
        const copy: LegacyRow = { ...row }
        const key = row[found.keyPath]
        if (typeof key === 'string') {
          for (const blob of blobsByRow.get(`${store}\u0000${key}`) ?? []) {
            // 解码返回独立字节；RN Blob 不接受 ArrayBuffer/视图作为构造参数。
            copy[blob.field] = withTransportedMime(bytesOf(blob), blob.mimeType)
          }
        }
        return copy
      })
    },
    readOriginal: async (fileId) => {
      const blob = blobsByLocation.get(blobLocation(LEGACY_ORIGINALS_STORE, fileId, LEGACY_ORIGINALS_FIELD))
      return blob === undefined ? undefined : bytesOf(blob)
    },
    close: async () => {
      // 提取已经完成，RN 侧没有打开的连接；WebView 的关闭归宿主（`WebViewIdbHost.abort`）。
    },
  }
}

/** `LegacyExport` → `LegacySettingsPort`（原样字符串；前缀筛选与语义折算都在导出器那一层）。 */
export const legacySettingsFromExport = (exported: LegacyExport): LegacySettingsPort => ({
  readAll: async () => exported.settings,
})

/**
 * 一次调用交出 W8-12 需要的两个端口。
 *
 * 存在的意义：接线处只有一行 `{ ...deps, ...legacyBridgePortsFromExport(exported) }` 不可能接错，
 * 也不会出现「source 换成提取结果、settings 忘了换」这种只丢设置的半接线。
 */
export const legacyBridgePortsFromExport = (
  exported: LegacyExport,
): { readonly source: LegacySourcePort; readonly settings: LegacySettingsPort } => ({
  source: legacySourceFromExport(exported),
  settings: legacySettingsFromExport(exported),
})

// ───────────────────────── 提取器 ─────────────────────────

/**
 * 建一个基于隐藏 WebView 的旧库提取器。
 *
 * 成功只有一种：页面回的**一条**消息通过全部校验，交出一份 `LegacyExport`。
 * 其余全部抛 —— 尤其不返回 `{ stores: [] }`：上层会把它当成「旧库是空的」，
 * 于是迁移「成功」且用户数据「没了」。
 */
export const createWebViewIdbExtractor = (options: LegacyIdbExtractorOptions): LegacyIdbExtractor => {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error(`WebViewIdbExtractor: timeoutMs 必须是正的有限毫秒数，收到 ${String(options.timeoutMs)}`)
  }
  const dbName = options.dbName ?? LEGACY_IDB_NAME

  const exchange = (html: string): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      let settled = false
      let handle: TimeoutHandle | undefined
      const settle = (work: () => void): void => {
        if (settled) {
          return
        }
        settled = true
        handle?.cancel()
        work()
      }
      handle = options.timeout.after(options.timeoutMs, () => {
        if (settled) {
          return
        }
        settled = true
        try {
          options.host.abort?.('timeout')
        } catch (abortError) {
          // 卸载 WebView 失败不许掩盖「超时」这个真正的结论。
          settle(() => reject(abortError))
          return
        }
        reject(
          new LegacyIdbExtractError(
            'timeout',
            `WebView 提取超时（${options.timeoutMs}ms）：旧库没有在限期内回消息（不按「没有旧数据」处理）`,
          ),
        )
      })
      options.host.exchange({ html, timeoutMs: options.timeoutMs }).then(
        (text) => settle(() => resolve(text)),
        (error) =>
          settle(() =>
            reject(
              new LegacyIdbExtractError('webview-load-failed', `WebView 宿主没有交付消息：${messageOf(error)}`),
            ),
          ),
      )
    })

  return {
    extract: async (): Promise<LegacyExport> => {
      const html = buildLegacyIdbExtractionHtml({ dbName })
      const text = await exchange(html)
      return parseLegacyIdbMessage(text, { dbName })
    },
  }
}
