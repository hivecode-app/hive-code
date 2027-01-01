package app.hivecode.notify

import android.content.Context
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationManagerCompat

/**
 * How each kind of notification vibrates, in ms: wait, on, off, on... The only place to tune it. Android never changes
 * the vibration of a channel that exists, so the pattern is part of the channel's id: a new number here is a new
 * channel, and [Channels.ensure] moves his settings to it. Going back to numbers that were already in use brings that
 * channel back as he left it then.
 */
object Vibrations {
    /** One short pulse. */
    val MESSAGE = longArrayOf(0, 250)
    /** Three short, quick pulses. */
    val WAITING = longArrayOf(0, 150, 100, 150, 100, 150)
    /** Two pulses, clearly longer than the two of a chat app (Android's own default is 250, 250, 250). */
    val URGENT = longArrayOf(0, 800, 300, 800)
}

/** The channels of APP-SPEC §5.2. */
object Channels {
    private const val BLOCKING_KEY = "blocking"
    private const val URGENT_KEY = "urgent_prod"
    private const val HANDOFF_KEY = "handoff"
    private const val MESSAGES_KEY = "messages"

    val BLOCKING = id(BLOCKING_KEY, Vibrations.WAITING)
    val URGENT_PROD = id(URGENT_KEY, Vibrations.URGENT)
    val HANDOFF = id(HANDOFF_KEY, Vibrations.WAITING)
    val MESSAGES = id(MESSAGES_KEY, Vibrations.MESSAGE)
    /** Never vibrates, so its id has no pattern. */
    const val DIGEST = "digest"
    /** The old foreground service's channel ("חיבור"); deleted on start, so it leaves his notification settings too. */
    private const val OLD_SERVICE = "service"

    private val current = mapOf(BLOCKING_KEY to BLOCKING, URGENT_KEY to URGENT_PROD, HANDOFF_KEY to HANDOFF, MESSAGES_KEY to MESSAGES)

    /** A login handoff is only good for 10 minutes (§5.2, timeoutAfter). */
    const val HANDOFF_TIMEOUT_MS = 10 * 60_000L

    /** Time left on a handoff created at [createdAt]; <= 0 means it already expired. */
    fun handoffRemainingMs(createdAt: Long, now: Long): Long = createdAt + HANDOFF_TIMEOUT_MS - now

    internal fun id(key: String, vibration: LongArray) = "$key-v${vibration.joinToString(".")}"

    /** [id], or the channel that replaced it: a button on a notification from before an app update still names the old one. */
    fun current(id: String): String = current.entries.firstOrNull { (key, _) -> id == key || id.startsWith("$key-v") }?.value ?: id

    /**
     * One at a time: the sync thread and a button's receiver both call it. Deleting a channel takes its notifications off
     * the screen, so only a caller that posts them all again removes the replaced ones ([removeOld]).
     */
    @Synchronized
    fun ensure(context: Context, removeOld: Boolean = true) {
        val nm = NotificationManagerCompat.from(context)
        val existing = nm.notificationChannelsCompat
        fun ch(key: String, vibration: LongArray, name: String, desc: String) = replace(nm, existing, key, vibration, removeOld) { id ->
            NotificationChannelCompat.Builder(id, NotificationManagerCompat.IMPORTANCE_HIGH).setName(name).setDescription(desc)
        }
        ch(BLOCKING_KEY, Vibrations.WAITING, "מחכה לך", "שאלה חוסמת ובקשת אישור. שלושה רטטים קצרים")
        ch(URGENT_KEY, Vibrations.URGENT, "תקלה דחופה בשירות",
            "תקלה דחופה. שני רטטים ארוכים. כדאי לאפשר לערוץ הזה לעקוף את נא לא להפריע")
        ch(HANDOFF_KEY, Vibrations.WAITING, "כניסה לאתר", "בקשה להיכנס לאתר מהטלפון, בתוקף 10 דקות. שלושה רטטים קצרים")
        ch(MESSAGES_KEY, Vibrations.MESSAGE, "הודעות", "הודעה מעובד. רטט אחד קצר. שיחה מושתקת לא מתריעה")
        nm.createNotificationChannel(
            NotificationChannelCompat.Builder(DIGEST, NotificationManagerCompat.IMPORTANCE_LOW)
                .setName("סיכום").setDescription("סיכום הבוקר וסיום פוקוס. בלי רטט").setVibrationEnabled(false).build(),
        )
        nm.deleteNotificationChannel(OLD_SERVICE)
    }

