# 鲸落（Jingluo）生产级 Web 版架构与部署指南（v2.1.0）

本分支（`jingluo-web`）基于 `felix4396/jingluo` 新一代 Monorepo 端口与适配器架构，补齐了完整的生产级 Web 存储引擎、全功能业务适配器、多路径旧版会话无损继承、全格式流式导入导出以及多机型移动端浏览器视口适配。

## 一、 核心能力全景

1. **零丢数据存储底座（`wa-sqlite` + `OPFS` + `CAS` + 500MB+ 流式读写）**
   - `packages/infrastructure/src/storage/sqlite/waSqliteDriver.ts` + `waSqliteWorkerRuntime.ts`：在 Dedicated Worker 中运行真实 SQLite 3（首选 `OPFSCoopSyncVFS` 页级同步刷盘，受限环境自动降级 `IDBBatchAtomicVFS`），无需配置 `COOP`/`COEP` 隔离头；支持 `'urgent'` 前台写入抢占 `'background'` 后台批量导入，通过 `Web Locks` + `BroadcastChannel` 实现多标签页主从路由与关闭主标签页自动无缝接管。
   - `packages/infrastructure/src/filesystem/opfs.ts`：实现跨内核双模 `DurableFilePort`（Chromium/Firefox 直连主线程 `createWritable`，iOS Safari/WebKit 主线程缺失 `createWritable` 时自动通过内联 Dedicated Worker `createSyncAccessHandle()` 桥接真 OPFS 磁盘流式写入，并经 `probeOpfsAvailable()` 1 字节真写探针校验、受限沙箱自动回退 IndexedDB；含 `openReader` 顺序流式切片读取器、`openNewWriter` 流式写入器、`256KiB` 有界内存 `hashFile` / `copyStream` + 临时文件原子交换 + 回读摘要核验），激活 `@jingluo/infrastructure/filesystem/content-store` 内容寻址原件仓，支撑 500MB+ 会话库与 100MB+ 单会话流式备份读写。
   - `apps/mobile/src/shell/adapters/webStoragePorts.ts`：启动自动调用 `navigator.storage.persist()` 请求持久化配额豁免；会话自定义背景图统一归口 `WaSqliteDriver` `app_assets` 表并以 `Blob` URL 托管预览回收。

2. **四条会话无损继承路径**
   - **同源旧版 Capacitor / Web IndexedDB（`chat-demo` v12–v15）原地自动升级**：首启探测并自动桥接迁入 `wa-sqlite`，保留完整分支消息树、每会话自定义系统提示词、背景素材与图片原件。
   - **预览版整库快照（`jingluo-main.db.snapshot.json`）自动升级**：单笔排他事务导入全部历史表并通过 `PRAGMA foreign_key_check` 与行数对账，紧接着将 `file_objects.bytes` 自动剥离至 OPFS 原件仓。
   - **旧版 App 备份三件套 1GiB 零拷贝流式导入（`legacyBackupImportWeb.ts`）**：在「设置 → 导入旧版鲸落备份」支持选取 `.manifest.json` + `.zip` + `.attachments.zip`，对超过 `16MiB`（最高 `1GiB`）的大型备份直接通过 `Blob.slice()` 按需区间流式读取（`readRange`），不整份驻留 JS 堆。
   - **标准 `deepseek_data-*.zip`（v3）与分享链接导入**：支持 100x 批量化入库、事务外 CAS 预落盘、合并或覆盖模式导入，以及 `.jlenc` 加密归档透明解封。

3. **全格式流式导出与移动端浏览器分享兼容**
   - 全量历史流式备份与导出 ZIP（完整保留每会话独立系统提示词）、侧边栏多选会话导出 ZIP、单会话 Markdown（`.md`）/ 纯文本（`.txt`）导出、`.jlenc` 口令加密归档导出、诊断日志导出。
   - 在 iOS Safari、Android Chrome 及微信/抖音内置浏览器中优先支持 Web Share API Level 2（`navigator.share({ files })`）调起系统原生保存/分享面板，桌面端回退标准 `<a download>`。

4. **全业务功能对齐与多手机屏幕适配**
   - **多文件混合选择、PDF/Office 解析与无损文档 CAS 续接**：聊天与原地编辑消息附件选择器全面开启多选（`multiple: true`）；`webPdfAttachmentHost.ts` 动态按需加载 `pdfjs-dist` 几何行聚类解析文本；内置官方模型默认启用同源 `builtinResponsesProxy`，支持 `fflate` 上行 Gzip 压缩、无损文档/图片 CAS 预上传、`409 cas_miss` 自动恢复及 5.5 小时多轮增量 Continuation。
   - **实时模型目录/定价、语音输入、支付回跳与反馈直连**：同源反代全覆盖正式生产网关 `https://api.nekoai.com.cn` 的 `/api/v1/`（含 `/api/v1/models/pricing` 双栏实时模型定价表与 `POST /api/v1/feedback` 一键脱敏直传）、`/v1/`（无缓冲 SSE 流式）与 `/compact-api/`；内置 `webVoiceRecorderPort.ts` 实时频谱录音与 `webPayReturnPort.ts` 支付返回自动查单。
   - **多机型视口与默认 Liquid Glass 主题（`+html.tsx` + `webViewportPort.ts` + `screenInsets.ts`）**：默认启用 Liquid Glass 主题（可随时切换 Classic），支持 `100dvh` + `window.visualViewport` 软键盘高度实时跟随、全面屏 `env(safe-area-inset-*)` 安全区，以及窄屏/宽屏自适应布局。

