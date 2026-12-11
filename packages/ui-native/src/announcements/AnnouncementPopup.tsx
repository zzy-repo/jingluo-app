/**
 * 首次进入的**公告弹窗（最新的一条）** + 「强制阅读 5 秒」（旧版 `AnnouncementPopup.tsx`）。
 *
 * 弹窗骨架直接复用 `components/Modal.tsx`（旧版也是复用 `base/Modal`），所以下面这些几何/配色
 * **不在本文件重写**，它们随 Modal 一起来，出处都在 `Modal.module.css`：
 *   · 面板定宽 `width: 380px` + `max-width: calc(100vw - 32px)`（`Modal.module.css:46-47`）；
 *   · 内边距 `padding: 22px 24px`（`:48`）；
 *   · 圆角 `border-radius: 24px`（`:49`）→ `tokens.radius.card`。
 *
 * ── 旧版 Android App 基准（`C:\Users\gzb\shots\old-02.png`，1080×2280 / 密度 3.0，dp = px / 3）──
 * 逐项实测（像素 → dp）后对回本文件 / Modal 的取值：
 *   · 白卡：x 16..343.7（宽 328）、y 143.7..616（高 472）；四角圆弧拟合 R ≈ 24~25 → `radius.card` 24 ✓ 不改；
 *   · 内边距：左 24（图标左 40 = 卡左 16 + 24）、右 24（按钮右 319.7 = 卡右 343.7 − 24）、
 *     上 22（标题行盒顶 165.7 = 卡顶 143.7 + 22）、下 22（按钮底 593.7，卡底 616）→ Modal 现值 ✓ 不改；
 *   · 标题：两行墨迹 y 169.7..208.7（行距 24），墨迹高 ≈ 15.6 → 16dp / 24 行高 / 500 字重 ✓ 不改；
 *   · 时间行：墨迹 y 229.7..241.3 / x 41.0..78.7，色 #81858C（= `tokens.color.textMuted` 逐值相符）
 *     → 12dp / 18 行高、`marginBottom: 8` ✓ 不改；**行首没有图标**（这点本次修掉，见下）；
 *   · 正文：行距 22.0（299.3→321.3→343.3→365.3），段间多出正好一个行高 → 14dp / 22 行高 + 正文自带
 *     空行（`\n\n`，`white-space: pre-wrap`）✓ 不改；
 *   · footer：按钮顶 558.0 = 末行盒底 538 + 20 → `marginTop: 20` ✓ 不改；
 *   · 右下按钮：蓝色胶囊 #3964FE（= `tokens.color.accent`）、72×36、圆角取满 → 见下「按钮高度」；
 *   · 遮罩：底色 157/255，反解 rgba(0,0,0,α) 于浅底 245 上 → α ≈ 0.36 = `tokens.color.overlay` ✓ 不改。
 *
 * 本文件只补正文区（旧版 `Announcements.module.css:185-230`）、**标题行的图标**和按钮可用性：
 *   · 标题行图标在旧版是**标题第一行行首**（图标盒 x 40..56，标题墨迹从 x 61.7 起 = 56 + 6 间距），
 *     不是时间行行首 —— 走 `Modal` 新增的 `titleNode`；
 *   · 图标盒 y 182..198，其中心 190 = 两行标题（165.7..213.7）的中心 189.7，即**在标题块上垂直居中**；
 *   · **图标按基准**：红色感叹号 `IconWarningOutline16` + `tokens.color.danger`（基准
 *     `AnnouncementPopup.tsx:5`；此前一次改动换成公告喇叭，属把基准行为当 bug 修，已撤回）；
 *   · **Issue #116 去掉了「强制阅读 5 秒」的锁定态**：旧实现倒计时期间按钮 `disabled`（RNW 会连带
 *     把 `pointer-events` 设成 `none`）、遮罩与返回键也一并失效，真实触点在弹窗上连点多次毫无反应，
 *     成为「真实手机用户进不去应用」的阻断点。现在「知道了」随时可按，遮罩 / 返回键随时可关；
 *     门禁账（5 秒）仍由 `useForcedReadCountdown` 在后台按墙钟记，不改 `readGate` 的口径。
 */
