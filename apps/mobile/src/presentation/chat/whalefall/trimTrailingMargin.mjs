const trimmedNodeCache = new WeakMap();

const isVisibleBoxDecorated = (style) => {
  if (!style || typeof style !== 'object') return false;
  if (typeof style.backgroundColor === 'string' && style.backgroundColor !== 'transparent') {
    return true;
  }
  if (
    Number(style.borderWidth) > 0 ||
    Number(style.borderTopWidth) > 0 ||
    Number(style.borderBottomWidth) > 0 ||
    Number(style.borderLeftWidth) > 0 ||
    Number(style.borderRightWidth) > 0
  ) {
    return true;
  }
  if (Number(style.paddingBottom) > 0) {
    return true;
  }
  return false;
};

const isBlockShellNode = (node) =>
  typeof node?.nodeId === 'string' && node.nodeId.includes('/block-shell/');

function stripNodeTrailingMargin(node) {
  if (!node || typeof node !== 'object') {
    return node;
  }

  const cached = trimmedNodeCache.get(node);
  if (cached !== undefined) {
    return cached;
  }

  const style = node.style && typeof node.style === 'object' ? node.style : null;
  const blockShell = isBlockShellNode(node);
  const decorated = isVisibleBoxDecorated(style);

  if (decorated && !blockShell) {
    trimmedNodeCache.set(node, node);
    return node;
  }

  let nextStyle = style;
  let styleChanged = false;
  if (style !== null && typeof style.marginBottom === 'number' && style.marginBottom > 0) {
    nextStyle = Object.freeze({ ...style, marginBottom: 0 });
    styleChanged = true;
  }

  let nextChildren = node.children;
  let childrenChanged = false;
  if (Array.isArray(node.children) && node.children.length > 0 && !decorated) {
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      const child = node.children[i];
      if (child !== null && child !== undefined) {
        const trimmedChild = stripNodeTrailingMargin(child);
        if (trimmedChild !== child) {
          nextChildren = node.children.slice();
          nextChildren[i] = trimmedChild;
          childrenChanged = true;
        }
        break;
      }
    }
  }

  const result =
    !styleChanged && !childrenChanged
      ? node
      : Object.freeze({
          ...node,
          ...(styleChanged ? { style: nextStyle } : null),
          ...(childrenChanged ? { children: Object.freeze(nextChildren) } : null),
        });

  trimmedNodeCache.set(node, result);
  return result;
}

/**
 * 仅剥除消息末尾最后一块/末段排版容器自带的冗余 marginBottom，
 * 避免与外层助手动作行顶距叠加形成超大空白，同时完整保留中间段落与块间留白。
 */
export function stripTrailingMarginBottom(node) {
  return stripNodeTrailingMargin(node);
}
