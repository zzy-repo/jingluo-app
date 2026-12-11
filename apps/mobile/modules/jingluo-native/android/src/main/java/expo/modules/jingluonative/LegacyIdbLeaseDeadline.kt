package expo.modules.jingluonative

/** Deadline policy; caller serializes access with the lease lock and supplies monotonic time. */
internal class LegacyIdbLeaseDeadline(sealedAt: Long) {
    private val hardDeadline = sealedAt + 30 * 60_000L
    private var idleDeadline = sealedAt + 5 * 60_000L

    fun remaining(now: Long): Long = (minOf(hardDeadline, idleDeadline) - now).coerceAtLeast(0L)

    fun renewAfterPull(now: Long): Boolean {
        if (remaining(now) == 0L) return false
        idleDeadline = now + 5 * 60_000L
        return true
    }
}
