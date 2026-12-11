/**
 * 会话背景子域的**公开契约面**（Wave2 / lane-c-chat）。
 *
 * 为什么要单独一个入口，而不是并进 `services/chat/index.ts`：这一支是**会写存储的**——
 * `background.ts` 是 zustand store（读写 IndexedDB），`appAssets.ts` 直接吃 `db.ts` 的应用资产表。
 * 把它们挂到聊天域的纯契约面上，任何一个只想拿 `buildReplyView()` 的消费者都会把整条持久化栈
 * 拖进打包图。子域入口把「纯渲染契约」和「会话背景读写」分开，视图层按需只取自己那一支。
 *
 * 与 `services/chat/index.ts` 一样刻意窄：只导出移动壳真会用的符号，不写 `export *`。
 */

export { compressChatBackground } from '../appAssets.js'

export { initChatBackground, useChatBackground } from '../background.js'
