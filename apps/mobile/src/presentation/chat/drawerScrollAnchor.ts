export interface DrawerScrollRow {
  readonly id: string
  readonly offset: number
  readonly length: number
}

export interface DrawerScrollAnchor {
  readonly id: string
  readonly ordinal: number
  readonly inset: number
}

export function captureDrawerScrollAnchor(rows: readonly DrawerScrollRow[], offset: number, stickyHeaderHeight: number): DrawerScrollAnchor | undefined {
  if (offset <= 0) return undefined
  const visibleTop = offset + stickyHeaderHeight
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const row = rows[middle]!
    if (row.offset + row.length <= visibleTop) low = middle + 1
    else high = middle
  }
  const row = rows[low]
  return row && { id: row.id, ordinal: low, inset: offset - row.offset }
}

export function restoreDrawerScrollOffset(rows: readonly DrawerScrollRow[], anchor: DrawerScrollAnchor | undefined): number {
  if (!anchor || rows.length === 0) return 0
  const row = rows.find(({ id }) => id === anchor.id) ?? rows[Math.min(anchor.ordinal, rows.length - 1)]!
  return Math.max(0, row.offset + anchor.inset)
}
