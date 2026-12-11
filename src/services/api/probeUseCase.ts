/**
 * F04 应用层用例：Key 探测与能力解析（`probeKey` / `resolveCapabilities`）。
 *
 * 为什么单独一层（D03）：`ARCH-UI-NO-INFRA` 禁止 `src/components`、`src/app` 直接 import
 * `api/client.ts`。那个文件里装着整套网络栈（`request()`、SSE、平台桥、401 记账），
 * 界面直接依赖它意味着：想给设置页写一个用例测试，就得连网络栈一起打桩。
 * 界面真正需要的只有两件事，就在这里定成契约：
 *
 *  - `probeKey`              这把 Key + 这个地址**通不通**（GET {baseUrl}{paths.models}，
 *                            失败以结果返回、不抛异常，401 的「Key 失效」记账仍在 client 层）
 *  - `resolveCapabilities`   这把 Key **能用什么**（同一条 GET /models 的鉴权校验；
 *                            成功后渠道能力由 `apiConfig` 侧按 spec 解析，本函数只负责让校验
 *                            成功/失败如实抛出，供设置页决定「收起输入框」还是「留在编辑态」）
 *
 * 另外把「错误里的本地化文案」收成一个访问器：`ApiError.localMessage` 是 class 的实例字段，
 * 界面要读它就得 instanceof 那个类，等于又把 client.ts 拉进组件依赖。
 */
import { ApiError, probeProvider, verifyApiKey, type ProviderProbeResult } from './client.js'
import type { TranslationMessage } from '../../i18n/index.js'

/** 探测结果类型（原样转发：界面只读 `ok` / `models` / `reason`，不认识 client.ts 的内部结构） */
export type { ProviderProbeResult }

/**
 * 连通性探测：地址非法、超时、断网/跨域、非 2xx、返回网页、非 JSON 分别给出可读 `reason`。
 * 不抛异常 —— 探测失败是**预期结果**，不是程序故障，界面按 `reason` 给文案。
 */
export const probeKey = async (config: { baseUrl: string; apiKey: string }): Promise<ProviderProbeResult> =>
  probeProvider({ baseUrl: config.baseUrl, apiKey: config.apiKey })

/**
 * 能力解析：用 GET {paths.models} 校验这把 Key。成功 = 上游现在认它，失败原样抛出
 * （`ApiError` 或其他 Error），由调用方决定提示；**绝不吞异常**，否则「校验通过」会变成假成功。
 */
export const resolveCapabilities = async (apiKey: string, signal?: AbortSignal): Promise<void> => {
  await verifyApiKey(apiKey, signal)
}

/**
 * 取错误里带的可本地化文案（服务端/localMessage 原话），没有返回 undefined。
 * 为什么不用 `error instanceof ApiError` 让界面自己判：那样组件又得 import client.ts（D03）。
 */
export const apiErrorLocalMessage = (error: unknown): TranslationMessage | undefined =>
  error instanceof ApiError ? error.localMessage : undefined
