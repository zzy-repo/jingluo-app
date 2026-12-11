/** Reject even machine-code values unless they exactly match an app-owned allowlist. */
export const allowDiagnosticValue = <T extends string>(values: readonly T[], candidate: unknown): T | null =>
  values.find((value) => value === candidate) ?? null
