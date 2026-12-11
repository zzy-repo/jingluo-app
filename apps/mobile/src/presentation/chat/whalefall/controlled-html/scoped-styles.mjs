import cssTree from 'css-tree';
import {ALLOWED_HTML_TAGS, sanitizeInlineCss} from '@whalefall/renderer/core';

// Consume only inert metadata in an otherwise closed document shell. Its styles and body
// still pass the exact same gates as fragments. Never forward model-supplied meta to WebView.
export function unwrapDocument(source) {
  const doc = /^\s*(?:<!doctype\s+html\s*>\s*)?<html(?:\s+lang=(?:"[a-z0-9-]{1,32}"|'[a-z0-9-]{1,32}'))?\s*>\s*<head\s*>([\s\S]*?)<\/head\s*>\s*<body\s*>([\s\S]*?)<\/body\s*>\s*<\/html\s*>\s*$/i.exec(source);
  if (!doc) return {source, document:false};
  const head = doc[1].replace(/<meta\s+charset=(?:"utf-8"|'utf-8'|utf-8)\s*\/?>/gi, '')
    .replace(/<meta\s+name=(?:"viewport"|'viewport'|viewport)\s+content=(?:"width=device-width(?:,\s*initial-scale=1(?:\.0)?)?"|'width=device-width(?:,\s*initial-scale=1(?:\.0)?)?')\s*\/?>/gi, '')
    .replace(/<title\s*>[^<>]{0,512}<\/title\s*>/gi, '').trim();
  return head && !/^<style\s*>[^<>]*<\/style\s*>$/i.test(head) ? null : {source:head + doc[2], document:true};
}

const root = '#wf-preview-root', scope = 'wf-scoped-';
const name = /^[A-Za-z_][\w-]{0,62}$/;
const variable = /^--[a-z][\w-]{0,46}$/;
const color = /^#(?:[a-f\d]{3}|[a-f\d]{4}|[a-f\d]{6}|[a-f\d]{8})$/i;
const list = value => value?.toArray?.() ?? [];
const demand = condition => { if (!condition) throw new Error('CSS_SCOPE'); };

// Parse once with the pinned CSS AST parser. These checks are a scope/complexity policy,
// not a second CSS grammar. Only generated nodes plus the shared SDK's declarations escape.
export function scopedStyles(body, document = false) {
  if (body.length > 4096 || /[<>\\\x00]/.test(body)) return null;
  const constants = new Map();
  let selectors = 0, compounds = 0, declarations = 0, rules = 0, media = 0, astNodes = 0, rootDeclared = false;
  function selector(node) {
    demand(++selectors <= 48 && node.type === 'Selector');
    const chain = list(node.children);
    if (document && chain.length === 1 && chain[0].type === 'TypeSelector' && chain[0].name === 'body') return root;
    demand(chain.length > 0 && chain.length <= 20 && ++compounds <= 192);
    let steps = 1;
    return `${root} ${chain.map(n => {
      switch (n.type) {
        case 'WhiteSpace': demand(++steps <= 4 && ++compounds <= 192); return ' ';
        case 'TypeSelector': demand(n.name === '*' || ALLOWED_HTML_TAGS.has(n.name)); return n.name;
        case 'ClassSelector': demand(name.test(n.name)); return '.' + (n.name.startsWith(scope) ? n.name : scope + n.name);
        default: throw new Error('CSS_SELECTOR');
      }
    }).join('')}`;
  }
  function generate(nodes, nested = false) {
    return list(nodes).map(node => {
      if (node.type === 'Atrule') {
        const queries = list(list(node.prelude?.children)[0]?.children);
        const features = list(queries[0]?.children);
        const feature = features[0];
        demand(!nested && ++media <= 2 && node.name === 'media' && queries.length === 1 && features.length === 1 && feature?.type === 'MediaFeature' && ['min-width','max-width'].includes(feature.name) && feature.value?.type === 'Dimension' && /^\d{2,4}$/.test(feature.value.value) && feature.value.unit === 'px' && Number(feature.value.value) >= 160 && Number(feature.value.value) <= 1600);
        return `@media (${feature.name}:${feature.value.value}px){${generate(node.block?.children,true)}}`;
      }
      demand(++rules <= 40 && node.type === 'Rule' && node.prelude?.type === 'SelectorList');
      const heads = list(node.prelude.children), entries = list(node.block?.children);
      demand(heads.length > 0 && heads.length <= 8 && entries.length > 0 && (declarations += entries.length) <= 128);
      demand(entries.every(dec => dec.type === 'Declaration' && !dec.important && dec.value.type === 'Value'));
      if (cssTree.generate(node.prelude) === ':root') {
        demand(document && !nested && !rootDeclared && entries.length <= 12);
        rootDeclared = true;
        for (const {property,value} of entries) {
          const v = cssTree.generate(value);
          demand(variable.test(property) && color.test(v) && !constants.has(property));
          constants.set(property,v);
        }
        return '';
      }
      const css = sanitizeInlineCss(entries.map(({property,value}) => {
        const text = cssTree.generate(value).replace(/\bvar\((--[a-z][\w-]{0,46})\)/g, (_, key) => {
          demand(constants.has(key));
          return constants.get(key);
        });
        demand(!/var\s*\(|[{}<>\\]/i.test(text) && !property.startsWith('--'));
        return `${property}:${text}`;
      }).join(';'));
      demand(css.ok && !css.rejectedReasons.length && css.sanitizedCss && !Object.hasOwn(css.declarations,'opacity') && css.declarations.display !== 'none');
      return `${heads.map(selector).join(',')}{${css.sanitizedCss}}`;
    }).join('\n');
  }
  try {
    const sheet = cssTree.parse(body, {parseCustomProperty:true, onParseError: error => { throw error; }});
    cssTree.walk(sheet, node => demand(++astNodes <= 1400 && !['Raw','Url'].includes(node.type)));
    return generate(sheet.children);
  } catch {return null;}
}
