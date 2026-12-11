/**
 * 移动壳的**消费网关基址**解析（含传输守卫）—— Issue #162（#129 拆出）。
 *
 * ## 为什么单独成文件
 *
 * `apps/mobile/app/_layout.tsx` 是路由入口，里头的逻辑没法在裸 Node 单测里跑。而「这个基址能不能用」是启动期
 * 最要紧的一个判断：同一个 `baseUrl` 同时派生登录（`/api/v1/**`）、推理（`<base>/v1`，`deriveInferenceBaseUrl`）、
 * 钱包 / 卡密兑换 / 托管 Key 领取的地址。判错一次 = 全部流量打到错地方 / 走明文。判定因此放进纯函数。
 *
 * ## 口径（基准 `readConsumeEndpoints`）
 *
 * - **守卫判的是「上游」协议，不是前端 origin**：永远校验配置里的 `consume.baseUrl`
 *   （`config/endpoints.json`）。Web 的 origin 只是同源反代入口（`docs/web-cors.md`：浏览器直连网关会被 403 预检拦死），
 *   反代 → 上游那一跳是 https；页面本身部署在 http 开发机（如 8095）不能因此被误伤。
 * - 配置的上游必须 https；明文只放行本机回环；非回环明文 / 非法地址 → **启动即抛**
 *   （基准同一时机）。不「静默回落」到别的地址：那会把错误藏起来，用户只看到登录莫名其妙失败。
 * - 传输地址：原生 = 配置的绝对地址；Web = 本页 origin（取不到就回落配置地址）。
 */
import { InsecureBaseUrlError, inspectSecureBaseUrl } from '../../../../src/services/ours/secureBaseUrl.js'

export type ConsumeBaseHost = 'web' | 'native'

export type ConsumeBaseInput = {
  readonly host: ConsumeBaseHost
  /** `config/endpoints.json` 的 `consume.baseUrl`：**被守卫判定的对象**（上游） */
  readonly configuredBaseUrl: string
  /** 浏览器里的 `location.origin`；非 Web 宿主 / 取不到时为 `null` */
  readonly webOrigin?: string | null
}

/** @throws {@link InsecureBaseUrlError} 配置的上游是非回环明文 / 非法地址 */
export const resolveSecureConsumeBaseUrl = (input: ConsumeBaseInput): string => {
  const configured = typeof input.configuredBaseUrl === 'string' ? input.configuredBaseUrl.trim() : ''
  const verdict = inspectSecureBaseUrl(configured)
  if (!verdict.ok && verdict.reason !== 'empty') {
    throw new InsecureBaseUrlError(verdict.reason === 'insecure' ? 'insecure' : 'invalid', verdict.url)
  }
  const origin = typeof input.webOrigin === 'string' ? input.webOrigin.trim() : ''
  return input.host === 'web' && origin !== '' && origin !== 'null' ? origin : configured
}
