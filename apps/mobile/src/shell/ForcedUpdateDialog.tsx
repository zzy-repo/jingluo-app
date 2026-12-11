/**
 * 强制更新弹窗：根布局挂一次，读 `ShellRuntime.updateGate`，只做渲染。
 *
 * 复用 `packages/ui-native` 的 `UpdateDialog`（不改它）：`dismissible={false}` 时它不渲染关闭钮、
 * 点遮罩与安卓返回键都无效（旧版 forced 档同款），唯一出口是主按钮「去更新」。
 *
 * 点「去更新」做两件事：打开下载页、本次运行内收起弹窗。收起不等于放行——
 * `ShellRuntime.readOnly` 仍为 true，发送与付费动作照旧被锁，只剩读会话 / 导出 / 设置
 * （只读模式白名单，见 `features/updates/readOnlyMode.ts`）。不收起的话用户连导出自己的数据都做不到，
 * 唯一出路变成强杀进程，那是 `readOnlyMode.ts` 文件头明确反对的。旧版也是「收起提示 + 指路」。
 *
 * 下载页用 `RELEASE_HOME_URL`（公开下载站首页）：这里不做下载 / 安装（那套状态机在设置页的
 * 「应用更新」里，抄第二份等于开第二个发作点）。
 */
import type { ReactNode } from 'react'
import { useState } from 'react'
import { Linking } from 'react-native'

import { UpdateDialog, updateSizeText } from '@jingluo/ui-native/update'
import { RELEASE_HOME_URL } from '../../../../src/services/updateManifest.js'
import { useShellRuntime } from './providers.js'
import { installedVersion } from './useStartupUpdateGate.js'

const noop = (): void => undefined

export function ForcedUpdateDialog(): ReactNode {
  const { updateGate } = useShellRuntime()
  const [acknowledged, setAcknowledged] = useState(false)
  if (!updateGate.forced) {
    return null
  }
  const installed = installedVersion()
  const target =
    updateGate.requiredVersionName ??
    (updateGate.requiredVersionCode === null ? '' : `versionCode ${updateGate.requiredVersionCode}`)
  const facts = [
    { label: '当前版本', value: `${installed.name || '未知'}（${installed.code}）` },
    ...(updateGate.size === null ? [] : [{ label: '安装包大小', value: updateSizeText(updateGate.size) }]),
  ]
  return (
    <UpdateDialog
      visible={!acknowledged}
      state="available"
      title="需要更新"
      notice="更新前仍可查看历史会话、导出数据，但暂时不能发送新消息。"
      reason="当前版本已低于服务端要求的最低版本。"
      version={target}
      facts={facts}
      changesTitle={updateGate.changes.length > 0 ? '本次更新内容' : null}
      changes={updateGate.changes}
      primaryLabel="去更新"
      onPrimary={() => {
        void Linking.openURL(RELEASE_HOME_URL).catch(noop)
        setAcknowledged(true)
      }}
      dismissible={false}
      onRequestClose={noop}
      testID="shell.forcedUpdateDialog"
    />
  )
}
