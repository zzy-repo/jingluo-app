/**
 * Tags startup assembly/migration errors with a fixed diagnostic code and sub-stage
 * without altering original error messages, stacks, or BootDatabaseRefusedError codes.
 */
export const tagBootStageError = (error: unknown, code: string, subStage: string): Error => {
  if (error !== null && typeof error === 'object') {
    const record = error as { name?: unknown; code?: unknown; subStage?: unknown }
    if (record.name !== 'BootDatabaseRefusedError' && (typeof record.code !== 'string' || record.code.length === 0)) {
      try {
        record.code = code
      } catch {
        // Non-extensible error object.
      }
    }
    if (typeof record.subStage !== 'string' || record.subStage.length === 0) {
      try {
        record.subStage = subStage
      } catch {
        // Non-extensible error object.
      }
    }
    if (error instanceof Error) {
      return error
    }
  }
  const wrapped = new Error(typeof error === 'string' ? error : String(error))
  ;(wrapped as { code?: string; subStage?: string }).code = code
  ;(wrapped as { code?: string; subStage?: string }).subStage = subStage
  return wrapped
}

export const runBootStage = async <T>(
  code: string,
  subStage: string,
  work: () => Promise<T>,
): Promise<T> => {
  try {
    return await work()
  } catch (error) {
    throw tagBootStageError(error, code, subStage)
  }
}

export const errorSubStageOf = (error: unknown): string | null => {
  const raw = (error as { readonly subStage?: unknown } | null)?.subStage
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}
