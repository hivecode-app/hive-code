package app.hivecode

import app.hivecode.update.ApkStream
import app.hivecode.update.UpdateCancelled
import app.hivecode.update.UpdateFailure
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.SocketTimeoutException
import java.security.MessageDigest

class ApkStreamTest {
    private val apk = ByteArray(1_000_000) { (it % 251).toByte() }
    private val sum = MessageDigest.getInstance("SHA-256").digest(apk).joinToString("") { "%02x".format(it) }

    @Test fun copiesAndReportsProgressOncePerPercent() {
        val out = ByteArrayOutputStream()
        val seen = mutableListOf<Long>()
        ApkStream.copyVerified({ ByteArrayInputStream(apk) }, out, apk.size.toLong(), sum, { false }) { seen += it }
        assertArrayEquals(apk, out.toByteArray())
        assertEquals(apk.size.toLong(), seen.last())
        assertTrue("at most one event per percent", seen.size <= 101)
        assertEquals(seen.sorted(), seen)
    }

    @Test fun refusesAWrongHash() {
        val e = assertThrows(UpdateFailure::class.java) {
            ApkStream.copyVerified({ ByteArrayInputStream(apk) }, ByteArrayOutputStream(), apk.size.toLong(), "0".repeat(64), { false }) {}
        }
        assertEquals("integrity", e.reason)
    }

    @Test fun refusesALongBody() {
        val long = apk + byteArrayOf(1)
        assertEquals("integrity", assertThrows(UpdateFailure::class.java) {
            ApkStream.copyVerified({ ByteArrayInputStream(long) }, ByteArrayOutputStream(), apk.size.toLong(), sum, { false }) {}
        }.reason)
    }

    /** The apk from [from], breaking after [n] more bytes. */
    private fun breaking(from: Long, n: Int) = object : InputStream() {
        private val rest = ByteArrayInputStream(apk, from.toInt(), minOf(n, apk.size - from.toInt()))
        override fun read(): Int = throw UnsupportedOperationException()
        override fun read(b: ByteArray, off: Int, len: Int): Int =
            rest.read(b, off, len).also { if (it < 0) throw SocketTimeoutException("timeout") }
    }

    @Test fun aBrokenDownloadGoesOnFromWhereItStopped() {
        val out = ByteArrayOutputStream()
        val asked = mutableListOf<Long>()
        // More breaks than tries in a row: each one brought new bytes.
        ApkStream.copyVerified({ from -> asked += from; breaking(from, 120_000) }, out, apk.size.toLong(), sum, { false }, {}) {}
        assertArrayEquals(apk, out.toByteArray())
        assertEquals((0 until 9).map { it * 120_000L }, asked)
    }

    @Test fun aShortBodyGoesOnToo() {
        val out = ByteArrayOutputStream()
        ApkStream.copyVerified({ from -> ByteArrayInputStream(apk, from.toInt(), 600_000) }, out, apk.size.toLong(), sum, { false }, {}) {}
        assertArrayEquals(apk, out.toByteArray())
    }

    @Test fun givesUpWhenNothingNewComes() {
        var opens = 0
        var waited = 0L
        val e = assertThrows(UpdateFailure::class.java) {
            ApkStream.copyVerified({ from -> opens++; breaking(from, if (from == 0L) 1000 else 0) }, ByteArrayOutputStream(), apk.size.toLong(), sum, { false }, { waited += it }) {}
        }
        assertEquals("download", e.reason)
        assertEquals("SocketTimeoutException", e.error)
        assertEquals(5, opens)
        assertEquals(22_000L, waited)
    }

    @Test fun aFailedWriteIsNotADownloadAndIsNotTriedAgain() {
        var opens = 0
        val full = object : OutputStream() {
            override fun write(b: Int) = throw IOException("ENOSPC")
        }
        val e = assertThrows(UpdateFailure::class.java) {
            ApkStream.copyVerified({ opens++; ByteArrayInputStream(apk) }, full, apk.size.toLong(), sum, { false }, {}) {}
        }
        assertEquals("write", e.reason)
        assertEquals("IOException", e.error)
        assertEquals(1, opens)
    }

    @Test fun aCancelWhileWaitingStops() {
        var cancelled = false
        assertThrows(UpdateCancelled::class.java) {
            ApkStream.copyVerified({ throw IOException("offline") }, ByteArrayOutputStream(), apk.size.toLong(), sum, { cancelled }, { cancelled = true }) {}
        }
    }

    @Test fun skipsWhatIsAlreadyWritten() {
        val input = ByteArrayInputStream(apk)
        ApkStream.skip(input, 200_000)
        assertArrayEquals(apk.copyOfRange(200_000, apk.size), input.readBytes())
    }

    @Test fun stopsOnCancel() {
        var reads = 0
        assertThrows(UpdateCancelled::class.java) {
            ApkStream.copyVerified({ ByteArrayInputStream(apk) }, ByteArrayOutputStream(), apk.size.toLong(), sum, { reads > 2 }) { reads++ }
        }
    }
}
