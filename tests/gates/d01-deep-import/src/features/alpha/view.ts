// mod-deps: features/beta
// 违规点：依赖已声明，但走的是 beta 的内部文件，不是 beta/index.ts
import { secret } from '../beta/internal/secret.js'
export const view = secret
