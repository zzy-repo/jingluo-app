export const TABLE_INLINE_MIN_SCALE = 0.45;
export const MERMAID_MAX_INLINE_FIT_RATIO = 2.5;
export const MERMAID_MAX_INLINE_UPSCALE = 1.35;

/**
 * 计算自适应屏宽缩放比例：未超宽保持 1，超宽时按视口宽度缩小，并受 `minScale` 下限保护。
 */
export function computeFitScale(intrinsicWidth, viewportWidth, minScale = 0) {
  if (!(typeof intrinsicWidth === 'number' && Number.isFinite(intrinsicWidth) && intrinsicWidth > 0)) return 1;
  if (!(typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth > 0)) return 1;
  if (intrinsicWidth <= viewportWidth) return 1;
  const raw = viewportWidth / intrinsicWidth;
  return minScale > 0 ? Math.max(minScale, raw) : raw;
}

/**
 * 计算横纵双向等比 `contain` 适配尺寸，保证宽高同时适配进给定可用视口（支持 `maxScale` / `minScale` 限制）。
 */
export function computeContainBox(intrinsicWidth, intrinsicHeight, maxWidth, maxHeight, options = {}) {
  const safeMaxW = typeof maxWidth === 'number' && Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : 320;
  const safeMaxH = typeof maxHeight === 'number' && Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : 480;
  const safeW = typeof intrinsicWidth === 'number' && Number.isFinite(intrinsicWidth) && intrinsicWidth > 0 ? intrinsicWidth : safeMaxW;
  const safeH = typeof intrinsicHeight === 'number' && Number.isFinite(intrinsicHeight) && intrinsicHeight > 0 ? intrinsicHeight : 160;
  const maxScale = typeof options.maxScale === 'number' && Number.isFinite(options.maxScale) && options.maxScale > 0 ? options.maxScale : 1;
  const minScale = typeof options.minScale === 'number' && Number.isFinite(options.minScale) && options.minScale > 0 ? options.minScale : 0;

  const rawScale = Math.min(safeMaxW / safeW, safeMaxH / safeH);
  const capped = Math.min(maxScale, rawScale);
  const scale = minScale > 0 ? Math.max(minScale, capped) : capped;
  const width = Math.max(1, Math.round(safeW * scale));
  const height = Math.max(1, Math.round(safeH * scale));

  return Object.freeze({
    scale,
    width,
    height,
    overflowsWidth: width > safeMaxW + 0.5,
    overflowsHeight: height > safeMaxH + 0.5,
  });
}

/**
 * 计算等比缩小后容器视觉尺寸与居中变换偏移（使左上角精确对齐 (0, 0)）。
 */
export function computeScaledBox(intrinsicWidth, intrinsicHeight, viewportWidth, options = {}) {
  const minScale = typeof options.minScale === 'number' ? options.minScale : 0;
  const minHeight = typeof options.minHeight === 'number' ? options.minHeight : 1;
  const maxHeight = typeof options.maxHeight === 'number' ? options.maxHeight : 4096;
  const safeWidth = typeof intrinsicWidth === 'number' && Number.isFinite(intrinsicWidth) && intrinsicWidth > 0 ? intrinsicWidth : viewportWidth || 320;
  const safeHeight = typeof intrinsicHeight === 'number' && Number.isFinite(intrinsicHeight) && intrinsicHeight > 0 ? intrinsicHeight : 120;
  const scale = computeFitScale(safeWidth, viewportWidth, minScale);
  const visualWidth = Math.max(1, Math.round(safeWidth * scale));
  const visualHeight = Math.max(minHeight, Math.min(maxHeight, Math.round(safeHeight * scale)));
  const needsHorizontalScroll = typeof viewportWidth === 'number' && viewportWidth > 0 && visualWidth > viewportWidth + 0.5;
  const offsetX = -((safeWidth * (1 - scale)) / 2);
  const offsetY = -((safeHeight * (1 - scale)) / 2);
  return Object.freeze({
    scale,
    visualWidth,
    visualHeight,
    needsHorizontalScroll,
    offsetX,
    offsetY,
  });
}
