import { useEffect, useRef } from 'react'
import { Animated, Easing, StyleSheet, Text, View } from 'react-native'
import { startupProgressRatio, type StartupProgressSnapshot } from '../../bootstrap/startupProgress.js'

const mib = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MiB`

const labelOf = ({ status }: StartupProgressSnapshot): string => {
  switch (status.phase) {
    case 'checking': return '正在检查本机数据'
    case 'staging': return '正在准备读取旧版记录'
    case 'spool': return `正在读取旧版记录（已暂存 ${mib(status.processedBytes)}）`
    case 'transfer': return startupProgressRatio(status.processedBytes, status.totalBytes) === undefined
      ? '正在暂存旧版记录'
      : `正在暂存旧版记录（${mib(status.processedBytes)} / ${mib(status.totalBytes)}）`
    case 'sealing': return '正在整理已暂存的旧版记录'
    case 'migrating': return startupProgressRatio(status.processedItems, status.totalItems) === undefined
      ? '正在准备迁移旧版记录'
      : `正在准备迁移旧版记录（已整理 ${status.processedItems} / ${status.totalItems} 项）`
    case 'applying': return startupProgressRatio(status.processedItems, status.totalItems) === undefined
      ? '正在写入旧版记录'
      : `正在写入旧版记录（已处理 ${status.processedItems} / ${status.totalItems} 条会话）`
    case 'readback': {
      const hasRatio = startupProgressRatio(status.processedItems, status.totalItems) !== undefined
      if (status.unit === 'originals') {
        return hasRatio
          ? `正在核对已迁移的附件文件（已核对 ${status.processedItems} / ${status.totalItems} 份）`
          : '正在核对已迁移的附件文件'
      }
      return hasRatio
        ? `正在核对已迁移的数据（已核对 ${status.processedItems} / ${status.totalItems} 条会话）`
        : '正在核对已迁移的数据'
    }
    case 'verifying': return '正在核验迁移凭据'
    case 'preparing': return '正在核对本机记录是否可用'
    case 'ready': return '已完成检查'
  }
}

const TRACK_WIDTH = 208

const TrackActivity = ({ position, reducedMotion }: { position: number; reducedMotion: boolean }) => {
  const travel = useRef(new Animated.Value(0)).current

  useEffect(() => {
    if (reducedMotion) return
    const movement = Animated.loop(Animated.sequence([
      Animated.timing(travel, { toValue: 1, duration: 950, easing: Easing.inOut(Easing.quad), useNativeDriver: true, isInteraction: false }),
      Animated.timing(travel, { toValue: 0, duration: 950, easing: Easing.inOut(Easing.quad), useNativeDriver: true, isInteraction: false }),
    ]))
    movement.start()
    return () => { movement.stop(); travel.setValue(0) }
  }, [reducedMotion, travel])

  const left = TRACK_WIDTH * position
  const width = Math.min(24, (TRACK_WIDTH - left) / 2)
  const translateX = travel.interpolate({ inputRange: [0, 1], outputRange: [0, TRACK_WIDTH - left - width] })
  return <Animated.View style={[styles.activity, { left, width, transform: [{ translateX }] }]} />
}

export const StartupProgress = ({ snapshot, reducedMotion }: {
  readonly snapshot: StartupProgressSnapshot
  readonly reducedMotion: boolean
}) => {
  const label = labelOf(snapshot)
  return (
    <View style={styles.region}>
      {/* Stage weighting is not quantitative overall progress; expose the real stage, not an invented percent. */}
      <View style={styles.track} accessibilityRole="progressbar" accessibilityLabel={label} accessible>
        <View style={[styles.fill, { width: `${snapshot.position * 100}%` }]} />
        {snapshot.active && <TrackActivity position={snapshot.position} reducedMotion={reducedMotion} />}
      </View>
      <Text style={styles.label}>{label}</Text>
    </View>
  )
}

const styles = StyleSheet.create({
  region: { position: 'absolute', top: '66%', left: 24, right: 24, alignItems: 'center' },
  track: { position: 'relative', width: TRACK_WIDTH, height: 4, borderRadius: 2, backgroundColor: '#354463', overflow: 'hidden' },
  fill: { height: 4, backgroundColor: '#9FC9FF' },
  activity: { position: 'absolute', top: 0, height: 4, borderRadius: 2, backgroundColor: '#72A4DE' },
  label: { marginTop: 12, color: '#DCEBFF', textAlign: 'center' },
})