import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'

import { Modal } from '../components/Modal.js'
import { IconWarningOutline16 } from '../icons/index.js'
import { testId } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { ANNOUNCEMENT_LABELS_ZH, type AnnouncementLabels, type AnnouncementLevel } from './types.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

const POPUP_ID = testId('announcements', 'popup')

export interface AnnouncementPopupProps {
  readonly visible: boolean
  readonly title: string
  readonly level: AnnouncementLevel
  /** 发布时间那一行（相对时间文案，由调用方用 `formatAnnouncementTime` 算好传进来） */
  readonly metaText: string
  readonly body: string
  /** 剩余整秒（`useForcedReadCountdown` 给）。**不再用于禁用按钮**，见 `ready`。 */
  readonly remainingSeconds?: number
  /**
   * 是否读满 5 秒。
   *
   * **Issue #116 起不再参与禁用**：这里描述的是「强制阅读 5 秒」的旧门禁口径，实测它让用户
   * 在弹窗上连点几次都毫无反应（按钮 `disabled` ⇒ `pointer-events: none`，触点直接落空），
   * 而这正是「真实手机用户进不去应用」的阻断点。弹窗现在**随时可关**：点「知道了」立刻写已读
   * + 记门禁账并关闭，不再有「知道了（5s）」的死锁态。字段保留是为了调用方（`app/index.tsx`）
   * 不必改，门禁账仍由 `useForcedReadCountdown` 在后台按墙钟记（读满 5 秒照样入账）。
   */
  readonly ready?: boolean
  readonly labels?: AnnouncementLabels
  /** 点「知道了」：标已读 + 写门禁 */
  readonly onConfirm: () => void
  /** Esc / 遮罩 / 关闭钮：只写门禁，不替用户抹掉红点 */
  readonly onRequestClose: () => void
  readonly testID?: string
}

