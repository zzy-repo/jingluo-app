// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// RD-6（audit/domains/03-render.md）：`javascript:` / `data:` 链接没有 scheme 白名单。
// 现在不可利用只因「链接点了没反应」（RD-3）；**一旦接线打开链接，漏掉白名单就等于开了 XSS 入口**。
// 本文件把两件事钉死：
//   [1] 解析层：非 http/https 的链接**不再产出 link 节点**（文字保留，不可点）；
//   [2] 出口层：`isOpenableLinkUrl()` 是唯一判定，渲染层调用它做第二道拦截。
//
//   node tests/run-layer.mjs unit --case tests/unit/issue-2xx-link-scheme-whitelist.test.mjs --no-record
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const { toMdAst, isOpenableLinkUrl } = await loadTsModule('src/services/markdown/parse.ts')

const parse = (markdown) => toMdAst(markdown, { sources: undefined, disableLink: false })

/** 收集整棵树里的 link 节点 */
const linksOf = (root) => {
  const found = []
  const walk = (node) => {
    if (node.type === 'link') found.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(root)
  return found
}

const flatText = (node) =>
  typeof node.value === 'string' ? node.value : (node.children ?? []).map(flatText).join('')

test('isOpenableLinkUrl：只放行 http/https', () => {
  for (const ok of ['https://example.com/a', 'http://example.com', 'HTTPS://Example.com/x?y=1#z']) {
    assert.equal(isOpenableLinkUrl(ok), true, `应放行 ${ok}`)
  }
  for (const bad of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'about:blank',
    '//example.com/a',
    '',
    '   ',
    'https:/broken',
  ]) {
    assert.equal(isOpenableLinkUrl(bad), false, `不应放行 ${JSON.stringify(bad)}`)
  }
})

test('javascript: 链接不产生可点链接，但文字保留', () => {
  const root = parse('[点我](javascript:alert(1))')
  assert.equal(linksOf(root).length, 0, 'javascript: 不得留下 link 节点')
  assert.match(flatText(root), /点我/, '链接文字不能丢')
})

test('data: 链接不产生可点链接', () => {
  const root = parse('[x](data:text/html,<script>alert(1)</script>)')
  assert.equal(linksOf(root).length, 0)
})

test('混合输入：只留合法链接，非法的那条降级为文字', () => {
  const root = parse('[坏](javascript:alert(1)) 与 [好](https://example.com/doc)')
  const links = linksOf(root)
  assert.equal(links.length, 1, '只应留下 https 那一条')
  assert.equal(links[0].url, 'https://example.com/doc')
  const text = flatText(root)
  assert.match(text, /坏/)
  assert.match(text, /好/)
})

test('合法链接的 url 原样保留（不因为过滤而改写）', () => {
  const root = parse('[文档](https://example.com/a/b?c=1&d=2)')
  const links = linksOf(root)
  assert.equal(links.length, 1)
  assert.equal(links[0].url, 'https://example.com/a/b?c=1&d=2')
})

test('图片链接不受影响（image 只取 alt，不产生可点入口）', () => {
  const root = parse('![图](javascript:alert(1))')
  assert.equal(linksOf(root).length, 0)
})
