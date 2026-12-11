export function selectViewportBlocks(rects, viewport, previous = [], limit = 4, hysteresis = 0.75) {
  if (!viewport || !Number.isInteger(limit) || limit < 1) return new Set();
  const candidates = Object.entries(rects ?? {}).map(([id, r]) => {
    const width = Math.max(0, Math.min(r.x + r.width, viewport.x + viewport.width) - Math.max(r.x, viewport.x));
    const height = Math.max(0, Math.min(r.y + r.height, viewport.y + viewport.height) - Math.max(r.y, viewport.y));
    return {id, area: width * height};
  }).filter((entry) => Number.isFinite(entry.area) && entry.area > 0)
    .sort((a, b) => b.area - a.area || a.id.localeCompare(b.id));
  const chosen = candidates.slice(0, limit);
  for (const id of previous) {
    const old = candidates.find((entry) => entry.id === id);
    if (old && chosen.length && old.area >= chosen[0].area * hysteresis && !chosen.some((entry) => entry.id === id)) {
      chosen[chosen.length - 1] = old;
    }
  }
  return new Set(chosen.map((entry) => entry.id));
}
export function intersectViewport(rect, viewport) {
  if (!rect || !viewport) return 0;
  return Math.max(0, Math.min(rect.x+rect.width, viewport.x+viewport.width)-Math.max(rect.x,viewport.x))
    * Math.max(0, Math.min(rect.y+rect.height, viewport.y+viewport.height)-Math.max(rect.y,viewport.y));
}
