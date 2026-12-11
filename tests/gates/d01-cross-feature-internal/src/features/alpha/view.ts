// 违规点：没写 // mod-deps:，且直接取 beta 的内部实现（MOD-CROSS-FEATURE + MOD-DEEP-IMPORT）
import { secret } from '../beta/internal/secret.js'
export const view = secret
