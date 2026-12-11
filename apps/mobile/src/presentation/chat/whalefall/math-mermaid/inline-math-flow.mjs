import { isNativeFastSubset } from './offline-math.js';

const plainGroup = (node, name) => node.kind === 'container' && node.nodeId.includes(`/${name}/`);

function formulaText(node) {
  if (node.kind === 'text' && node.nodeId.includes('/math-text/')) return node.text;
  if (!plainGroup(node, 'math-group')) return null;
  const children = node.children.map(formulaText);
  return children.includes(null) ? null : children.join('');
}

// Keep structured formulas in their existing layout. This projection reuses
// SDK-produced glyphs/styles and merges multi-span inline flows into a single
// native <Text> tree so bold/italic/code/link spans never break onto new lines
// under RN Yoga flex-wrap layout.
export function collectInlineMathFlow(node) {
  if (node?.style?.justifyContent !== undefined) return null;
  const parts = [];
  let hasFormula = false;
  let hasStructuredSpan = false;
  function append(child, activeIntent = null) {
    if (child.kind === 'text' && !child.style?.transform) {
      parts.push({
        id: child.nodeId,
        text: child.text,
        style: child.style ?? {},
        selectable: child.selectable,
        ...(activeIntent ? { intent: activeIntent } : {}),
      });
      return true;
    }
    if (plainGroup(child, 'inline-break')) {
      hasStructuredSpan = true;
      return true;
    }
    if (plainGroup(child, 'inline-group')) {
      hasStructuredSpan = true;
      return child.children.every((nested) => append(nested, activeIntent));
    }
    if (child.kind === 'pressable' && child.role === 'link' && child.intent?.type === 'open-link' && Array.isArray(child.children)) {
      hasStructuredSpan = true;
      return child.children.every((nested) => append(nested, child.intent));
    }
    if (child.kind !== 'math' || child.display !== 'inline' || child.status === 'fallback-source' ||
      !isNativeFastSubset(child.rawLatex) || /[{}^_]|\\(?:frac|sqrt)\b/.test(child.rawLatex)) return false;
    const glyphs = child.children.map(formulaText);
    if (glyphs.includes(null) || glyphs.join('').length === 0) return false;
    hasFormula = true;
    parts.push({ id: child.nodeId, text: glyphs.join(''), style: { fontStyle: 'italic' }, selectable: true });
    return true;
  }
  const ok = Array.isArray(node?.children) && node.children.every((child) => append(child, null));
  if (!ok || parts.length === 0) return null;
  return hasFormula || hasStructuredSpan || parts.length > 1 ? parts : null;
}
