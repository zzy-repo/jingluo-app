/** Pure model-list payload parsing shared by web and native transports. */
export const pickModelIds = (body: unknown): string[] => {
  const readIds = (list: unknown): string[] => {
    if (!Array.isArray(list)) {
      return []
    }
    return list.flatMap((item) => {
      if (typeof item === 'string') {
        return [item]
      }
      if (item && typeof item === 'object') {
        const id = (item as Record<string, unknown>).id ?? (item as Record<string, unknown>).name ?? (item as Record<string, unknown>).model
        return typeof id === 'string' ? [id] : []
      }
      return []
    })
  }
  if (Array.isArray(body)) {
    return readIds(body)
  }
  if (body && typeof body === 'object') {
    for (const key of ['data', 'models', 'model_list', 'result']) {
      const ids = readIds((body as Record<string, unknown>)[key])
      if (ids.length) {
        return ids
      }
    }
  }
  return []
}

const modelRecords = (body: unknown): unknown[] => {
  if (Array.isArray(body)) {
    return body
  }
  const records = asRecord(body)
  return ['data', 'models', 'model_list', 'result']
    .map((key) => records[key])
    .find((value): value is unknown[] => Array.isArray(value) && pickModelIds(value).length > 0) ?? []
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export interface ModelDetails {
  readonly id: string
  readonly displayName?: string
  readonly supportsImageInput?: boolean
  readonly reasoning?: {
    readonly control?: string
    readonly supportsDisable?: boolean
    readonly transports?: readonly string[]
  }
  readonly pricing?: {
    readonly currency?: string
    readonly unit?: string
    readonly input?: number
    readonly output?: number
    readonly cacheRead?: number
    readonly cacheWrite?: number
  }
}

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
const boolOf = (value: unknown): boolean | undefined => typeof value === 'boolean' ? value : undefined
const priceOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
const hasValue = (value: object): boolean => Object.values(value).some((field) => field !== undefined)

/** Missing, malformed and ambiguous metadata cannot assert a capability. */
export const readModelDetails = (body: unknown): ReadonlyMap<string, ModelDetails> => {
  const details = new Map<string, ModelDetails>()
  const seen = new Set<string>()
  for (const item of modelRecords(body)) {
    const id = pickModelIds([item])[0]
    if (id === undefined || id.trim() === '') {
      continue
    }
    if (seen.has(id)) {
      details.delete(id)
      continue
    }
    seen.add(id)
    const row = asRecord(item)
    const rawReasoning = asRecord(row.reasoning)
    const reasoning = {
      control: textOf(rawReasoning.control),
      supportsDisable: boolOf(rawReasoning.supports_disable),
      transports: Array.isArray(rawReasoning.transports)
        ? [...new Set(rawReasoning.transports.map(textOf).filter((value): value is string => value !== undefined))]
        : undefined,
    }
    const rawPricing = asRecord(row.pricing)
    const pricing = {
      currency: textOf(rawPricing.currency),
      unit: textOf(rawPricing.unit),
      input: priceOf(rawPricing.input),
      output: priceOf(rawPricing.output),
      cacheRead: priceOf(rawPricing.cache_read),
      cacheWrite: priceOf(rawPricing.cache_write),
    }
    const metadata = {
      displayName: textOf(row.display_name),
      supportsImageInput: boolOf(row.supports_image_input),
      reasoning: hasValue(reasoning) ? reasoning : undefined,
      pricing: hasValue(pricing) ? pricing : undefined,
    }
    if (hasValue(metadata)) {
      details.set(id, { id, ...metadata })
    }
  }
  return details
}

/** Optional model-list extension. Missing or ambiguous rates carry no display value. */
export const readModelBillingMultipliers = (body: unknown): ReadonlyMap<string, number> => {
  const rates = new Map<string, number>()
  const seen = new Set<string>()
  const records = body && typeof body === 'object' ? body as Record<string, unknown> : {}
  const list = Array.isArray(body)
    ? body
    : ['data', 'models', 'model_list', 'result'].map((key) => records[key]).find((value) => pickModelIds(value).length > 0 && Array.isArray(value))
  if (!Array.isArray(list)) {
    return rates
  }
  for (const item of list) {
    const id = pickModelIds([item])[0]
    if (id === undefined) {
      continue
    }
    if (seen.has(id)) {
      rates.delete(id)
      continue
    }
    seen.add(id)
    const multiplier = (item as { billing_multiplier?: unknown })?.billing_multiplier
    if (typeof multiplier === 'number' && Number.isFinite(multiplier) && multiplier >= 0) {
      rates.set(id, multiplier)
    }
  }
  return rates
}

export const parseModelPayload = (payload: unknown): string[] => {
  if (typeof payload !== 'string') {
    return pickModelIds(payload)
  }
  try {
    return pickModelIds(JSON.parse(payload))
  } catch {
    return []
  }
}
