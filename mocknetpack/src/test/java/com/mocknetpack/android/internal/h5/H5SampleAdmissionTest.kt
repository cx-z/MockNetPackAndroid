package com.mocknetpack.android.internal.h5

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Exercises the same shared budget used by the native record receiver, with deferred completions. */
class H5SampleAdmissionTest {
    @Test
    fun fullBudgetDoesNotConsumeCapacityAndCompletionPermitsTheRetainedSample() {
        val admission = H5SampleAdmission()
        val slots = (1..8).map { admission.reserve(false, 0)!! }
        repeat(24) { assertNull(admission.reserve(false, 0)) }
        assertEquals(0L, admission.revision)
        admission.release(slots.first())
        assertEquals(1L, admission.revision)
        assertEquals(H5SampleAdmission.Slot.BODY, admission.reserve(false, 0))
        assertNull(admission.reserve(false, 0))
    }

    @Test
    fun mockSummaryBudgetIsSeparateAndBoundedAndNeverAdmitsAnInvalidSummary() {
        val admission = H5SampleAdmission()
        repeat(8) { assertEquals(H5SampleAdmission.Slot.BODY, admission.reserve(false, 0)) }
        assertNull(admission.reserve(true, 0))
        assertNull(admission.reserve(true, 65_537))
        repeat(8) { assertEquals(H5SampleAdmission.Slot.SUMMARY, admission.reserve(true, 128)) }
        assertNull(admission.reserve(true, 128))
        assertNull(admission.reserve(false, 128))
        admission.release(H5SampleAdmission.Slot.SUMMARY)
        assertEquals(H5SampleAdmission.Slot.SUMMARY, admission.reserve(true, 128))
        assertNull(admission.reserve(false, 0))
    }
}
