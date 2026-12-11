// 违规点：用别名 @/ 绕开相对路径写法，一样是取 beta 内部（D01 明确要拦「绕过别名的深层导入」）
import { secret } from '@/features/beta/internal/secret'
export const alias = secret
