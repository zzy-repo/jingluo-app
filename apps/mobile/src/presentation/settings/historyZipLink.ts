import { shareIdOf, type ShareFailKey } from './shareLinkImport.js'

const officialObsHost = 'deepseek-chat-history-exports-prod.obs.cn-east-3.myhuaweicloud.com'
const officialObsZip = /^\/(?:[a-z0-9][a-z0-9_-]{0,63}-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.zip$/i
const officialShareOrigin = 'https://chat.deepseek.com'

export type ClassifiedHistoryImportLink =
  | { readonly kind: 'share'; readonly link: string; readonly shareId: string; readonly page: string }
  | { readonly kind: 'share-invalid'; readonly key: Extract<ShareFailKey, 'shareInvalid' | 'shareUnofficial'> }
  | { readonly kind: 'zip'; readonly url: string; readonly officialObs: boolean }
  | { readonly kind: 'invalid' }

export const isOfficialObsZipLink = (raw: string): boolean => {
  const parts = /^https:\/\/([^/?#]+)([^?#]*)/i.exec(raw)
  const authority = parts?.[1]?.toLowerCase()
  return (authority === officialObsHost || authority === `${officialObsHost}:443`) && officialObsZip.test(parts?.[2] ?? '')
}

export class HistoryLinkHttpError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`服务器返回 ${status}。`)
    this.status = status
  }
}

export const parseHistoryZipLink = (input: string) => {
  const raw = input.trim()
  const parts = /^(https?):\/\/([^/?#]+)([^?#]*)/i.exec(raw)
  if (parts === null || /[\s\u0000-\u001f\u007f\\#]/u.test(raw)) return null
  const [, , authority] = parts
  if (authority === undefined || !/^(?:[^@:%\[\]]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i.test(authority)) return null
  const host = authority.toLowerCase().replace(/:\d+$/, '')
  if (host === officialObsHost && (
    !isOfficialObsZipLink(raw) || /[^\x21-\x7e]|%(?![0-9a-f]{2})/i.test(raw)
  )) return null
  // Keep the raw query intact and avoid URL getters absent on some RN hosts.
  return raw
}

/**
 * 统一链接导入自动类型识别：
 *   · `https://chat.deepseek.com/share/<id>` → `share`（走分享会话导入）；
 *   · 指向 `chat.deepseek.com` 或非 `.zip` 的 `/share/…` 但协议/域名/路径不合规 → `share-invalid`（保留精准错误原因）；
 *   · DeepSeek 官方 OBS 导出包直链（支持 `Wechat-` 等登录渠道前缀）或其它 http(s) ZIP 链接 → `zip`；
 *   · 其余非链接或拼接了额外说明文字 → `invalid`。
 */
export const classifyHistoryImportLink = (input: string): ClassifiedHistoryImportLink => {
  const raw = input.trim()
  if (raw === '') return { kind: 'invalid' }
  const share = shareIdOf(raw)
  if (share.ok) {
    return {
      kind: 'share',
      link: raw,
      shareId: share.value,
      page: `${officialShareOrigin}/share/${share.value}`,
    }
  }
  const head = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(raw)
  if (head !== null) {
    const authority = head[2] ?? ''
    const host = authority.replace(/^[^@]*@/, '').replace(/:\d+$/, '').toLowerCase()
    const pathname = head[3] ?? ''
    if (host === 'chat.deepseek.com' || (/^\/share(?:\/|$)/i.test(pathname) && !/\.zip$/i.test(pathname))) {
      return {
        kind: 'share-invalid',
        key: share.key === 'shareUnofficial' ? 'shareUnofficial' : 'shareInvalid',
      }
    }
  }
  const zipUrl = parseHistoryZipLink(raw)
  if (zipUrl !== null) {
    return { kind: 'zip', url: zipUrl, officialObs: isOfficialObsZipLink(zipUrl) }
  }
  return { kind: 'invalid' }
}
