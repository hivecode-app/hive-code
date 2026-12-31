// The app opens on the last snapshot it saw (quality.md: "מחכה לך" from cache in <=1s), and the
// conversation list keeps its order when a snapshot reloads (it used to show board order, then jump).
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:agent_company/data/backend_select.dart';
import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/model/models.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _Hq {
  late HttpServer server;
  Duration delay = Duration.zero;
  final boardLoads = <DateTime>[];
  Future<void> start() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final path = req.uri.path;
      if (path == '/ws') {
        final ws = await WebSocketTransformer.upgrade(req);
        ws.add(jsonEncode({'type': 'live', 'seq': 1}));
        return;
      }
      if (path == '/api/board') {
        boardLoads.add(DateTime.now());
        await Future<void>.delayed(delay);
      }
      final name = switch (path) { '/api/board' => 'board', '/api/inbox' => 'inbox', '/api/asks' => 'asks', '/api/toggles' => 'toggles', _ => null };
      final body = name != null
          ? File('test/fixtures/samples/hq/$name.json').readAsStringSync()
          : jsonEncode({
              // Rotem wrote last, then Yoav: the list's order.
              'messages': [
                {'id': '2', 'from_identity': 'rotem', 'to_identity': 'owner', 'body': 'בוקר טוב', 'created_at': 2000, 'state': 'handled', 'kind': 'fyi'},
                {'id': '1', 'from_identity': 'yoav', 'to_identity': 'owner', 'body': 'קיבלתי', 'created_at': 1000, 'state': 'handled', 'kind': 'fyi'},
              ],
              'events': [],
              'conversations': [
                {'identity': 'rotem', 'unread': 1, 'read_at': 1500},
                {'identity': 'yoav', 'unread': 3, 'read_at': 500},
              ],
            });
      req.response.headers.contentType = ContentType.json;
      req.response.write(body);
      await req.response.close();
    });
  }
}