export function AnnouncementPopup(props: AnnouncementPopupProps) {
  const tokens = useTokens()
  const labels = props.labels ?? ANNOUNCEMENT_LABELS_ZH
  const { height } = useWindowDimensions()
  // 旧版 `.popupBody`（`Announcements.module.css:196-211`）`max-height: 70vh`（`@supports` 里换 70dvh）：
  // RN 没有 vh / dvh，用窗口高度的 70% 表达。
  const bodyMaxHeight = Math.round(height * 0.7)

  // 标题行行首的图标：旧版是 `.popupImportant`（`Announcements.module.css:213-224`，16×16 +
  // `margin-right: 6px`）。几何沿用旧版 Android 基准实测（图标盒 x 40..56 / y 182..198，标题墨迹
  // 从 x 61.7 起 = 56 + 6）；垂直方向不是「贴第一行行首」而是**在标题块上垂直居中**（图标中心 190
  // 正好是两行标题块 165.7..213.7 的中心 189.7），所以标题行用 `alignItems: 'center'`。
  //
  // 图标**回基准**：基准就是 `IconWarningOutline16`（警告图标）+ 红/危险色，监督 2026-11-30 上午
  // 核过基准 `AnnouncementPopup.tsx:5`。此前一次改动把它换成「公告喇叭 + 品牌蓝」，理由是
  // 「红叹号像应用报错」——**那是把基准行为当 bug 修**，已撤回：`#116` 只修「点不掉 / 重弹」，
  // 不动图标语义。
  const titleNode = (
    <View style={styles.titleRow}>
      <View
        accessibilityRole="image"
        accessibilityLabel={props.level === 'important' ? labels.important : labels.sectionTitle}
        style={styles.titleIcon}
      >
        <IconWarningOutline16 size={16} color={tokens.color.danger} />
      </View>
      <Text
        accessibilityRole="header"
        style={[styles.titleText, { color: tokens.color.text }]}
      >
        {props.title}
      </Text>
    </View>
  )

  return (
    <Modal
      visible={props.visible}
      title={props.title}
      titleNode={titleNode}
      // 按钮文案恒为「知道了」：Issue #116 去掉了「知道了（5s）」的倒计时锁定态（见 props.ready）。
      confirmLabel={labels.dismiss}
      // 旧版 Android 基准实测按钮外框 y 558.0..593.7 = **36dp**（`--ds-control-height-m`），
      // 不是 Button 的默认档 `l`（40）。只在这一次调用上传档，不动 Button 的默认值。
      confirmButtonSize="m"
      // 旧版 footer 里只有右下角这一颗蓝胶囊：没有「取消」次按钮（`showCancelButton={false}`）。
      showCancelButton={false}
      // 不再有禁用态：`busy` 恒 false、`dismissible` 恒 true（Issue #116：按钮 `disabled` 时
      // RNW 会把 `pointer-events` 设成 none，真实触点在锁定期内整片落空 —— 那正是阻断现象）。
      busy={false}
      dismissible
      // 旧版 header 没有右上角关闭钮：实测标题墨迹右端 317 已经贴满内容区右边界 319.67，
      // 右侧留不出 28 的 IconButton 位。
      showCloseButton={false}
      onConfirm={props.onConfirm}
      onRequestClose={props.onRequestClose}
      testID={props.testID ?? POPUP_ID}
    >
      {/* 旧版 `.popupMeta`（`:187-193`）：`display: block; margin-bottom: 8px; font-size: 12px;
          line-height: 18px`，色 `--dsw-alias-label-tertiary`。**行首没有图标**（图标属于标题行，
          见上面的 `titleNode`）。 */}
      <Text style={[styles.popupMeta, { color: tokens.color.textMuted }]}>{props.metaText}</Text>
      {/* 旧版 `.popupBody`（`:196-211`）：`font-size: 14px; line-height: 22px`、
          色 `--dsw-alias-label-primary`、`white-space: pre-wrap`（Text 天然保留换行）、
          超过 70% 屏高自己滚。 */}
      <ScrollView style={{ maxHeight: bodyMaxHeight }} nestedScrollEnabled scrollEnabled>
        <Text style={[styles.popupBody, { color: tokens.color.text }]}>{props.body}</Text>
      </ScrollView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  /** 标题行（旧版 `.popupTitle` `:226-230` 是 `display: flex`）：图标 + 标题同一行，图标垂直居中 */
  titleRow: { flexDirection: 'row', alignItems: 'center', flexShrink: 1 },
  /** 对应旧版 `:213-224` `.popupImportant`：16×16 盒 + `margin-right: 6px`（标题墨迹 61.7 = 40 + 16 + 6） */
  titleIcon: { width: 16, height: 16, marginRight: metrics.space.half },
  /**
   * 标题字号/行高/字重与 `Modal` 的 `.title`（`Modal.module.css:109-113`：16 / 24 / 500）逐值一致 ——
   * 换成 `titleNode` 后不再由 Modal 的 `styles.title` 兜底，所以这里得显式写一遍。
   */
  titleText: { fontSize: metrics.type.body.fontSize, lineHeight: 24, fontWeight: '500', flexShrink: 1 },
  /** 对应旧版 `Announcements.module.css:187-193` `.popupMeta` */
  popupMeta: { marginBottom: metrics.space.sm, fontSize: metrics.type.micro.fontSize, lineHeight: 18 },
  /** 对应旧版 `:196-211` `.popupBody` 的字号/行高档（`max-height` 在渲染处按屏高算） */
  popupBody: { fontSize: metrics.type.ui.fontSize, lineHeight: 22 },
})
