// This browser's notifications while the app is closed (web/push.js, web/sw.js). Android has its own (PushService.kt),
// so off the web this is `unsupported`.
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import '../data/backend_select.dart';
import '../model/models.dart' show ConversationSummary;
import 'web_push_io.dart' if (dart.library.js_interop) 'web_push_web.dart' as impl;

enum WebPushState { on, off, denied, unsupported }

Future<WebPushState> webPushState() => impl.state();

/// The browser forgets its subscription, and hq is told. When hq does not answer it drops it on the next send.
Future<void> webPushOff({http.Client? client}) async {
  final p = await SharedPreferences.getInstance();
  await impl.unsubscribe();
  final c = client ?? http.Client();
  try {
    await c.delete(Uri.parse('${(p.getString(kHqUrl) ?? '').trim()}/api/push/subscribe'),
        headers: {'Authorization': 'Bearer ${(p.getString(kHqToken) ?? '').trim()}'}).timeout(const Duration(seconds: 5));
  } catch (_) {
  } finally {
    if (client == null) c.close();
  }
}

/// A tap on a notification while a window is open, as the route [webPushRoute] gives.
void onWebPushTap(void Function(String route) open) => impl.onTap((q) {
      final r = webPushRoute(Uri.tryParse(q));
      if (r != null) open(r);
    });

/// Closes the browser notifications of what no longer waits: a message he read, an item that was answered.
void webPushKeep(Set<String> tags) => impl.keep(jsonEncode(tags.toList()));

/// The tags hq's push.ts and web/sw.js give: a conversation with something unread, and an open item.
Set<String> webPushTags(Iterable<ConversationSummary> convs, Iterable<int> inbox) =>
    {for (final c in convs) if (c.unread > 0) 'chat-${c.identityId}', for (final i in inbox) 'inbox-$i'};

/// `?chat=<worker>` and `?inbox=<item>` (hq's push.ts) as the routes of a phone notification.
String? webPushRoute(Uri? u) {
  final q = u?.queryParameters ?? const {};
  if ((q['chat'] ?? '').isNotEmpty) return '/chat/${Uri.encodeComponent(q['chat']!)}';
  if (RegExp(r'^\d+$').hasMatch(q['inbox'] ?? '')) return '/wait/${q['inbox']}';
  return null;
}

/// Whether hq holds a registration of this phone (PushService.kt makes it by itself). Null: hq did not say.
Future<bool?> phoneRegistered({http.Client? client}) async {
  final p = await SharedPreferences.getInstance();
  final c = client ?? http.Client();
  try {
    final r = await c.get(Uri.parse('${(p.getString(kHqUrl) ?? '').trim()}/api/push/vapid'),
        headers: {'Authorization': 'Bearer ${(p.getString(kHqToken) ?? '').trim()}'}).timeout(const Duration(seconds: 10));
    return r.statusCode == 200 ? (jsonDecode(r.body) as Map)['registered'] as bool? : null;
  } catch (_) {
    return null;
  } finally {
    if (client == null) c.close();
  }
}

/// Asks the browser and tells hq. Call it from a tap. Throws when hq did not take it. [again]: it is on already and hq
/// is only told once more, so an hq that is restarting does not turn it off.
Future<WebPushState> webPushOn({http.Client? client, bool again = false}) async {
  final p = await SharedPreferences.getInstance();
  final url = (p.getString(kHqUrl) ?? '').trim(), auth = {'Authorization': 'Bearer ${(p.getString(kHqToken) ?? '').trim()}'};
  final c = client ?? http.Client();
  try {
    final key = await c.get(Uri.parse('$url/api/push/vapid'), headers: auth);
    if (key.statusCode != 200) throw http.ClientException('push key: ${key.statusCode}');
    final sub = await impl.subscribe((jsonDecode(key.body) as Map)['publicKey'] as String);
    if (sub.isEmpty) return await impl.state();
    final r = await c.post(Uri.parse('$url/api/push/subscribe'), headers: {...auth, 'Content-Type': 'application/json'}, body: sub);
    if (r.statusCode != 200) {
      if (!again) await impl.unsubscribe(); // not "on" when hq does not know it
      throw http.ClientException('push subscribe: ${r.statusCode}');
    }
    return WebPushState.on;
  } finally {
    if (client == null) c.close();
  }
}