    /**
     * Creates the channel of [key], and takes over from the ones it had before: what he changed there moves along, also
     * for a single worker's conversation. Android lets no app copy "override Do Not Disturb" or a conversation's priority.
     */
    private fun replace(
        nm: NotificationManagerCompat, existing: List<NotificationChannelCompat>, key: String, vibration: LongArray,
        removeOld: Boolean, builder: (String) -> NotificationChannelCompat.Builder,
    ) {
        val id = id(key, vibration)
        val (conversations, channels) = existing.partition { it.conversationId != null }
        val old = channels.filter { it.id != id && current(it.id) == id }

        fun create(newId: String, from: NotificationChannelCompat?, conversation: String? = null) {
            fun build(withSound: Boolean) = builder(newId).setVibrationPattern(vibration)
                // A channel from before the patterns never had vibration on, so there "off" was not his choice.
                .setVibrationEnabled(from == null || !hadPattern(from, key) || from.shouldVibrate())
                .apply {
                    if (conversation != null) setConversationId(id, conversation)
                    if (from != null) {
                        if (withSound) setSound(from.sound, from.audioAttributes)
                        setLightsEnabled(from.shouldShowLights()).setLightColor(from.lightColor).setShowBadge(from.canShowBadge())
                    }
                }
            val withSound = soundOrNot { nm.createNotificationChannel(build(it).build()) }
            // Lowered only now: Android goes back to the first importance when he turns a blocked channel on again.
            if (from != null && from.importance < NotificationManagerCompat.IMPORTANCE_HIGH) {
                nm.createNotificationChannel(build(withSound).setImportance(from.importance).build())
            }
        }

        create(id, old.firstOrNull().takeIf { channels.none { it.id == id } })
        for (o in old) {
            for (c in conversations.filter { it.parentChannelId == o.id }) {
                if (conversations.none { it.parentChannelId == id && it.conversationId == c.conversationId }) {
                    create("$id : ${c.conversationId}", c, c.conversationId)
                }
                if (removeOld) nm.deleteNotificationChannel(c.id)
            }
            if (removeOld) nm.deleteNotificationChannel(o.id)
        }
    }

    /**
     * Android can refuse a channel whose sound this app may not read, such as his own audio file. Then it is created with
     * the default sound: without a channel there would be no notification at all. True when the sound was taken.
     */
    internal fun soundOrNot(create: (withSound: Boolean) -> Unit): Boolean = try {
        create(true)
        true
    } catch (_: SecurityException) {
        create(false)
        false
    }

    private fun hadPattern(c: NotificationChannelCompat, key: String) = (c.parentChannelId ?: c.id) != key

    /** Which channel a worker's conversation goes to, by its most pressing item. */
    fun forKinds(kinds: List<Pair<String, String>>): String = when {
        kinds.any { (kind, urgency) -> kind == "incident" && urgency == "urgent" } -> URGENT_PROD
        kinds.firstOrNull()?.first == "login" -> HANDOFF
        else -> BLOCKING
    }

    /**
     * The channel of the one summary that alerts for many items: an urgent incident among the new ones is felt as one,
     * unless he blocked that channel: the other items still have to reach him.
     */
    fun forSummary(newKinds: List<Pair<String, String>>, urgentBlocked: Boolean): String =
        if (!urgentBlocked && forKinds(newKinds) == URGENT_PROD) URGENT_PROD else BLOCKING

    fun isBlocked(context: Context, id: String): Boolean =
        NotificationManagerCompat.from(context).getNotificationChannelCompat(id)?.importance == NotificationManagerCompat.IMPORTANCE_NONE
}
