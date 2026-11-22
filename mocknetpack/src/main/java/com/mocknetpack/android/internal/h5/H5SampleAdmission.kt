package com.mocknetpack.android.internal.h5

/** UI-thread-owned admission budget shared by every installed WebView. */
internal class H5SampleAdmission {
    enum class Slot { BODY, SUMMARY }

    private var bodies = 0
    private var summaries = 0
    var revision = 0L
        private set

    /** Reserves capacity before a sample ID or Mock receipt is consumed. Null means backpressure. */
    fun reserve(mockHit: Boolean, summaryLength: Int): Slot? = when {
        bodies < 8 -> Slot.BODY.also { bodies++ }
        mockHit && summaries < 8 && summaryLength in 1..65_536 -> Slot.SUMMARY.also { summaries++ }
        else -> null
    }

    /** Releases exactly one reservation after processing and advances the capacity notification. */
    fun release(slot: Slot) {
        when (slot) {
            Slot.BODY -> { check(bodies > 0); bodies-- }
            Slot.SUMMARY -> { check(summaries > 0); summaries-- }
        }
        revision++
    }
}
