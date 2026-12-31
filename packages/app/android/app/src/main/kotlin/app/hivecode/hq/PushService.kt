package app.hivecode.hq

/*
 * PushService: the push transport, through Play Services (task 1474).
 *
 * Two ways to register, one way to receive. A build with its own Firebase project (google-services.json) uses its FCM
 * token. The generic app has none, so it registers as Chrome does for a site: Play Services takes hq's own VAPID public
 * key as the sender, and hq sends an empty Web Push to the registration. No Firebase project, account or service key.
 *
 * Until 1474 the phone held a WebSocket to hq from a foreground service, and Android keeps a foreground service's
 * notification on screen ("מחובר לחברה"): it raises a MIN channel to LOW the first time one is shown on it. FCM
 * wakes the app instead, in every state (open, in the background, closed), with no permanent notification.
 *
 * A push carries no content he reads: it says "something changed" (an alert at high priority, a sync at normal). The app
 * fetches from hq over HTTPS and re-posts every surface itself (HqSync), exactly as it did on a socket event, so
 * grouping, muting and "read elsewhere" behave as before. Then it acks; hq counts a high push not acked in 2 minutes as
 * "the app is not connected" and sends Telegram. That is the backup for depending on Google to reach him: a push
 * Google drops, or one the phone gets but cannot act on (hq unreachable), still reaches him.
 */

import android.content.Context
import android.os.Bundle
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import app.hivecode.R
import app.hivecode.notify.Channels
import app.hivecode.notify.NotificationPoster
import app.hivecode.notify.Wording
import com.google.android.gms.cloudmessaging.Rpc
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONObject

class PushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        PushRegistration.register(applicationContext, token)
    }

    /** On FCM's own background thread: it may block (within ~10 s for a high-priority message). */
    override fun onMessageReceived(message: RemoteMessage) {
        val app = applicationContext
        if (!Prefs(app).isConfigured) return
        // No ack when hq did not answer: then what he sees is not what hq has, and Telegram should go.
        if (!HqSync.refreshBlocking(app)) return
        val hq = HqClient.from(app) ?: return
        try { hq.fcmAck() } catch (_: HqError) {}
    }
}

/** Keeps hq holding this phone's current registration. */
object PushRegistration {
    private val exec = Executors.newSingleThreadExecutor { r -> Thread(r, "company-push") }

    /** hq may lose a token (a restore, a revoked device re-paired): say it again once a day even when it did not change. */
    private const val REFRESH_MS = 24 * 60 * 60_000L

    /** After configure, at boot and when the app comes to the front. Cheap when hq already has it. */
    fun sync(context: Context, force: Boolean = false) {
        val app = context.applicationContext
        if (!Prefs(app).isConfigured) return
        if (FirebaseApp.getApps(app).isEmpty()) {
            exec.execute { webRegister(app, force) }
            return
        }
        try {
            FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                val p = Prefs(app)
                if (force || token != p.fcmRegistered || System.currentTimeMillis() - p.fcmRegisteredAt > REFRESH_MS) register(app, token)
            }
        } catch (_: Exception) {
            // Play Services refused: the next sync tries again.
        }
    }

    /**
     * Without Firebase. hq says whether it holds this phone (it drops a registration Google no longer knows), so nothing
     * is remembered here and a lost one heals on the next sync: the app in front, a boot, or ServerWatch every 15 minutes.
     */
    private fun webRegister(app: Context, force: Boolean) {
        val hq = HqClient.from(app) ?: return
        try {
            val state = JSONObject(hq.pushJson())
            // An hq from before this has no "registered", and could not send to such a phone.
            if (!state.has("registered") || (state.getBoolean("registered") && !force)) return
            val vapid = state.getString("publicKey")
            val rpc = Rpc(app)
            for (attempt in 1..WEB_TRIES) {
                try {
                    if (hq.registerPhone(newRegistration(app, rpc, vapid))) return
                    Log.w(TAG, "registration $attempt: Google does not know it")
                } catch (e: HqError) {
                    throw e
                } catch (e: Exception) {
                    // Also a phone that just started: Play Services answers SERVICE_NOT_AVAILABLE until it is ready.
                    Log.w(TAG, "registration $attempt failed", e)
                    if (attempt < WEB_TRIES) Thread.sleep(attempt * 10_000L)
                }
            }
        } catch (e: HqError) {
            Log.w(TAG, "registration: hq answered ${e.code}")
            if (e.code == 401 || e.code == 403) authFailed(app)
        } catch (e: Exception) {
            // No Play Services: ServerWatch still fetches every 15 minutes, and the next sync tries again.
            Log.w(TAG, "registration failed", e)
        }
    }

    /** Play Services answers the same id with the same registration, also a dead one: each one is made with a new id. */
    private fun newRegistration(app: Context, rpc: Rpc, vapid: String): String {
        val prefs = Prefs(app)
        prefs.pushInstance?.let { old ->
            try { Tasks.await(rpc.send(webExtras(vapid, old).apply { putString("delete", "1") }), 10, TimeUnit.SECONDS) } catch (_: Exception) {}
        }
        val id = UUID.randomUUID().toString()
        prefs.pushInstance = id
        val res = Tasks.await(rpc.send(webExtras(vapid, id)), 30, TimeUnit.SECONDS)
        return res.getString("registration_id") ?: throw IOException(res.getString("error") ?: "no registration_id")
    }

    private const val TAG = "PushRegistration"
    private const val WEB_TRIES = 3

    private fun webExtras(vapid: String, id: String) = Bundle().apply {
        putString("scope", "GCM")
        for (k in listOf("sender", "subscription", "X-subscription")) putString(k, vapid)
        for (k in listOf("subtype", "X-subtype")) putString(k, "wp:$id")
    }

    fun register(context: Context, token: String) {
        val app = context.applicationContext
        exec.execute {
            val hq = HqClient.from(app) ?: return@execute
            try {
                hq.registerFcm(token)
                Prefs(app).apply { fcmRegistered = token; fcmRegisteredAt = System.currentTimeMillis() }
            } catch (e: HqError) {
                if (e.code == 401 || e.code == 403) authFailed(app)
                // Otherwise offline or hq down: the next sync (front, boot, a day) tries again.
            }
        }
    }

    /** A rejected device token will not start working by retrying: say so once. Configuring again registers anew. */
    private fun authFailed(app: Context) {
        val n = NotificationCompat.Builder(app, Channels.DIGEST)
            .setSmallIcon(R.drawable.ic_ms_link)
            .setContentTitle("החיבור לשרת נעצר")
            .setContentText(Wording.ERR_AUTH)
            .setStyle(NotificationCompat.BigTextStyle().bigText(Wording.ERR_AUTH))
            .setContentIntent(NotificationPoster.openApp(app, "/", null))
            .setAutoCancel(true)
            .build()
        try { NotificationManagerCompat.from(app).notify(AUTH_NOTIF_ID, n) } catch (_: SecurityException) {}
    }

    private const val AUTH_NOTIF_ID = 3

    /** Disconnect from the app: hq stops pushing to this phone, and the token goes. */
    fun forget(context: Context) {
        val app = context.applicationContext
        val hq = HqClient.from(app)
        exec.execute {
            try { hq?.unregisterFcm() } catch (_: HqError) {}
            if (FirebaseApp.getApps(app).isNotEmpty()) try { FirebaseMessaging.getInstance().deleteToken() } catch (_: Exception) {}
        }
    }
}
