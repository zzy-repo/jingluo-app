import {parse} from './vendor/parse5-7.3.0.generated.mjs';
import {ALLOWED_HTML_TAGS, hasRenderableHtml, sanitizeStaticHtml, sanitizeSvg} from '@whalefall/renderer/core';
import {createCssPolicy} from './content-css.mjs';

const admitted = new WeakSet();
const prefix = 'wf-scoped-';
const slotPrefix = 'wf-html-slot-';
const assetPrefix = 'wf-asset-slot-';
const forbid = values => new Set(values);
const blocked = forbid('script iframe object embed template noscript noembed noframes portal base link meta style form input button textarea select option optgroup fieldset legend label output audio video source track picture canvas frame frameset applet param'.split(' '));
const scriptLikeTags = forbid('script iframe object embed frame frameset applet portal base'.split(' '));
const voidTags = forbid('area base br col embed hr img input link meta param source track wbr'.split(' '));
const globals = forbid('class id title role lang dir hidden tabindex accesskey draggable translate slot'.split(' '));
const attributes = forbid('alt width height colspan rowspan scope abbr headers start reversed value datetime cite open type'.split(' '));
const prefixAttrs = ['aria-','data-'];
const refAttribute = /^(?:href|src|srcset|action|formaction|poster|xlink:href)$/i;
const externalUri = /^\s*(?:https?:|\/\/)/i;
const scriptUri = /^\s*(?:javascript|vbscript):/i;
const reject = diagnostic => Object.freeze({diagnostic});
const insist = (condition,reason='HTML_CSS_SELECTOR')=>{if(!condition)throw new Error(reason);};
const allow = (html, images=[], nativeSvg=null, telemetry=null) => {
  const value = telemetry
    ? Object.freeze({html, images:Object.freeze(images), nativeSvg, telemetry:Object.freeze(telemetry)})
    : Object.freeze({html, images:Object.freeze(images), nativeSvg});
  admitted.add(value);
  return value;
};
export const isAdmittedControlledDocument = value => admitted.has(value);
const safeTag = name => ALLOWED_HTML_TAGS.has(name) && !blocked.has(name);
const visibleText = value => value.replace(/[\s\u200b-\u200f\u202a-\u202e\ufeff]/g,'').length > 0;

