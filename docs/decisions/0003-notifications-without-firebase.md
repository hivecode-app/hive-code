# 0003: Notifications without a Firebase project

- **Status:** accepted.
- **Date:** 2026-12-31
- **Scope:** `packages/hq/src/push.ts`, `packages/app/android` (`PushService.kt`), `packages/app/web` (`sw.js`, `push.js`)

## Context

The generic Android app is built without Firebase, so it registered nowhere, and the background connection it once had was removed. The web app never subscribed. With the app closed, nothing could reach a phone or a browser, and everything appeared at once on opening.

An installation is self-hosted. Asking each owner for a Firebase project, or shipping a key of ours, is not an option, and message text must not go through an outside service.

## Decision

`hq` sends Web Push, signed with the VAPID key it makes for itself on first start (`vapid.json`). Nobody opens an account or copies a key.

- **Browser:** the standard Push API. The payload is encrypted for that browser and holds a title and where a tap goes, not the message text.
- **Android:** the app registers with Google Play services with `hq`'s public key as the sender, the way Chrome does for a site. The push is empty. It wakes the app, which reads from `hq`, shows the notification and acknowledges it.
- **Firebase stays optional.** A build with its own `google-services.json`, on an `hq` with a service key, works as before.
- **Fallback:** the app also asks `hq` about every 15 minutes, when Android lets it.

## What we compared

| | Reliability with the app closed | Battery | Privacy | What the owner does |
|---|---|---|---|---|
| **Web Push through Play services (chosen)** | A high-priority push, delivered in Doze. Needs Play services | Nothing runs between pushes | Google sees that a push was sent, and when | Installs the new app |
| **Firebase project** | The same transport, documented by Google for apps | The same | The same | Opens a project, builds the app with its file, and keeps a service key on the server |
| **Permanent connection** (foreground service) | Works without Google. Needs an exemption from battery optimization, and a user or a vendor's battery manager can stop it | A connection held day and night | Only `hq` | Allows the exemption, and lives with a permanent notification |
| **UnifiedPush with ntfy** | Depends on a second app, which holds a permanent connection of its own | The second app's connection | The push server sees that a push was sent | Installs and sets up a second app |

## Limits

- Google documents Web Push for browsers, not for native apps. UnifiedPush's embedded distributor uses the same registration. If Google closes it, the fallback remains and Firebase is the next step.
- A phone without Play services gets only the 15-minute fallback.
- After "Force stop" in Android's settings, nothing arrives until the app is opened. That is true of every option here.

- Google sometimes hands out a registration that never works, or answers "gone" for the first seconds of a good one. `hq` tries each phone's registration when it is made, and the phone makes another when it is dead. In the last emulator run for this change that was 5 of 32 registrations.
- A browser holds a push for up to an hour while it is closed. If the message was read on the phone in the meantime, the browser still shows it, and closes it when the app is opened there.

## Sources

[Doze and App Standby](https://developer.android.com/training/monitoring-device-state/doze-standby) · [FCM message priority](https://firebase.google.com/docs/cloud-messaging/android/message-priority) · [foreground service types](https://developer.android.com/develop/background-work/services/fgs/service-types) · [UnifiedPush embedded FCM distributor](https://unifiedpush.org/kdoc/embedded_fcm_distributor/)
