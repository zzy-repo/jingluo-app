/**
 * 「应用更新」设置行（复刻旧版 `src/components/settings/AppUpdateField.tsx` 的字段行
 * `:571-588`，行样式取自 `Settings.module.css` 的 `.cell` / `.row` / `.text` / `.label` /
 * `.description` / `.cellActions`，弹窗部分留给 `./UpdateDialog.tsx`）。
 *
 * 旧版这一行是「左侧标签 + 当前版本一行灰字 + 右侧实心次按钮」：
 *   ```tsx
 *   <div className={styles.cell}>
 *     <div className={styles.row}>
 *       <div className={styles.text}>
 *         <div className={styles.label}>应用更新</div>
 *         <div>当前版本 {bundledApp().version}</div>
 *       </div>
 *       <Button variant="outlined" size="m" onClick={...}>检查更新</Button>
 *     </div>
 *   </div>
 *   ```
 * 同文件里还有一条只显示版本的 Web 档（`AppVersionField` `:124-137`：没有检查按钮，
 * 因为浏览器里既没有 APK 安装器、iOS 也不许自装）。RN 侧两种都由这里的一个可选开关表达：
 * `onCheck` 不传 = 只显示版本号，不出现「检查更新」按钮。
 *
 * 间距一律照抄旧版的 margin / padding（旧仓库 #173 门禁禁用没有兜底的 flex gap），
 * 每个样式块都标了「对应旧版 <文件>:<行号> <选择器>」。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text as RNText, View } from 'react-native'

import { Button } from '../components/Button.js'
import { testId } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { UpdateDialog, type UpdateDialogProps } from './UpdateDialog.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

/** 缓存兜底里最多列几条（旧版 `AppUpdateField.tsx:93` `CACHE_PREVIEW_ROWS = 5`）：
 *  够让用户认出「上次看到过哪个版本」，也不至于把弹窗撑爆 */
export const UPDATE_CACHE_PREVIEW_ROWS = 5

export interface AppUpdateFieldProps {
  /** 行标签（旧版字面量「应用更新」，`:574`） */
  readonly label: string
  /** 版本号前缀（旧版字面量「当前版本」，`:575`） */
  readonly versionLabel: string
  /** 本机已装版本号 */
  readonly version: string
  /** 检查按钮文案（旧版字面量「检查更新」，`:585`） */
  readonly checkLabel: string
  /**
   * 检查更新的动作。**不传 = 不渲染按钮**（对应旧版 Web 档 `AppVersionField`：
   * 网页版永远是最新构建，给它一个检查按钮只会换来「查到了但装不了」）。
   */
  readonly onCheck?: (() => void) | null
  readonly busy?: boolean
  /** 旧版 `.cell + .cell`（`Settings.module.css:419-421`）的 1px 上分隔线：非首行才画 */
  readonly dividerBefore?: boolean
  /**
   * 结果弹窗（三档：有新版本 / 已最新 / 检查失败）。`null` / 不传 = 不显示，
   * 内容与文案都由调用方算好（旧版也是：弹窗只做策略通知层，动作复用设置面板那条链路）。
   */
  readonly dialog?: Omit<UpdateDialogProps, 'visible'> | null
  readonly testID?: string
  readonly checkTestID?: string
}

export function AppUpdateField(props: AppUpdateFieldProps): ReactNode {
  const tokens = useTokens()
  const dialog = props.dialog ?? null
  return (
    <View testID={props.testID}>
      {/* 对应旧版 `.cell + .cell`（`Settings.module.css:419-421`）：
          `box-shadow: inset 0 1px 0 0 var(--dsw-alias-border-l2-darkmode-thin)`
          → RN 没有 inset 阴影，用 1px 上边框等价（颜色取同一个 alias：`tokens.color.borderThin`） */}
      {props.dividerBefore === true ? (
        <View style={[styles.divider, { backgroundColor: tokens.color.borderThin }]} />
      ) : null}

      {/* 对应旧版 `.cell`（`Settings.module.css:410-422`）：
          flex-shrink 0 / min-height 60px / padding 12px 0 / 14px-22px / label-primary */}
      <View style={styles.cell}>
        {/* 对应旧版 `.row`（`:424-429`）：display flex / align-items center / gap 8px / min-width 0 */}
        <View style={[styles.row, { gap: tokens.space.sm }]}>
          {/* 对应旧版 `.text`（`:442-453`）：flex 1 1 auto / 竖向 / gap 4px / min-width 0 /
              padding-right 48px（旧版给右侧动作列留的呼吸位，照抄） */}
          <View style={[styles.text, { gap: tokens.space.xxs }]}>
            {/* 对应旧版 `.label`（`:455-458`）：14px / 22px。
                用 RNText 而不是 AppText：AppText 五档语义字号里没有 14/22 这一档
                （`body` 是 16/28，`ui` 只在 tokens 里，没有对应 variant）。 */}
            <RNText style={[tokens.type.ui, { color: tokens.color.text }]}>{props.label}</RNText>
            {/* 版本号行：旧版这里是一个裸 `<div>`，靠 `.cell` 的 `font-size: 14px; line-height: 22px`
                继承；它下面那句 `description` 的灰字档（`:692-699` 12/18 + label-tertiary）才是
                「当前版本」应有的视觉档位 —— 旧版这一行实际继承的是 14/22 主色，
                所以这里按 14/22 主色原样抄，**不**擅自降成 12/18。 */}
            <RNText style={[tokens.type.ui, { color: tokens.color.textMuted }]}>
              {`${props.versionLabel} ${props.version}`}
            </RNText>
          </View>

          {/* 对应旧版 `.cellActions`（`:431-440`）：flex 0 0 auto / flex-wrap /
              justify-content flex-end / gap 8px / min-width 0 */}
          {props.onCheck === null || props.onCheck === undefined ? null : (
            <View style={[styles.cellActions, { gap: tokens.space.sm }]}>
              {/* 旧版是 `Button variant="outlined" size="m"`（`:577-579`）：
                  outlined = 本组件库的 `secondary`（无可见边 + 中性浅底 + 400 字重），
                  m 档 = 36px 高（`theme.css:11` `--ds-control-height-m`）。 */}
              <Button
                testID={props.checkTestID ?? testId('update', 'check')}
                label={props.checkLabel}
                variant="secondary"
                size="m"
                busy={props.busy === true}
                onPress={props.onCheck}
              />
            </View>
          )}
        </View>
      </View>

      {dialog === null ? null : <UpdateDialog visible {...dialog} />}
    </View>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `Settings.module.css:419-421` `.cell + .cell` 的 inset 上阴影 */
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  /** 对应旧版 `.cell`（`Settings.module.css:410-418`）：min-height 60 / padding 12px 0 */
  cell: {
    flexShrink: 0,
    minHeight: 60,
    paddingVertical: metrics.space.md,
    paddingHorizontal: 0,
  },
  /** 对应旧版 `.row`（`:424-429`）：横向 + 居中（gap 在渲染处按 token 给） */
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minWidth: 0,
  },
  /** 对应旧版 `.text`（`:442-453`）：可压缩的竖列 + 右侧 48px 呼吸位 */
  text: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 'auto',
    flexDirection: 'column',
    minWidth: 0,
    paddingRight: 48,
  },
  /** 对应旧版 `.cellActions`（`:431-440`）：不许压缩的动作列，贴右 */
  cellActions: {
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: 'auto',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    alignItems: 'center',
    minWidth: 0,
  },
})
