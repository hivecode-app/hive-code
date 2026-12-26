package app.hivecode

import app.hivecode.hq.HqJson
import app.hivecode.notify.ActionCall
import app.hivecode.notify.ActionPlanner
import app.hivecode.notify.Op
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** A reply from a notification while he talks only with managers (the switch talk-managers-only). */
class ReplyManagersTest {
    private val fromApp = """{"tal":"dana","dana":"dana","avi":"avi","":"avi"}"""

    private fun managers(on: Boolean) =
        HqJson.replyManagers(fromApp, HqJson.toggles(HqJson.withToggle(null, "talk-managers-only", on)))

    private fun call(through: String?) = ActionCall(
        op = Op.REPLY_TELL, label = "תשובה", notifId = 1, itemId = 42, identityId = "tal", name = "טל", convTitle = "טל · מפתחת",
        channel = "blocking", symbol = "", ephemeral = true, answer = "לנסות שוב", title = "טל נפל ולא קם מחדש\nשורה שנייה",
        through = through, throughName = through?.let { "דנה" },
    )

    @Test fun offTheWorkerGetsTheWordsAsTyped() {
        assertNull(ActionPlanner.replyThrough(Op.REPLY_TELL, "shift_failure", "tal", managers(on = false)))
        val c = call(null)
        assertEquals("tal", c.recipient)
        assertEquals("טל", c.recipientName)
        assertEquals("לנסות שוב", c.message)
    }

    @Test fun onItsManagerGetsThemWithTheMessageTheyAnswer() {
        assertEquals("dana", ActionPlanner.replyThrough(Op.REPLY_TELL, "shift_failure", "tal", managers(on = true)))
        val c = call("dana")
        assertEquals("dana", c.recipient)
        assertEquals("דנה", c.recipientName)
        assertEquals("> טל (tal): טל נפל ולא קם מחדש\n\nלנסות שוב", c.message)
        assertEquals("a retry after the process died goes to the same one", c, ActionCall.fromJson(c.toJson()))
    }

    @Test fun onAManagerIsAnsweredItselfAndAnUnknownWorkerThroughTheCompanysManager() {
        assertNull(ActionPlanner.replyThrough(Op.REPLY_TELL, "shift_failure", "avi", managers(on = true)))
        assertNull(ActionPlanner.replyThrough(Op.REPLY_TELL, "shift_failure", "dana", managers(on = true)))
        assertEquals("avi", ActionPlanner.replyThrough(Op.REPLY_TELL, "shift_failure", "new-worker", managers(on = true)))
    }

    @Test fun onAnAnswerToAQuestionStillGoesToWhoeverAsked() {
        assertNull(ActionPlanner.replyThrough(Op.REPLY_ASK, "ask", "tal", managers(on = true)))
        assertNull(ActionPlanner.replyThrough(Op.ANSWER, "ask", "tal", managers(on = true)))
        assertNull("the ask is gone, the reply is a message", ActionPlanner.replyThrough(Op.REPLY_TELL, "ask", "tal", managers(on = true)))
    }

    @Test fun withoutTheAppsListNothingChanges() {
        assertEquals(emptyMap<String, String>(), HqJson.replyManagers(null, mapOf("talk-managers-only" to true)))
        assertEquals(emptyMap<String, String>(), HqJson.replyManagers("not json", mapOf("talk-managers-only" to true)))
    }

    @Test fun theSwitchFromTheAppReplacesTheCachedOneAndKeepsTheOthers() {
        val cached = """{"toggles":[{"key":"focus","enabled":true},{"key":"talk-managers-only","enabled":false}]}"""
        assertEquals(mapOf("focus" to true, "talk-managers-only" to true), HqJson.toggles(HqJson.withToggle(cached, "talk-managers-only", true)))
    }
}
