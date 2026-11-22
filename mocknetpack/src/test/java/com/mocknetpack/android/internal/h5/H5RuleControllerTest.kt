package com.mocknetpack.android.internal.h5

import com.mocknetpack.android.internal.capture.TrafficCaptureController
import com.mocknetpack.android.internal.connection.ConnectionClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit
import java.util.concurrent.CountDownLatch

/** Verifies preparation before WebView installation and capture-window isolation. */
@OptIn(ExperimentalCoroutinesApi::class)
class H5RuleControllerTest {
    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        Dispatchers.setMain(Dispatchers.Unconfined)
        server = MockWebServer()
        server.start()
        TrafficCaptureController.stop()
        H5RuleController.clear()
        TrafficCaptureController.start(server.url("/api/v1").toString(), "app", "did")
    }

    @After
    fun tearDown() {
        TrafficCaptureController.stop()
        H5RuleController.clear()
        server.shutdown()
        Dispatchers.resetMain()
    }

    @Test
    fun preparesActiveSessionBeforeFirstWebViewWithoutAnotherHeartbeat() {
        server.enqueue(projection())
        TrafficCaptureController.updateSession(true, "first")
        H5RuleController.sync(ConnectionClient.create(server.url("/api/v1").toString()), "app", "did", 0)
        val request = server.takeRequest(3, TimeUnit.SECONDS)
        assertNotNull("H5 projection must be requested without install()", request)
        assertTrue(request!!.path!!.endsWith("scope=h5"))
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        while (H5RuleController.window() == null && System.nanoTime() < deadline) Thread.sleep(10)
        assertNotNull(H5RuleController.window())
        TrafficCaptureController.updateSession(false, null)
        assertNull("Prepared projection cannot activate an idle capture window", H5RuleController.window())
    }

    @Test
    fun idleSessionDoesNotRequestH5Projection() {
        TrafficCaptureController.updateSession(false, null)
        H5RuleController.sync(ConnectionClient.create(server.url("/api/v1").toString()), "app", "did", 0)
        assertNull(server.takeRequest(150, TimeUnit.MILLISECONDS))
        assertNull(H5RuleController.window())
    }

    @Test
    fun projectionFromPreviousSessionCannotActivateNewSession() {
        server.enqueue(projection().setBodyDelay(150, TimeUnit.MILLISECONDS))
        server.enqueue(projection())
        TrafficCaptureController.updateSession(true, "old")
        H5RuleController.sync(ConnectionClient.create(server.url("/api/v1").toString()), "app", "did", 0)
        assertNotNull(server.takeRequest(3, TimeUnit.SECONDS))
        TrafficCaptureController.updateSession(false, null)
        TrafficCaptureController.updateSession(true, "new")
        H5RuleController.sync(ConnectionClient.create(server.url("/api/v1").toString()), "app", "did", 0)
        assertNotNull(server.takeRequest(3, TimeUnit.SECONDS))
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        while (H5RuleController.window() == null && System.nanoTime() < deadline) Thread.sleep(10)
        val newWindow = H5RuleController.window()
        assertNotNull(newWindow)
        Thread.sleep(250)
        assertSame(newWindow, H5RuleController.window())
        assertFalse(H5RuleController.isPreparing())
    }

    @Test
    fun pendingOnlyCoversAnInFlightDownloadAndClearsAfterUnsupportedOrFailedResponses() {
        for (response in listOf(MockResponse().setBody("{}"), MockResponse().setResponseCode(500))) {
            H5RuleController.clear()
            val release = CountDownLatch(1)
            server.setDispatcher(object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    release.await(3, TimeUnit.SECONDS)
                    return response
                }
            })
            try {
                TrafficCaptureController.updateSession(true, "pending-$response")
                H5RuleController.sync(ConnectionClient.create(server.url("/api/v1").toString()), "app", "did", 0)
                assertNotNull(server.takeRequest(3, TimeUnit.SECONDS))
                assertTrue(H5RuleController.isPreparing())
            } finally { release.countDown() }
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
            while (H5RuleController.isPreparing() && System.nanoTime() < deadline) Thread.sleep(10)
            assertFalse(H5RuleController.isPreparing())
            assertNull(H5RuleController.window())
        }
    }

    @Test
    fun helloSnapshotCannotTurnPendingIntoIdleWhenDownloadCompletesBeforeReplySerialization() {
        val release = CountDownLatch(1)
        server.setDispatcher(object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                release.await(3, TimeUnit.SECONDS)
                return projection()
            }
        })
        try {
            TrafficCaptureController.updateSession(true, "snapshot-race")
            H5RuleController.sync(ConnectionClient.create(server.url("/api/v1").toString()), "app", "did", 0)
            assertNotNull(server.takeRequest(3, TimeUnit.SECONDS))
            val beforeCompletion = H5RuleController.handshakeState()
            assertNull(beforeCompletion.window)
            assertTrue(beforeCompletion.pending)

            release.countDown()
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
            while (H5RuleController.window() == null && System.nanoTime() < deadline) Thread.sleep(10)
            assertNotNull(H5RuleController.window())
            assertFalse(H5RuleController.isPreparing())

            // Execute the production hello serializer only after the background commit has finished.
            val delayedReply = beforeCompletion.reply(null)
            assertTrue(delayedReply.getBoolean("pending"))
            assertFalse(delayedReply.has("token"))
            val ready = H5RuleController.handshakeState()
            val readyReply = ready.reply("page-token")
            assertFalse(readyReply.getBoolean("pending"))
            assertEquals("page-token", readyReply.getString("token"))
            assertEquals(ready.window!!.startedAt, readyReply.getLong("startedAt"))

            TrafficCaptureController.updateSession(false, null)
            val idle = H5RuleController.handshakeState().reply(null)
            assertFalse(idle.getBoolean("pending"))
            assertFalse(idle.has("token"))
        } finally { release.countDown() }
    }

    private fun projection(): MockResponse = MockResponse().setBody(
        JSONObject().put("scope", "h5").put("version", 0).put("rules", JSONArray())
            .put("h5TrafficAdapters", JSONArray(H5CaptureSample.adapters)).toString(),
    )
}
