import { NetworkError, type NetworkPort } from '../../../../../src/services/net/port.js'

export type DualSdkLab = Readonly<{ origin: string; responses: boolean; attachment: boolean }>

export const parseDualSdkLab = (
  enabled: string | undefined,
  origin: string | undefined,
  responses: string | undefined,
  attachment: string | undefined,
): DualSdkLab | undefined => {
  if (enabled !== '1') return undefined
  if (origin === undefined || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin)) {
    throw new Error('dual-sdk-lab-requires-explicit-ipv4-loopback-origin')
  }
  const port = Number(origin.slice(origin.lastIndexOf(':') + 1))
  if (port > 65535 || origin !== `http://127.0.0.1:${port}`
    || (responses !== '0' && responses !== '1') || (attachment !== '0' && attachment !== '1')) {
    throw new Error('dual-sdk-lab-invalid-port-or-toggle')
  }
  return Object.freeze({ origin, responses: responses === '1', attachment: attachment === '1' })
}

// Expo only inlines direct EXPO_PUBLIC_* property access. Do not use a dynamic env lookup.
export const readDualSdkLab = (): DualSdkLab | undefined => parseDualSdkLab(
  process.env.EXPO_PUBLIC_DUAL_SDK_LAB,
  process.env.EXPO_PUBLIC_DUAL_SDK_LAB_ORIGIN,
  process.env.EXPO_PUBLIC_DUAL_SDK_LAB_RESPONSES,
  process.env.EXPO_PUBLIC_DUAL_SDK_LAB_ATTACHMENT,
)

export const requireDualSdkLabUrl = (origin: string, requested: string): string => {
  let url: URL
  try {
    url = new URL(requested)
  } catch {
    throw new NetworkError('protocol', 'dual-sdk-lab-blocked-url')
  }
  if (url.origin !== origin || url.username || url.password) {
    throw new NetworkError('protocol', 'dual-sdk-lab-blocked-origin')
  }
  return url.href
}

/** Check before delegating. The underlying lab fetch must also refuse redirects. */
export const restrictDualSdkLabNetwork = (port: NetworkPort, origin: string): NetworkPort => ({
  async fetchStream(request, options) {
    return port.fetchStream({ ...request, url: requireDualSdkLabUrl(origin, request.url) }, options)
  },
  async fetchJson<T>(request: Parameters<NetworkPort['fetchJson']>[0], options?: Parameters<NetworkPort['fetchJson']>[1]) {
    return port.fetchJson<T>({ ...request, url: requireDualSdkLabUrl(origin, request.url) }, options)
  },
})

export const isDualSdkLabResponsesEndpoint = (
  lab: DualSdkLab | undefined,
  endpoint: { id?: string; baseUrl: string; protocol?: string },
): boolean => lab?.responses === true && endpoint.protocol === 'openai'
  && endpoint.id === 'thirdparty'
  && endpoint.baseUrl.replace(/\/+$/, '') === lab.origin
