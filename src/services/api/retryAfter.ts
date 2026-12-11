/**
 * `Retry-After` 响应头的**唯一解析点**（Issue #129 第 3 条）。
 *
 * ## 为什么单独一个文件
 *
 * 429 在用户眼里**不是失败**，是「太频繁，等 N 秒」。这句话里的 N 只有一个合法来源：
 * 服务端的 `Retry-After`。客户端**不许自造频控窗口**；服务端没给时界面回退 60 秒
 * （基准 `92b87a24:src/components/auth/submitGuard.ts` 的 `RATE_LIMIT_FALLBACK_SECONDS`）。
 *
 * 解析规则（逐条对齐基准 `92b87a24:src/services/consume/errors.ts:308-314` 的 `retryAfterOf`）：
 *   - 只认秒数（`Number(text)`，允许小数），`> 0` 才算给了；向上取整，夹在 `[1, RETRY_AFTER_MAX_SECONDS]`；
 *   - HTTP-date / 0 / 负数 / 非数字 → `undefined`（基准同样按「没给」处理），由上层回退 60 秒。
 */

/** 上限一天：超过这个量级的「稍后」已经没有秒级倒计时的意义，上层会改成静态文案 */
export const RETRY_AFTER_MAX_SECONDS = 86_400

/** 服务端没给 / 给了认不出的值时的回退秒数（基准 `RATE_LIMIT_FALLBACK_SECONDS`） */
export const RETRY_AFTER_FALLBACK_SECONDS = 60

/**
 * 响应头（键大小写不敏感）→ `Retry-After` 的原始字符串；没有就返回 `undefined`。
 *
 * 只做「取值」，不做解析：解析规则见 {@link parseRetryAfterSeconds}。
 */
export const readRetryAfterHeader = (
  headers: Record<string, string> | undefined | null,
): string | undefined => {
  if (headers === undefined || headers === null) {
    return undefined
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'retry-after') {
      continue
    }
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return undefined
}

/**
 * `Retry-After` 头 → 秒数（向上取整、夹在 `[1, RETRY_AFTER_MAX_SECONDS]`）；认不出返回 `undefined`。
 *
 * @param value 头的原始值（`readRetryAfterHeader` 的结果）
 */
export const parseRetryAfterSeconds = (value: string | undefined): number | undefined => {
  if (typeof value !== 'string') {
    return undefined
  }
  const text = value.trim()
  if (text === '') {
    return undefined
  }
  // 与基准 `92b87a24:src/services/consume/errors.ts` 的 `retryAfterOf` 同口径：只认秒数（允许小数），
  // `<= 0` / 非数字 / HTTP-date 一律按「没给」处理，由上层回退 60 秒。
  const seconds = Number(text)
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return undefined
  }
  return Math.min(RETRY_AFTER_MAX_SECONDS, Math.max(1, Math.ceil(seconds)))
}

/**
 * 「还要等多少秒」的最终口径：服务端说了就听服务端的，没说/认不出就回退 60 秒。
 *
 * 这是界面唯一该用的函数（`rateLimit` 倒计时也从它起跳），不要再在别处写 `|| 60`。
 */
export const retryAfterSecondsOf = (value: string | undefined): number =>
  parseRetryAfterSeconds(value) ?? RETRY_AFTER_FALLBACK_SECONDS

/**
 * 已经解析过的秒数（`AccountErrorBody.retryAfterSeconds`）→ 界面要用的秒数。
 *
 * `undefined` / 0 / 非有限值一律回退 {@link RETRY_AFTER_FALLBACK_SECONDS}（基准
 * `RATE_LIMIT_FALLBACK_SECONDS = 60`）：服务端一个字都没说时，界面**仍然要给一个可等待的时长**
 * ——「操作太频繁」这种没有数字的句子，用户不知道等多久，只会继续点。
 */
export const rateLimitSecondsOf = (retryAfterSeconds: number | null | undefined): number => {
  if (typeof retryAfterSeconds !== 'number' || !Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) {
    return RETRY_AFTER_FALLBACK_SECONDS
  }
  return Math.min(RETRY_AFTER_MAX_SECONDS, Math.max(1, Math.ceil(retryAfterSeconds)))
}
