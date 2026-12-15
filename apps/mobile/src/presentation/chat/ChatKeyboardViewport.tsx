import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { Keyboard, KeyboardAvoidingView, Platform, type KeyboardAvoidingViewProps } from 'react-native'
import { isSoftwareKeyboardVisible, subscribeWebKeyboardVisible } from './chatPlatformAdapter.js'

export function useChatKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(() =>
    Platform.OS === 'web' ? isSoftwareKeyboardVisible() : Keyboard.isVisible(),
  )
  useEffect(() => {
    if (Platform.OS === 'web') {
      setVisible(isSoftwareKeyboardVisible())
      return subscribeWebKeyboardVisible(setVisible)
    }
    const show = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', () => setVisible(true))
    const hide = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide', () => setVisible(false))
    return () => { show.remove(); hide.remove() }
  }, [])
  return visible
}

export function ChatKeyboardViewport(props: KeyboardAvoidingViewProps): ReactNode {
  return <KeyboardAvoidingView {...props} behavior="padding" enabled={Platform.OS !== 'web'} />
}
