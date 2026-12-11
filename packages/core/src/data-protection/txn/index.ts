/**
 * S03 高风险操作事务协议（恢复 / 批量导入 / 历史迁移 / 批量删除共用）的唯一公开出口。
 *
 * 分层（每一层都只做一件事，方便单独被证伪）：
 *   types.ts      四态 + journal/撤销记录类型 + 统一错误
 *   state.ts      迁移表（纯函数）：什么状态算未结清、什么时候允许写主库
 *   journal.ts    文件级 journal（先临时名再原子改名，scope 参与路径）
 *   undo.ts       前像采集（读失败即终止）+ 撤销执行（逐项做、逐项收集问题、绝不早停）
 *   protocol.ts   状态机本体：staged → applying → committed | rolled-back，结清幂等
 *   settlement.ts 启动闸门登记表：恢复与导入共用同一个 settlePending
 */
export * from './types.js'
export * from './state.js'
export * from './journal.js'
export * from './undo.js'
export * from './protocol.js'
export * from './settlement.js'
