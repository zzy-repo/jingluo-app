export const drawerTouchAllowed = (x: number, width: number, pointers: number): boolean => {
  'worklet'
  return pointers === 1 && x >= 24 && x <= width - 24
}

export const drawerDragProgress = (origin: number, dx: number, width: number): number => {
  'worklet'
  return Math.min(1, Math.max(0, origin + dx / Math.max(1, width)))
}

export const drawerReleaseTarget = (progress: number, velocity: number): 0 | 1 => {
  'worklet'
  if (progress > 0.04 && progress < 0.96 && Math.abs(velocity) >= 500) return velocity > 0 ? 1 : 0
  return progress >= 0.5 ? 1 : 0
}