function toTree(source,css,options={}) {
  const silent = options?.mode === 'silent';
  const telemetry = options?.telemetry ?? { strippedScriptCount: 0, blockedExternalResourceCount: 0 };
  const parsed=parse(source,{scriptingEnabled:false,sourceCodeLocationInfo:true});
  const html=parsed.childNodes.find(n=>n.tagName==='html');
  const head=html?.childNodes.find(n=>n.tagName==='head');
  const body=html?.childNodes.find(n=>n.tagName==='body');
  if(html&&!body) return reject('HTML_DOCUMENT_BODY_MISSING');
  const bodyNodes=body?.childNodes ?? parsed.childNodes.filter(n=>n!==html&&n.nodeName!=='#documentType');
  const styleNodes=[],inlineStyles=[];
  const visit=(node,parentStyle=null)=>{
    if(node.nodeName==='#documentType'||node.nodeName==='#comment') return null;
    if(node.nodeName==='#text') return {text:node.value};
    if(!node.tagName) return reject('HTML_MARKUP_UNSUPPORTED');
    const tag=node.tagName.toLowerCase();
    if(tag==='svg') {
      const location=node.sourceCodeLocation;
      if(!location?.startTag||!location?.endTag)return reject('HTML_SVG_UNSUPPORTED');
      const safe=sanitizeSvg(source.slice(location.startOffset,location.endOffset));
      if(safe.status!=='ok'||safe.rejectedReasons.length)return reject(safe.diagnosticCode??'HTML_SVG_REJECTED');
      if(/\s(?:xlink:)?href\s*=\s*["']?\s*(?!#)/i.test(safe.sanitizedSvg)||/url\(\s*(?!["']?#)/i.test(safe.sanitizedSvg))return reject('HTML_SVG_LOCAL_REFERENCE_UNSUPPORTED');
      let drawn=false;
      const draw=part=>{if(part?.kind!=='element'||['defs','clipPath','mask','pattern','symbol'].includes(part.tagName))return;if(['path','rect','circle','ellipse','line','polygon','polyline','text','use'].includes(part.tagName))drawn=true;part.children.forEach(draw);};draw(safe.ast);
      return drawn?{svg:safe.sanitizedSvg}:reject('HTML_SVG_EMPTY_CONTENT');
    }
    if(tag==='img') {
      const attrs=Object.fromEntries((node.attrs??[]).map(a=>[a.name.toLowerCase(),a.value]));
      const validAuthorized = !Object.keys(attrs).some(k=>!['src','alt'].includes(k))
        && /^((?:whalefall-asset|asset):\/\/[A-Za-z0-9._/-]{1,96})$/.test(attrs.src??'')
        && (attrs.alt??'').length<=120;
      if(!validAuthorized) {
        if(silent) {
          if(scriptUri.test(attrs.src??'')) telemetry.strippedScriptCount += 1;
          else telemetry.blockedExternalResourceCount += 1;
          return null;
        }
        return reject('HTML_IMAGE_UNSUPPORTED');
      }
      return {tag:'img',attrs,children:[]};
    }
    if(tag==='style') {
      if(styleNodes.length>=6 || (node.attrs?.length??0)) return reject('HTML_STYLE_UNSUPPORTED');
      const css=(node.childNodes??[]).filter(n=>n.nodeName==='#text').map(n=>n.value).join('');
      if(css.length===0 || css.length>12288) return silent ? null : reject('HTML_STYLE_UNSUPPORTED');
      styleNodes.push(css);return null;
    }
    if(blocked.has(tag)||!safeTag(tag)) {
      if(silent) {
        if(scriptLikeTags.has(tag)) telemetry.strippedScriptCount += 1;
        else if(tag==='link') {
          const hrefAttr=(node.attrs??[]).find(a=>a.name.toLowerCase()==='href');
          if(hrefAttr && externalUri.test(hrefAttr.value)) telemetry.blockedExternalResourceCount += 1;
        }
        return null;
      }
      return reject(`HTML_TAG_UNSUPPORTED:${tag}`);
    }
    const attrs=Object.create(null),generatedClasses=[];
    for(const attr of node.attrs??[]) {
      const key=attr.name.toLowerCase();
      if(Object.hasOwn(attrs,key)) {
        if(silent) continue;
        return reject('HTML_ATTRIBUTE_UNSUPPORTED');
      }
      if(key.startsWith('on')) {
        if(silent) { telemetry.strippedScriptCount += 1; continue; }
        return reject('HTML_ATTRIBUTE_UNSUPPORTED');
      }
      if(refAttribute.test(key)) {
        if(silent) {
          if(scriptUri.test(attr.value)) { telemetry.strippedScriptCount += 1; continue; }
          if(tag==='a' && key==='href') continue;
          if(externalUri.test(attr.value)) telemetry.blockedExternalResourceCount += 1;
          continue;
        }
        return reject('HTML_ATTRIBUTE_UNSUPPORTED');
      }
      if(key==='style') {
        if(attr.value.length>1024) return reject('HTML_ATTRIBUTE_UNSUPPORTED');
        try {
          const rule=css.inline(attr.value);
          if(rule) {
            const className=`html-inline-${inlineStyles.length}`;
            if(inlineStyles.length>=128)return reject('HTML_CSS_BUDGET');
            inlineStyles.push({className,rule});
            generatedClasses.push(className);
          }
        } catch(error){return reject(error.message||'HTML_CSS_UNSUPPORTED');}
        continue;
      }
      if(!globals.has(key)&&!prefixAttrs.some(pre=>key.startsWith(pre))&&!attributes.has(key)) {
        if(silent) continue;
        return reject('HTML_ATTRIBUTE_UNSUPPORTED');
      }
      if(key==='id') {
        if(!/^[A-Za-z][\w:.-]{0,63}$/.test(attr.value)) return silent ? null : reject('HTML_ATTRIBUTE_UNSUPPORTED');
        attrs.id='wf-static-'+attr.value;
      } else if(key==='class') {
        const tokens=attr.value.trim().split(/\s+/).filter(Boolean);
        if(!tokens.length||tokens.length>24||tokens.some(x=>!/^[A-Za-z_][\w-]{0,62}$/.test(x)||x.startsWith('wf-'))) return reject('HTML_ATTRIBUTE_UNSUPPORTED');
        attrs.class=tokens.map(x=>prefix+x).join(' ');
      } else if(prefixAttrs.some(pre=>key.startsWith(pre))) {
        if(attr.value.length>512||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(attr.value)) return reject('HTML_ATTRIBUTE_UNSUPPORTED');
        attrs[key]=attr.value;
      } else {
        if(attr.value.length>512) return reject('HTML_ATTRIBUTE_UNSUPPORTED');
        if(['colspan','rowspan'].includes(key)&&(!['td','th'].includes(tag)||!/^[1-9]\d{0,2}$/.test(attr.value)||Number(attr.value)>(key==='rowspan'?100:20))) return reject('HTML_ATTRIBUTE_UNSUPPORTED');
        if(['width','height'].includes(key)&&(!/^[1-9]\d{0,3}$/.test(attr.value)||Number(attr.value)>4096)) return reject('HTML_ATTRIBUTE_UNSUPPORTED');
        if(['tabindex','start','value'].includes(key)&&!/^-?\d{1,4}$/.test(attr.value)) return reject('HTML_ATTRIBUTE_UNSUPPORTED');
        if(['datetime','cite'].includes(key)) return reject('HTML_ATTRIBUTE_UNSUPPORTED');
        attrs[key]=attr.value;
      }
    }
    if(generatedClasses.length) attrs.class=[attrs.class,...generatedClasses].filter(Boolean).join(' ');
    if(attrs.id && attrs.class) return reject('HTML_ID_CLASS_UNSUPPORTED');
    const children=[];
    for(const child of node.childNodes??[]) {
      const value=visit(child,tag);
      if(value?.diagnostic) return value;
      if(value) children.push(value);
    }
    if(voidTags.has(tag)&&children.length) return reject('HTML_VOID_ELEMENT_INVALID');
    return {tag,attrs,children};
  };
  const nodes=[];
  for(const node of bodyNodes) {
    const value=visit(node);
    if(value?.diagnostic) return value;
    if(value) nodes.push(value);
  }
  // <head> carries only inert standard metadata; styles in head use the same CSS strategy.
  for(const node of head?.childNodes??[]) {
    if(node.nodeName==='#text'||node.nodeName==='#comment') continue;
    const headTag = node.tagName?.toLowerCase?.();
    if(headTag==='style') {const value=visit(node);if(value?.diagnostic)return value;}
    else if(headTag==='title'||headTag==='meta') continue;
    else if(silent) {
      if(scriptLikeTags.has(headTag)) telemetry.strippedScriptCount += 1;
      else if(headTag==='link') {
        const hrefAttr=(node.attrs??[]).find(a=>a.name.toLowerCase()==='href');
        if(hrefAttr && externalUri.test(hrefAttr.value)) telemetry.blockedExternalResourceCount += 1;
      }
    } else return reject('HTML_HEAD_UNSUPPORTED');
  }
  return {nodes,styleNodes,inlineStyles,telemetry};
}

function emit(node){
  if(Object.hasOwn(node,'text')) return escapeText(node.text);
  if(Object.hasOwn(node,'svg')) return node.svg;
  if(Object.hasOwn(node,'htmlSlot')) return node.htmlSlot;
  const attrs=Object.entries(node.attrs).map(([key,value])=>` ${key}="${escapeAttr(value)}"`).join('');
  if(voidTags.has(node.tag)) return `<${node.tag}${attrs}>`;
  return `<${node.tag}${attrs}>${node.svgSlot??node.children.map(emit).join('')}</${node.tag}>`;
}
const escapeText=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const escapeAttr=s=>escapeText(s).replace(/"/g,'&quot;');
function replaceImages(source,tree) {
  const images=[],drawings=[];let nodes=0;
  const walk=node=>{
    if(Object.hasOwn(node,'svg')) {
      if(drawings.length>=4)throw new Error('HTML_SVG_EMBED_BUDGET');
      const id=drawings.length;drawings.push(node.svg);node.htmlSlot=`<span class="${slotPrefix}${id}"></span>`;delete node.svg;delete node.tag;delete node.attrs;delete node.children;return;
    }
    if(Object.hasOwn(node,'text')) {nodes+=Math.ceil(node.text.length/256);return;}
    if(++nodes>600) throw new Error('HTML_NODE_BUDGET');
    if(node.tag==='img') {
      if(images.length>=2 || node.attrs.src===undefined || Object.keys(node.attrs).some(x=>x!=='src'&&x!=='alt')) throw new Error('HTML_IMAGE_UNSUPPORTED');
      const match=/^(?:whalefall-asset|asset):\/\/[A-Za-z0-9._/-]{1,96}$/.exec(node.attrs.src);
      if(!match) throw new Error('HTML_IMAGE_UNSUPPORTED');
      const alt=node.attrs.alt??'';if(alt.length>120)throw new Error('HTML_IMAGE_UNSUPPORTED');
      const id=images.length, slot=`<span class="${prefix}${assetPrefix}${id}"></span>`;
      node.tag='span';node.attrs={class:`${assetPrefix}${id}`};node.children=[];images.push({ref:match[0],alt,slot});return;
    }
    for(const child of node.children) walk(child);
  };
  for(const node of tree.nodes)walk(node);
  if(nodes>5000)throw new Error('HTML_NODE_BUDGET');
  return {html:tree.nodes.map(emit).join(''),images,drawings};
}
function buildStyles(tree,css) {
  const blocks=[...tree.styleNodes];
  if(blocks.length>6)return null;
  const rules=[];
  for(const source of blocks) {
    const normalized=css.sheet(source);
    if(!normalized.trim()) continue;
    // Document isolation supplies the stylesheet boundary. Prefix only simple
    // selectors; preserve CSS AST semantics and CSS-native pseudo/attribute state.
    const ast=cssTreeParse(normalized);
    cssTreeWalk(ast, {
      enter(node) {
        if (node.type !== 'Rule') return;
        const atName = this.atrule?.name?.toLowerCase();
        if (atName === 'keyframes' || atName === '-webkit-keyframes') {
          node.prelude.children.forEach(selector => {
            selector.children.forEach(part => {
              if (part.type === 'Percentage') {
                const n = Number(part.value);
                insist(Number.isFinite(n) && n >= 0 && n <= 100, 'HTML_CSS_SELECTOR');
              } else if (part.type === 'TypeSelector') {
                insist(['from', 'to'].includes(part.name.toLowerCase()), 'HTML_CSS_SELECTOR');
              } else if (part.type !== 'WhiteSpace') {
                throw new Error('HTML_CSS_SELECTOR');
              }
            });
          });
          return;
        }
        node.prelude.children.forEach(selector=>{
          selector.children.forEach(part=>{
            if(part.type==='ClassSelector') {
              if(part.name.startsWith('wf-')) throw new Error('HTML_CSS_SELECTOR');
              part.name=prefix+part.name;
            } else if(part.type==='IdSelector') {
              if(part.name.startsWith('wf-')) throw new Error('HTML_CSS_SELECTOR');
              part.name='wf-static-'+part.name;
            } else if(part.type==='AttributeSelector') throw new Error('HTML_CSS_SELECTOR');
            else if(!['TypeSelector','WhiteSpace','Combinator','PseudoClassSelector','PseudoElementSelector'].includes(part.type)) throw new Error('HTML_CSS_SELECTOR');
            if(part.type==='TypeSelector') insist(ALLOWED_HTML_TAGS.has(part.name.toLowerCase())||part.name==='*'||['html','body'].includes(part.name.toLowerCase()),'HTML_CSS_SELECTOR');
          });
          const first=selector.children.first;
          if(first?.type==='TypeSelector'&&first.name==='body') {
            selector.children.clear();selector.children.appendData({type:'IdSelector',name:'wf-preview-root'});
          } else selector.children.prependData({type:'Combinator',name:' '}).prependData({type:'IdSelector',name:'wf-preview-root'});
        });
      },
    });
    rules.push(cssTreeGenerate(ast));
  }
  for(const {className,rule} of tree.inlineStyles) rules.push(`#wf-preview-root .wf-scoped-${className}{${rule}}`);
  css.finish();
  return rules.join('\n');
}
import cssTree from 'css-tree';
const cssTreeParse=text=>cssTree.parse(text,{parseCustomProperty:true,onParseError:error=>{throw error;}});
const cssTreeWalk=(ast,fn)=>cssTree.walk(ast,fn);
const cssTreeGenerate=ast=>cssTree.generate(ast);

// A small, self-contained shape document can use a native SVG view. Complex
// documents and SVG in HTML continue through the existing controlled viewer.
const nativeShapeTags = new Set(['g','path','rect','circle','ellipse','line','polygon','polyline']);
const nativeShapeAttrs = new Set(['fill','stroke','stroke-width','stroke-linecap','stroke-linejoin','opacity','fill-opacity','stroke-opacity','fill-rule','d','points','x','y','x1','y1','x2','y2','cx','cy','r','rx','ry','width','height']);
function simpleNativeSvg(result) {
  const {ast, sanitizedSvg} = result;
  if (sanitizedSvg.length > 4096 || ast.tagName !== 'svg') return null;
  const {viewBox, width, height, ...rest} = ast.attributes;
  if (Object.keys(rest).some(key => key !== 'xmlns')) return null;
  const dimensions = (viewBox ?? '').trim().split(/[ ,]+/).map(Number);
  if (dimensions.length !== 4 || !dimensions.every(Number.isFinite) || dimensions[2] <= 0 || dimensions[3] <= 0) return null;
  const ratio = dimensions[3] / dimensions[2];
  if (ratio < .125 || ratio > 2) return null;
  const intrinsicWidth = width === undefined || width === '100%' ? null : Number(width);
  if (intrinsicWidth !== null && (!Number.isFinite(intrinsicWidth) || intrinsicWidth <= 0)) return null;
  if (height !== undefined && (intrinsicWidth === null || Math.abs(Number(height) - intrinsicWidth * ratio) > 1 || !Number.isFinite(Number(height)))) return null;
  let count = 0;
  const allowed = node => node.kind === 'text' ? !node.text.trim() : (
    ++count <= 24 && nativeShapeTags.has(node.tagName) && Object.entries(node.attributes).every(([key,value]) =>
      nativeShapeAttrs.has(key) && !/(?:url\(|var\(|currentColor)/i.test(value)) && node.children.every(allowed)
  );
  return ast.children.every(allowed) && count > 0 ? Object.freeze({ratio, intrinsicWidth}) : null;
}

export function admitControlledDocument(type,source,options={}){
  const silent = options?.mode === 'silent';
  if(typeof source!=='string'||source.length>32768||source.includes('\0'))return reject('RICH_INPUT_INVALID');
  if(type==='svg') {
    const result=sanitizeSvg(source);
    if(result.status!=='ok'||result.rejectedReasons.length)return reject(result.diagnosticCode??'SVG_REJECTED');
    let drawn=false;
    const visit=node=>{if(node?.kind!=='element'||['defs','clipPath','mask','pattern','symbol'].includes(node.tagName))return;if(['path','rect','circle','ellipse','line','polygon','polyline','text','use'].includes(node.tagName))drawn=true;node.children.forEach(visit);};visit(result.ast);
    return drawn?allow(result.sanitizedSvg, [], simpleNativeSvg(result), silent ? { strippedScriptCount: 0, blockedExternalResourceCount: 0 } : null):reject('SVG_EMPTY_CONTENT');
  }
  if(type!=='html')return reject('RICH_INPUT_INVALID');
  try {
    const telemetry = { strippedScriptCount: 0, blockedExternalResourceCount: 0 };
    const css=createCssPolicy({
      silentExternalUrl: silent,
      onBlockedExternalUrl: () => { telemetry.blockedExternalResourceCount += 1; },
    });
    const tree=toTree(source,css,{mode: silent ? 'silent' : 'strict', telemetry});
    if(tree?.diagnostic)return tree;
    const {html,images,drawings}=replaceImages(source,tree);
    const styles=buildStyles(tree,css);
    if(styles===null)return reject('HTML_CSS_UNSUPPORTED');
    if(images.length===0&&drawings.length===0&&!hasRenderableHtml(sanitizeStaticHtml(html).ast)) return reject('HTML_EMPTY_CONTENT');
    const result=sanitizeStaticHtml(html,{strictInlineStyles:true});
    if(result.status!=='ok'||result.rejectedReasons.length||result.strippedTags.length)return reject(result.diagnosticCode??'HTML_SEMANTIC_LOSS');
    let safeHtml=result.sanitizedHtml;
    for(let i=0;i<drawings.length;i++) {
      const slot=`<span class="${prefix}${slotPrefix}${i}"></span>`;
      if(safeHtml.split(slot).length!==2)return reject('HTML_SVG_SLOT_NOT_PRESERVED');
      safeHtml=safeHtml.replace(slot,()=>drawings[i]);
    }
    return allow(`<style>${styles}</style>${safeHtml}`,images,null,silent ? telemetry : null);
  } catch(error) {return reject(error?.message&&/^(HTML_|CSS_)/.test(error.message)?error.message:'HTML_POLICY_REJECTED');}
}
