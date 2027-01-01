package app.hivecode

import app.hivecode.notify.Channels
import app.hivecode.notify.Vibrations
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ChannelsTest {
    /** The pulses of a pattern: every second number, from the first "on". */
    private fun pulses(p: LongArray) = p.filterIndexed { i, _ -> i % 2 == 1 }

    @Test
    fun `a message is one short pulse, what waits is three, an incident is two long ones`() {
        assertEquals(1, pulses(Vibrations.MESSAGE).size)
        assertEquals(3, pulses(Vibrations.WAITING).size)
        assertEquals(2, pulses(Vibrations.URGENT).size)
        val short = pulses(Vibrations.MESSAGE) + pulses(Vibrations.WAITING)
        assertTrue(pulses(Vibrations.URGENT).min() >= 2 * short.max())
    }

    @Test
    fun `another pattern is another channel`() {
        assertEquals("messages-v0.250", Channels.id("messages", longArrayOf(0, 250)))
        assertNotEquals(Channels.id("messages", longArrayOf(0, 250)), Channels.id("messages", longArrayOf(0, 300)))
    }

    @Test
    fun `a channel from before, with or without a pattern, leads to the one in use`() {
        assertEquals(Channels.BLOCKING, Channels.current("blocking"))
        assertEquals(Channels.URGENT_PROD, Channels.current("urgent_prod"))
        assertEquals(Channels.HANDOFF, Channels.current("handoff"))
        assertEquals(Channels.MESSAGES, Channels.current("messages-v0.1"))
        assertEquals(Channels.MESSAGES, Channels.current(Channels.MESSAGES))
        assertEquals(Channels.DIGEST, Channels.current(Channels.DIGEST))
        assertEquals("server_connection", Channels.current("server_connection"))
    }

    @Test
    fun `the summary of many items is felt as an incident only when a new one is`() {
        assertEquals(Channels.URGENT_PROD, Channels.forSummary(listOf("ask" to "normal", "incident" to "urgent"), urgentBlocked = false))
        assertEquals(Channels.BLOCKING, Channels.forSummary(listOf("ask" to "normal", "incident" to "urgent"), urgentBlocked = true))
        assertEquals(Channels.BLOCKING, Channels.forSummary(listOf("login" to "normal", "ask" to "urgent"), urgentBlocked = false))
        assertEquals(Channels.BLOCKING, Channels.forSummary(emptyList(), urgentBlocked = false))
    }

    @Test
    fun `a sound Android refuses leaves a channel without it, not no channel`() {
        val tries = mutableListOf<Boolean>()
        assertEquals(false, Channels.soundOrNot { withSound -> tries += withSound; if (withSound) throw SecurityException("sound uri") })
        assertEquals(listOf(true, false), tries)
        tries.clear()
        assertEquals(true, Channels.soundOrNot { tries += it })
        assertEquals(listOf(true), tries)
    }
}