## 二、 本地开发与静态构建

环境要求：Node.js 22+ 与 `pnpm`。

```bash
# 1. 安装工作区依赖
pnpm install --frozen-lockfile=false

# 2. 启动带同源反代的 Web 开发服务器（默认端口 8085）
pnpm run dev:web

# 3. 构建生产级静态产物（输出至 dist-web/）
pnpm run build:web

# 4. 本地同源反代预览生产构建产物（默认端口 8090）
pnpm run preview:web
```

## 三、 生产环境一键部署（必须启用 HTTPS 与同源反代）

上游消费与推理网关不返回 CORS 头，且浏览器 WebCrypto 加密、持久化存储配额与麦克风录音均依赖 HTTPS 安全上下文（`window.isSecureContext === true`）。

- **Docker + Caddy 自动 HTTPS 部署**：修改 `deploy/web/Caddyfile` 中的域名后，在 `deploy/web/` 目录运行 `docker compose up -d --build`。
- **Nginx 部署**：将 `dist-web/` 部署到站点目录，参考 `deploy/web/nginx.conf` 配置 `/api/v1/`、`/v1/`（指向 `https://api.nekoai.com.cn` 并保持 `proxy_buffering off;`）与 `/compact-api/` 同源转发。

## 最新上游同步（v2.1.0 · PR #350–#416 已集成）

- **正式生产端点切换、实时模型定价表与精简思考开关（PR #415、#416、`f31a35fc`）**：全链路对齐 `v2.1.0` 正式生产网关 `https://api.nekoai.com.cn`（含 Nginx / Caddy / 本地预览同源反代）；同步「账户与计费」双栏实时模型定价页（`/api/v1/models/pricing` 15 秒缓存）、移除冗余快速/专家模式并保留独立深度思考开关、修复 Token 用量详情弹层滚动与持久化。
- **500MB+ 会话库 / 100MB+ 单会话流式备份与 100x 历史导入提速（PR #397、#399、#409–#411、`b7a7faf1`）**：`OpfsDurableFilePort` 新增 `openReader` 顺序流式切片读取器，`legacyBackupImportWeb` 升级 `1GiB` `Blob.slice` `readRange` 零拷贝区间读取；同步流式备份加密/解包、备份完整携带每会话系统提示词、O(N) 历史导出断链自愈及 `WaSqliteDriver` 前台写入优先级抢占。
- **全链路低延迟 Gzip 上行、CAS 409 自愈与 5.5h 增量续接（PR #398、#400–#407）**：Web 端默认激活同源 `builtinResponsesProxy`，同步无 Worker `fflate` 上行 Gzip、分区持久化 CAS 索引、预上传与发送统一 `casUploadBase`、`409 cas_miss` 自动恢复、服务端停止通知及 5.5 小时 Continuation 会话持久化。
- **默认 Liquid Glass 主题、沉浸全屏壁纸与交互细节打磨（PR #387、#390–#396、#404、#414）**：默认 UI 主题切换为 Liquid Glass，修复全屏聊天背景顶底色带与 `ControlledHtml` 闪烁、多列渲染面板对齐、点击外部收起附件面板、`ModelFeedbackSheet` 直连诊断上传、额度耗尽错误精准归一化，以及 `ChatSettingsSheet` 窗口内并行解模糊丝滑关闭。

- **移动端全屏沉浸零顶栏色带（iOS 灵动岛 / 主屏幕 Web App / Safari 适配）**：`scripts/build-web.mjs` 在 Expo SPA 导出后确定性注入 `viewport-fit=cover`、`apple-mobile-web-app-status-bar-style="black-translucent"` 与 `--jl-safe-*` 安全区 CSS 变量，移除 `manifest.json` 与 `+html.tsx` 的 `#0F162F` 启动深蓝顶栏色，并由 `webViewportPort.ts` 按当前明暗主题与聊天背景（含大理石/自定义背景图顶边采样及预设渐变遮罩混色）实时同步 `<meta name="theme-color">` 与 `html/body` 底色。

- **移动端相册与文件零拦截多选直达（iOS Safari / 主屏幕 Web App / 微信 WebView）**：`AttachmentPanel.tsx` 与 `chatPlatformAdapter.ts` 在 Web 端为「相册」与「文件」铺设透明 `<input type="file" multiple>` 兄弟覆盖层（绕过 `expo-document-picker` Web 端的 `display: none` + 非受信任 `new MouseEvent('click')` 拦截及 `Pressable` `touchend.preventDefault()`），同时为编程式文件选择补齐 `window` 回焦取消防死锁、为草稿图片缩略图维护独立 `blob:` URL 生命周期、支持 Safari 原生解码转换 iOS「文件」选入的 `.HEIC` 照片，并使 `webPdfAttachmentHost.ts` 采用字面量 `import('pdfjs-dist')` + `disableWorker: true` 确保 Metro 正常打包 PDF 解析异步分包。
