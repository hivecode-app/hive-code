package app.hivecode.notify

import app.hivecode.hq.InboxItem

/**
 * The single source of the badge and widget number (APP-SPEC §5.6). While the Flutter app runs,
 * its own waiting counter wins (setWaitingCount); when its engine goes away this is cleared and
 * the native side falls back to hq's open inbox items, counted as the app counts them
 * (backend.dart needsYou): every one of them, except what he put off.
 */
object WaitingCount {
    @Volatile var flutter: Int? = null

    fun waiting(items: List<InboxItem>): List<InboxItem> = items.filter { !it.putOff }
}
