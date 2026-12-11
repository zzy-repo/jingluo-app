import React from 'react';
import Svg, { ClipPath, Defs, G, Path, Rect, Text as SvgText } from 'react-native-svg';
import { ScrollView, View } from 'react-native';
import { MATH_VECTOR_MAX_WIDTH_DP, MATH_VECTOR_MAX_HEIGHT_DP, isMathVector, mathVectorMetrics } from './math-vector-protocol.js';

function svgTransform(encoded) {
  return encoded ? encoded.replace(/(translate|scale):([^ ]+)/g, '$1($2)') : undefined;
}
const FONT_FAMILY = ['serif','sans-serif','monospace','serif'];
function nodesToElements(nodes, prefix) {
  return nodes.map((n,i) => {
    const key = `${prefix}.${i}`;
    switch(n[0]) {
      case 'g': return React.createElement(G,{key,transform:svgTransform(n[1])},nodesToElements(n[2],key));
      case 'p': return React.createElement(Path,{key,transform:svgTransform(n[1]),d:n[2],fill:'currentColor',stroke:'currentColor',strokeWidth:0});
      case 'r': return React.createElement(Rect,{key,x:n[1],y:n[2],width:n[3],height:n[4],fill:n[6]?'currentColor':'none',stroke:'currentColor',strokeWidth:n[5]});
      case 't': return React.createElement(SvgText,{key,transform:svgTransform(n[1]),fontSize:n[2],fontWeight:n[3]?'bold':'normal',fontFamily:FONT_FAMILY[n[4]],fill:'currentColor'},n[5]);
      case 'v': {
        const [,x,y,[minX,minY,width,height],children] = n;
        const clipId = `math-clip-${key.replace(/\./g,'-')}`;
        return React.createElement(G,{key},
          React.createElement(Defs,null,React.createElement(ClipPath,{id:clipId},React.createElement(Rect,{x,y,width,height}))),
          React.createElement(G,{clipPath:`url(#${clipId})`},
            React.createElement(G,{transform:`translate(${x-minX},${y-minY})`},nodesToElements(children,key))));
      }
      default: return null;
    }
  });
}

export function MathVectorFigure({vector,displayMode=true,widthPx,fontScale=1,theme='light',testID,defer=false}) {
  if (!isMathVector(vector)) return null;
  const metrics=mathVectorMetrics(vector.viewBox,displayMode,widthPx,fontScale);
  if (!metrics) return null;
  const [x,y,w,h]=vector.viewBox;
  const contentWidth=Math.min(metrics.naturalWidthPx,MATH_VECTOR_MAX_WIDTH_DP);
  if (defer) return React.createElement(View, {style:{width:Math.min(contentWidth,widthPx),height:metrics.heightPx}});
  const fg=theme==='dark'?'#E6E8EC':'#18191C';
  const svg=React.createElement(Svg,{width:contentWidth,height:metrics.heightPx,viewBox:`${x} ${y} ${w} ${h}`,preserveAspectRatio:'none',color:fg,accessibilityLabel:'数学公式'},nodesToElements(vector.nodes,'v'));
  const scroll=contentWidth>widthPx
    ? React.createElement(ScrollView,{horizontal:true,showsHorizontalScrollIndicator:true,nestedScrollEnabled:true,style:{width:widthPx,height:metrics.heightPx}},svg)
    : svg;
  return React.createElement(View,{testID,accessible:true,accessibilityRole:'image',style:{width:Math.min(contentWidth,widthPx),height:metrics.heightPx,alignSelf:displayMode?'stretch':'center',overflow:'hidden'}},scroll);
}
export { MATH_VECTOR_MAX_WIDTH_DP, MATH_VECTOR_MAX_HEIGHT_DP };
