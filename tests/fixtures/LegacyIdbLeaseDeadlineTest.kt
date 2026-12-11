package expo.modules.jingluonative

// Standalone fake-clock policy test; compile with LegacyIdbLeaseDeadline.kt and run main.
fun main() {
    val minute = 60_000L
    val start = 123L
    val idle = LegacyIdbLeaseDeadline(start)
    check(idle.remaining(start + 4 * minute) == minute)
    check(idle.remaining(start + 5 * minute) == 0L)
    check(!idle.renewAfterPull(start + 5 * minute))

    val active = LegacyIdbLeaseDeadline(start)
    for (elapsed in 4..28 step 4) {
        check(active.renewAfterPull(start + elapsed * minute))
    }
    check(active.remaining(start + 29 * minute) == minute)
    check(active.renewAfterPull(start + 29 * minute))
    check(active.remaining(start + 30 * minute) == 0L)
    check(!active.renewAfterPull(start + 30 * minute))
}
