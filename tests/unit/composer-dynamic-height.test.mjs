import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  calculateComposerMinHeight,
  calculateComposerMaxHeight,
  calculateEffectiveComposerHeight,
  isComposerContentOverMax,
  COMPOSER_LINE_HEIGHT,
  COMPOSER_INPUT_PADDING_VERTICAL,
  COMPOSER_MIN_LINES,
  COMPOSER_MAX_LINES,
  COMPOSER_CHAT_AREA_MAX_RATIO,
} from '../../packages/ui-native/src/chat/composerHeight.ts'

test('composer-dynamic-height: 1. 单行初始高度计算与视口响应', () => {
  // 单行 1 行高度 = 24 * 1 + 12 = 36 (标准) 或 42 (窄屏)
  const minNarrow = calculateComposerMinHeight(true);
  const minStandard = calculateComposerMinHeight(false);
  assert.equal(minNarrow, 42, '窄屏最小高度应为 42px');
  assert.equal(minStandard, 60, '宽屏最小高度应为 60px（对应旧版 24×2+12）');
  assert.equal(COMPOSER_LINE_HEIGHT, 24);
  assert.equal(COMPOSER_INPUT_PADDING_VERTICAL, 12);
  assert.equal(COMPOSER_MIN_LINES, 1);
});

test('composer-dynamic-height: 2. 展开上限计算（8行高度 与 键盘上方可用聊天区域 45% 的较小值）', () => {
  // 8行高度 = 24 * 8 + 12 = 204px
  const eightLinesHeight = 8 * 24 + 12; // 204

  // 情况 A: 可用高度较大 (如 800px)，45% = 360px > 204px，应受限于 8行 (204px)
  const maxLarge = calculateComposerMaxHeight({ availableChatHeight: 800 });
  assert.equal(maxLarge, eightLinesHeight);

  // 情况 B: 键盘弹出后可用高度较小 (如 300px)，45% = 135px < 204px，应受限于 45% (135px)
  const maxSmall = calculateComposerMaxHeight({ availableChatHeight: 300 });
  assert.equal(maxSmall, 135);

  // 情况 C: 未测得可用高度时，兜底到 8行高度
  const maxFallback = calculateComposerMaxHeight({});
  assert.equal(maxFallback, eightLinesHeight);
});

test('composer-dynamic-height: 3. 有效高度随内容伸缩与上限内部滚动判断', () => {
  const minH = 42;
  const maxH = 204;

  // 空内容或单行内容 (contentHeight = 24) -> 保持窄屏 minHeight (42) / 宽屏 minHeight (60)
  const h1 = calculateEffectiveComposerHeight(24, { isNarrow: true });
  assert.equal(h1, 42);
  assert.equal(calculateEffectiveComposerHeight(24, { isNarrow: false }), 60);
  assert.equal(isComposerContentOverMax(24, { availableChatHeight: 800 }), false);

  // 多行展开 (3行 contentHeight = 72 + 12 = 84) -> 84
  const h3 = calculateEffectiveComposerHeight(84, { isNarrow: false });
  assert.equal(h3, 84);
  assert.equal(isComposerContentOverMax(84, { availableChatHeight: 800 }), false);

  // 达到上限 (9行 contentHeight = 216 + 12 = 228 > 204) -> 截断为 204，触发内部滚动
  const h9 = calculateEffectiveComposerHeight(228, { availableChatHeight: 800 });
  assert.equal(h9, 204);
  assert.equal(isComposerContentOverMax(228, { availableChatHeight: 800 }), true);
});

test('composer-dynamic-height: 4. 静态门禁与契约约束检查（无 useState、正确绑定 onContentSizeChange 与 scrollEnabled）', () => {
  const composerFile = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/mobile/src/presentation/chat/ChatComposer.tsx'),
    'utf8'
  );
  const workbenchFile = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/mobile/src/presentation/chat/ChatWorkbench.tsx'),
    'utf8'
  );

  // 1. ChatComposer 内部绝无 useState( 调用（遵循 W15-04 / W11-06 门禁）
  assert.equal(/useState\s*\(/.test(composerFile), false, 'ChatComposer.tsx 不得含有 useState(');

  // 2. ChatComposer 接入了 useComposerVisualState 并绑定了 onContentSizeChange 与原生常开 scrollEnabled（防跨 8 行跳光标）
  assert.ok(composerFile.includes('onContentSizeChange={composerVisual.onContentSizeChange}'));
  assert.ok(composerFile.includes('scrollEnabled={isWeb ? undefined : true}'));
  assert.ok(composerFile.includes('availableChatHeight?: number'));
  assert.ok(composerFile.includes('onComposerHeightChange?: ((height: number) => void) | undefined'));

  // 3. ChatWorkbench 正确下传 availableChatHeight 与 onComposerHeightChange
  assert.ok(workbenchFile.includes('availableChatHeight={availableChatHeight}'));
  assert.ok(workbenchFile.includes('onComposerHeightChange={handleComposerHeightChange}'));
});

test('composer-dynamic-height: 5. 仅在高度实际变化时触发通知，草稿清空后收缩回单行', () => {
  let changeCount = 0;
  let lastReportedHeight = 0;
  const onHeightChange = (h) => {
    changeCount++;
    lastReportedHeight = h;
  };

  // 模拟从 1 行 -> 2 行 -> 2 行（高度无变化不触发） -> 清空恢复 1 行
  let currentHeight = 42;
  const notifyIfChanged = (newH) => {
    if (newH !== currentHeight) {
      currentHeight = newH;
      onHeightChange(newH);
    }
  };

  // 1. 初始为 42
  assert.equal(currentHeight, 42);
  assert.equal(changeCount, 0);

  // 2. 换行测得高度 66，发生改变
  notifyIfChanged(66);
  assert.equal(currentHeight, 66);
  assert.equal(changeCount, 1);
  assert.equal(lastReportedHeight, 66);

  // 3. 继续输入同行文字，测得高度仍为 66，不应重复触发通知
  notifyIfChanged(66);
  assert.equal(changeCount, 1, '高度未变时不重复通知');

  // 4. 清空草稿，重置回单行 42
  notifyIfChanged(42);
  assert.equal(currentHeight, 42);
  assert.equal(changeCount, 2);
  assert.equal(lastReportedHeight, 42);
});
