import { toPlatformElement } from '@whalefall/renderer/native';

const platformElementWeakCache = new WeakMap();

/**
 * 切片/块投影节点级 O(1) WeakMap 记忆化（纯 L0 可测）：
 * 当 ContentSurface 对未变更自然段返回同一冻结 viewNode 且 rowPrimitives 引用未变时，
 * 直接复用已桥接的 ReactNode，跳过整棵子树 `toPlatformElement` 递归分配与 React diff。
 */
export function projectCachedPlatformNode(node, rowPrimitives) {
  if (node === null || typeof node !== 'object' || rowPrimitives === null || typeof rowPrimitives !== 'object') {
    return toPlatformElement(node, rowPrimitives);
  }
  let byPrimitives = platformElementWeakCache.get(node);
  if (byPrimitives !== undefined && byPrimitives.has(rowPrimitives)) {
    return byPrimitives.get(rowPrimitives);
  }
  const built = toPlatformElement(node, rowPrimitives);
  if (byPrimitives === undefined) {
    byPrimitives = new WeakMap();
    platformElementWeakCache.set(node, byPrimitives);
  }
  byPrimitives.set(rowPrimitives, built);
  return built;
}
