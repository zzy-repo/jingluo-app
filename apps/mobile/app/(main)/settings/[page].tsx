import { Redirect, useLocalSearchParams, type Href } from 'expo-router'

const SETTINGS_PAGES = new Set([
  'general',
  'voice',
  'data',
  'account',
  'update',
  'announce',
  'appearance',
  'profile',
  'pricing',
])

export const resolveSettingsRedirectHref = (page: string | string[] | undefined): Href => {
  const raw = Array.isArray(page) ? page[0] : page
  return (raw !== undefined && SETTINGS_PAGES.has(raw) ? `/settings?page=${raw}` : '/settings') as Href
}

export default function SettingsPageRedirect() {
  const { page } = useLocalSearchParams<{ page?: string | string[] }>()
  return <Redirect href={resolveSettingsRedirectHref(page)} />
}
