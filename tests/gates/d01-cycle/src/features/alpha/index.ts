// mod-deps: features/beta
// 违规点：alpha 与 beta 互相依赖，两个 feature 谁都拆不出来
export { beta } from '../beta/index.js'
export const alpha = 1
