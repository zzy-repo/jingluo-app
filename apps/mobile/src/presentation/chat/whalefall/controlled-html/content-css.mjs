import cssTree from 'css-tree';

// One parse-and-policy path for sheets and inline declarations. Chromium owns CSS
// grammar interpretation/cascade; this pass only keeps the static resource profile.
const names = values => new Set(values.split(' '));
const functions = names('rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix linear-gradient radial-gradient conic-gradient repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient calc min max clamp var minmax repeat fit-content cubic-bezier steps translate translatex translatey translate3d scale scalex scaley rotate skew');
const pseudoClasses = names('root empty first-child last-child only-child nth-child nth-last-child first-of-type last-of-type only-of-type nth-of-type nth-last-of-type not hover active focus focus-within focus-visible lang');
const pseudoElements = names('before after first-letter first-line marker selection');
const deniedKeyword = names('fixed sticky subgrid');
const lengths = {px:1, pt:4/3, pc:16, in:96, cm:96/2.54, mm:96/25.4, q:96/101.6};
const relative = {em:64, rem:64, ex:128, ch:128, cap:64, ic:64, lh:64, rlh:64, vw:100, vh:100, vmin:100, vmax:100, fr:64, deg:3600, grad:4000, rad:64, turn:10, dpi:1200, dpcm:500, dppx:12, s:60, ms:60000};
const propertyRisk = /^(?:view-transition|scroll|perspective|filter|backdrop-filter|mask|clip|mix-blend-mode|background-blend-mode|will-change|offset|zoom|contain|content-visibility|counter|list-style-image|cursor|resize|font-size-adjust|font|column|columns|appearance|shape-outside|container)(?:-|$)/;
const propertyFontFamilyOrWeights = names('font-family font-size font-style font-weight font-variant font-variant-numeric');
const name = /^--[\w-]{1,63}$/;
const keyframeName = /^[A-Za-z_][\w-]{0,63}$/;
const list = children => children?.toArray() ?? [];
const insist = (condition, reason = 'HTML_CSS_UNSUPPORTED') => {if (!condition) throw new Error(reason);};
const budget = condition => insist(condition, 'HTML_CSS_BUDGET');
const dimension = node => {
  const n = Math.abs(Number(node.value)), unit = node.unit.toLowerCase();
  insist(Number.isFinite(n));
  if (Object.hasOwn(lengths, unit)) budget(n * lengths[unit] <= 4096);
  else {insist(Object.hasOwn(relative, unit)); budget(n <= relative[unit]);}
};

