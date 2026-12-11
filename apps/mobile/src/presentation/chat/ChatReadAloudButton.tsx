import type { ReactElement } from 'react'
import { useCallback } from 'react'

import { IconButton, IconPlayMediaOutline16, ReadingBars, testId, useTokens } from '@jingluo/ui-native'

import { translate } from './chatI18n.js'
import { useApiConfig } from '../../../../../src/services/api/apiConfig.js'
import { getSpec } from '../../../../../src/services/api/providers.js'
import {
  describeReadAloudError,
  toggleReadAloud,
  useReadAloud,
} from '../../../../../src/services/speech/readAloud.js'

export const READ_ALOUD_TEST_ID = testId('chat', 'messageReadAloud')

export interface ChatReadAloudButtonProps {
  readonly messageId: string
  readonly text: string

  readonly onError?: (message: string) => void
  readonly testID?: string
}

export const ChatReadAloudButton = (props: ChatReadAloudButtonProps): ReactElement | null => {
  const tokens = useTokens()

  const status = useReadAloud((state) => (state.messageId === props.messageId ? state.status : 'idle'))

  const caps = getSpec(useApiConfig((state) => state.kind)).caps
  const onError = props.onError
  const onPress = useCallback((): void => {
    toggleReadAloud(props.messageId, props.text, (error) => {
      const described = describeReadAloudError(error)
      onError?.(
        typeof described === 'string' ? described : translate(described.key, described.params)
      )
    })
  }, [props.messageId, props.text, onError])
  if (!caps.tts) {
    return null
  }
  return (
    <IconButton
      testID={props.testID ?? READ_ALOUD_TEST_ID}
      size="xs"
      accessibilityLabel={translate(status === 'idle' ? 'ttsPlay' : 'ttsStop')}
      onPress={onPress}
    >
      {status === 'idle' ? (
        <IconPlayMediaOutline16 color={tokens.color.textMuted} />
      ) : (
        <ReadingBars mode={status} />
      )}
    </IconButton>
  )
}
