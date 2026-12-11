const officialObsHost = 'deepseek-chat-history-exports-prod.obs.cn-east-3.myhuaweicloud.com'
const officialObsZip = /^\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.zip$/i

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
