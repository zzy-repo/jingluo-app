import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { Keyboard, KeyboardAvoidingView, Platform, type ViewProps } from 'react-native'

export function useChatKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(() => Platform.OS !== 'web' && Keyboard.isVisible())
  useEffect(() => {
    if (Platform.OS === 'web') return
    const show = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', () => setVisible(true))
    const hide = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide', () => setVisible(false))
    return () => { show.remove(); hide.remove() }
  }, [])
  return visible
}

export function ChatKeyboardViewport(props: ViewProps): ReactNode {
  return <KeyboardAvoidingView {...props} behavior="padding" enabled={Platform.OS !== 'web'} />
}