Future<void> until(bool Function() ok, {int ms = 5000}) async {
  for (var i = 0; i < ms ~/ 20 && !ok(); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
}

void main() {
  test('the second start shows the last snapshot before the server answers', () async {
    SharedPreferences.setMockInitialValues({'language': 'he'});
    final hq = _Hq();
    await hq.start();
    addTearDown(() => hq.server.close(force: true));
    final url = 'http://127.0.0.1:${hq.server.port}';

    final first = HqBackend(baseUrl: url, token: 't');
    await first.start();
    await until(() => first.data!.conversations.first.lastLine == 'בוקר טוב');
    final prefs = await SharedPreferences.getInstance();
    await until(() => prefs.getString(HqBackend.kCacheKey) != null, ms: 6000); // saves are debounced
    expect(prefs.getString(HqBackend.kCacheKey), isNotNull);
    first.dispose();

    hq.delay = const Duration(seconds: 2); // a slow network
    final second = HqBackend(baseUrl: url, token: 't');
    addTearDown(second.dispose);
    final sw = Stopwatch()..start();
    final starting = second.start();
    await until(() => second.data != null, ms: 1500);
    expect(second.data, isNotNull, reason: 'shown from the cache');
    expect(sw.elapsedMilliseconds, lessThan(1000));
    expect(second.data!.conversations.first.identityId, 'rotem', reason: 'in the order it had');
    await starting;
  }, timeout: const Timeout(Duration(seconds: 20)));

  test('a conversation opened before hq answers shows its last messages, and signing out leaves none on the device', () async {
    SharedPreferences.setMockInitialValues({'language': 'he'});
    final hq = _Hq();
    await hq.start();
    addTearDown(() => hq.server.close(force: true));
    final url = 'http://127.0.0.1:${hq.server.port}';
    final first = HqBackend(baseUrl: url, token: 't');
    await first.start();
    final prefs = await SharedPreferences.getInstance();
    await until(() => prefs.getString(HqBackend.kChatsKey) != null, ms: 6000);
    first.dispose();

    hq.delay = const Duration(seconds: 2);
    final second = HqBackend(baseUrl: url, token: 't');
    await second.restore();
    unawaited(second.openConversation('rotem'));
    expect(second.data!.chats['rotem']!.items.whereType<TextMsg>().map((m) => m.text), ['בוקר טוב']);
    second.dispose();

    final other = HqBackend(baseUrl: 'http://127.0.0.1:1', token: 't');
    await other.restore();
    expect(other.data, isNull, reason: 'another server is another company');
    other.dispose();

    final third = HqBackend(baseUrl: url, token: 't');
    addTearDown(third.dispose);
    await third.restore();
    unawaited(third.start());
    await until(() => hq.boardLoads.length > 2);
    await Future<void>.delayed(const Duration(milliseconds: 2500)); // a save is on its way
    third.leave();
    await clearSession();
    await Future<void>.delayed(const Duration(seconds: 4));
    expect(prefs.getString(HqBackend.kChatsKey), isNull);
    expect(prefs.getString(HqBackend.kCacheKey), isNull);
  }, timeout: const Timeout(Duration(seconds: 40)));

  test('the last messages kept know what is unread only when all of it is in them', () async {
    SharedPreferences.setMockInitialValues({'language': 'he'});
    final hq = _Hq();
    await hq.start();
    addTearDown(() => hq.server.close(force: true));
    final b = HqBackend(baseUrl: 'http://127.0.0.1:${hq.server.port}', token: 't');
    addTearDown(b.dispose);
    await b.start();
    unawaited(b.openConversation('rotem'));
    expect(b.data!.chats['rotem']!.unread.map((m) => m.text), ['בוקר טוב']);
    unawaited(b.openConversation('yoav'));
    expect(b.data!.chats['yoav']!.items, isNotEmpty);
    expect(b.data!.chats['yoav']!.readAt, isNull, reason: 'two more are further back');
  }, timeout: const Timeout(Duration(seconds: 20)));

  test('a reload keeps the conversation order (no board-order flash)', () async {
    SharedPreferences.setMockInitialValues({'language': 'he'});
    final hq = _Hq();
    await hq.start();
    addTearDown(() => hq.server.close(force: true));
    final b = HqBackend(baseUrl: 'http://127.0.0.1:${hq.server.port}', token: 't');
    addTearDown(b.dispose);
    await b.start();
    await until(() => b.data!.conversations.first.identityId == 'rotem');
    final orders = <List<String>>[];
    b.addListener(() => orders.add([for (final c in b.data!.conversations.take(2)) c.identityId]));
    hq.delay = const Duration(milliseconds: 100);
    // Any inbox event reloads the snapshot.
    await b.debugReload();
    await Future<void>.delayed(const Duration(milliseconds: 400));
    expect(orders, isNotEmpty);
    expect(orders.every((o) => o.first == 'rotem'), isTrue, reason: 'never a frame in board order: $orders');
  }, timeout: const Timeout(Duration(seconds: 20)));

  test('an answer taken on cached data waits for fresh data, and is refused if already handled', () async {
    // A cache whose inbox still holds item 7, which the server has since closed.
    final board = File('test/fixtures/samples/hq/board.json').readAsStringSync();
    final toggles = File('test/fixtures/samples/hq/toggles.json').readAsStringSync();
    final hq = _Hq();
    await hq.start();
    addTearDown(() => hq.server.close(force: true));
    final url = 'http://127.0.0.1:${hq.server.port}';
    SharedPreferences.setMockInitialValues({
      HqBackend.kCacheKey: jsonEncode({
        'url': url,
        'saved': DateTime(2026, 10, 20, 9, 5).millisecondsSinceEpoch,
        'board': jsonDecode(board),
        'toggles': jsonDecode(toggles),
        'asks': {'asks': []},
        'inbox': {
          'items': [
            {'id': 7, 'kind': 'go', 'state': 'open', 'from_identity': 'yoav', 'title': 'GO', 'body': 'פריסה', 'created_at': 1000},
          ],
        },
      }),
    });
    hq.delay = const Duration(milliseconds: 600);
    final b = HqBackend(baseUrl: url, token: 't');
    addTearDown(b.dispose);
    final starting = b.start();
    await until(() => b.data != null);
    final cached = b.data!.waiting.single;
    final r = await b.go(cached); // tapped on the cached card
    expect(r.ok, isFalse);
    expect(r.error, contains('כבר טופל'));
    await starting;
  }, timeout: const Timeout(Duration(seconds: 20)));
}
