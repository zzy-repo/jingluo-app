export { AppText, type AppTextProps, type TextTone, type TextVariant } from './Text.js'
export {
  GlassPopoverHost,
  GlassPopoverScope,
  GlassProvider,
  GlassSurface,
  liquidGlassInsetRimShadow,
  liquidGlassRimBorderColor,
  liquidGlassRimStyle,
  useGlassHost,
  useGlassAmbientBackdrop,
  useGlassControlSheen,
  useGlassModalBackdropEffect,
  useGlassPopoverPortal,
  useGlassViewportInsets,
  type GlassBackdropRenderParams,
  type GlassControlSheenParams,
  type GlassControlSheenTone,
  type GlassHostAdapter,
  type GlassPopoverPortal,
  type GlassProviderProps,
  type GlassSurfaceProps,
  type GlassSurfaceScope,
  type GlassViewportInsets,
  type LiquidGlassRimOptions,
  type LiquidGlassRimTone,
} from './GlassSurface.js'
export { Button, type ButtonProps, type ButtonVariant } from './Button.js'
// 纯图标按钮：三档 28/36/44，对齐旧版 IconButton.module.css:52-65。
// 之前顶栏与输入区各自手写了一份圆按钮，尺寸语法散在两处；统一收口到这里。
export { IconButton, type IconButtonProps, type IconButtonSize, type IconButtonTone } from './IconButton.js'
export { Input, type InputProps } from './Input.js'
export { Modal, type ModalProps } from './Modal.js'
export { Toast, type ToastProps, type ToastTone } from './Toast.js'
export { List, ListContainer, LIST_WINDOW, type ListProps, type ScrollOffsets } from './List.js'
export { EmptyState, type EmptyStateProps } from './EmptyState.js'
export {
  ErrorState,
  type ErrorStateAction,
  type ErrorStateProps,
  type ErrorStateUpstream,
} from './ErrorState.js'
// 全局错误页卡片：复刻旧版 `src/app/ErrorBoundary.module.css`（铺满整屏 + 居中卡片 + 两个动作）
export { ErrorBoundaryCard, type ErrorBoundaryCardProps } from './ErrorBoundaryCard.js'
// WP-E：主聊天界面的旧版视觉组件（气泡 / 快速-专家分段切换 + 界面偏好 hook）
export { ChatBubble, type ChatBubbleProps, type ChatBubbleRole, type ChatBubbleStatus } from './ChatBubble.js'
export {
  ChatModeSwitch,
  useChatPreferences,
  type ChatMode,
  type ChatModeSwitchProps,
  type ChatPreferences,
} from './ChatModeSwitch.js'
// WP-F：base 组的三个浮层 + 图片预览（旧版 `src/components/base/{Menu,Select,Tooltip,ImagePreview}`）
export { Menu, type MenuOption, type MenuProps } from './Menu.js'
export { computeSelectPlacement, Select, type SelectOption, type SelectProps } from './Select.js'
export { Tooltip, type TooltipPlacement, type TooltipProps } from './Tooltip.js'
export { ImagePreview, type ImagePreviewProps } from './ImagePreview.js'
// 软键盘占高（Android edge-to-edge 下贴底浮层顶到键盘上沿用）
export { keyboardInsetOf, useKeyboardInset } from './useKeyboardInset.js'

export { SectionCard, contentColumnStyle } from './ContentColumn.js'