export function createCssPolicy(options = {}) {
  const silentExternalUrl = options?.silentExternalUrl === true;
  const onBlockedExternalUrl = typeof options?.onBlockedExternalUrl === 'function' ? options.onBlockedExternalUrl : null;
  let input = 0, nodes = 0, declarations = 0, rules = 0, selectors = 0, sheets = 0;
  const variables = new Map(), values = [];
  function declaration({property, value}) {
    budget(++declarations <= 320);
    const custom = property.startsWith('--'), lower = property.toLowerCase();
    insist(custom ? name.test(property) : /^[a-z][a-z0-9-]*$/.test(lower) &&
      (!propertyRisk.test(lower) || propertyFontFamilyOrWeights.has(lower)));
    const item = {cost:0, references:[]};
    function check(node, depth) {
      budget(depth <= 8 && ++item.cost <= 96);
      if (node.type === 'Function') {
        const fn = node.name.toLowerCase(), args = list(node.children).filter(n => n.type !== 'WhiteSpace');
        insist(functions.has(fn));
        if (fn === 'var') {
          insist(args[0]?.type === 'Identifier' && name.test(args[0].name) &&
            (args.length === 1 || args[1]?.type === 'Operator' && args[1].value === ','));
          item.references.push(args[0].name);
        }
        if (fn === 'repeat') {
          insist(args[1]?.type === 'Operator' && args[1].value === ',');
          if (args[0]?.type === 'Number') budget(Number.isInteger(Number(args[0].value)) && Number(args[0].value) >= 1 && Number(args[0].value) <= 24);
          else insist(args[0]?.type === 'Identifier' && ['auto-fit','auto-fill'].includes(args[0].name.toLowerCase()));
          // One track per repeat keeps explicit and auto-repeated grids bounded by the browser's track limit.
          insist(args.length === 3 && ['Dimension','Function'].includes(args[2].type) &&
            (args[2].type !== 'Function' || ['minmax','fit-content'].includes(args[2].name.toLowerCase())));
        }
      } else if (node.type === 'Dimension') dimension(node);
      else if (node.type === 'Percentage') budget(Math.abs(Number(node.value)) <= 400);
      else if (node.type === 'Number') budget(Math.abs(Number(node.value)) <= 4096);
      else if (node.type === 'String') budget(node.value.length <= 256);
      else if (node.type === 'Identifier') insist(!deniedKeyword.has(node.name.toLowerCase()));
      else insist(['Value','Hash','Operator','WhiteSpace','Brackets','Parentheses'].includes(node.type));
      for (const child of list(node.children)) check(child,depth+1);
    }
    insist(value.type === 'Value');
    check(value,0);
    // Avoid unbounded glyph surfaces from relative nesting, variables or math in font-size.
    if (lower === 'font-size') {
      const [size,...rest] = list(value.children);
      insist(!rest.length && size && (size.type === 'Dimension' &&
        ((Object.hasOwn(lengths,size.unit.toLowerCase()) && Number(size.value) * lengths[size.unit.toLowerCase()] <= 256) ||
          (size.unit.toLowerCase() === 'rem' && Number(size.value) <= 8)) ||
        size.type === 'Identifier' && /^(?:xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|inherit|initial|unset)$/.test(size.name)));
    }
    if (/^grid-(?:area|column|row)(?:-|$)/.test(lower)) {
      insist(!item.references.length);
      for (const n of list(value.children)) if(n.type === 'Number') budget(Math.abs(Number(n.value)) <= 96);
    }
    values.push(item);
    if (custom) {
      if (!variables.has(property)) variables.set(property, []);
      variables.get(property).push(item);
      budget(variables.size <= 64);
    }
  }
  function parse(text, context) {
    input += text.length;
    budget(input <= 20480 && text.length <= (context === 'stylesheet' ? 12288 : 1024));
    // No escapes or angle brackets in this profile. In particular nothing can
    // acquire an HTML raw-text closing tag during CSS generation.
    insist(!/[<>\\\0]/.test(text));
    let ast;
    try {ast = cssTree.parse(text,{context,parseCustomProperty:true,onParseError:error=>{throw error;}});}
    catch {throw new Error('HTML_CSS_PARSE');}
    if (silentExternalUrl) {
      cssTree.walk(ast, {
        enter(node, item, listRef) {
          if (!listRef) return;
          if (node.type === 'Atrule' && node.name.toLowerCase() === 'import') {
            onBlockedExternalUrl?.();
            listRef.remove(item);
            return cssTree.walk.skip;
          }
          if (node.type === 'Declaration') {
            let hasUrl = false;
            cssTree.walk(node, child => { if (child.type === 'Url') hasUrl = true; });
            if (hasUrl) {
              onBlockedExternalUrl?.();
              listRef.remove(item);
              return cssTree.walk.skip;
            }
          }
        },
      });
    }
    cssTree.walk(ast,node=>{
      budget(++nodes <= 5200);
      insist(!['Raw','Url'].includes(node.type));
      if (node.type === 'Rule') {
        budget(++rules <= 80);
        insist(node.prelude?.type === 'SelectorList');
      }
      if (node.type === 'Selector') {
        budget(++selectors <= 128 && list(node.children).length <= 16);
      }
      if (node.type === 'PseudoClassSelector') insist(pseudoClasses.has(node.name.toLowerCase()));
      if (node.type === 'PseudoElementSelector') insist(pseudoElements.has(node.name.toLowerCase()) && !node.children);
      if (node.type === 'Atrule') {
        const atName = node.name.toLowerCase();
        insist((atName === 'media' || atName === 'keyframes' || atName === '-webkit-keyframes') && node.prelude?.type === 'AtrulePrelude' && node.block?.type === 'Block');
        if (atName === 'keyframes' || atName === '-webkit-keyframes') {
          const prelude = list(node.prelude.children).filter(n => n.type !== 'WhiteSpace');
          insist(prelude.length === 1 && prelude[0].type === 'Identifier' && keyframeName.test(prelude[0].name));
        }
      }
      if (node.type === 'MediaQueryList') budget(list(node.children).length <= 6);
      if (node.type === 'MediaQuery') budget(list(node.children).length <= 12);
      if (node.type === 'MediaFeature' && node.value?.type === 'Dimension') dimension(node.value);
      if (node.type === 'Declaration') declaration(node);
    });
    // css-tree is the sole formatter. Browser-native variables, priorities,
    // selectors and declaration order are passed through, never substituted.
    const result = cssTree.generate(ast);
    insist(!/[<>\\\0]/.test(result));
    return result;
  }
  return {
    inline: text=>parse(text,'declarationList'),
    sheet: text=>{budget(++sheets <= 6); return parse(text,'stylesheet');},
    finish() {
      // Conservative worst case across cascade alternatives, counting each var
      // occurrence and fallback. The browser resolves the values, not the host.
      const active = new Set(), cache = new Map();
      const cost = item=>item.references.reduce((sum,key)=>sum+variableCost(key),item.cost);
      function variableCost(key) {
        if (cache.has(key)) return cache.get(key);
        budget(!active.has(key) && active.size < 12);
        active.add(key);
        const max = Math.max(0,...(variables.get(key) ?? []).map(cost));
        budget(max <= 384);
        active.delete(key);
        cache.set(key,max);
        return max;
      }
      let expanded = 0;
      for(const value of values) {const n = cost(value); expanded += n; budget(n <= 384 && expanded <= 12000);}
    },
  };
}
