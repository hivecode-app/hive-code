// Coming back to the app, seen from the data: what is old is not shown as current, and what he did stays done.
import 'dart:async';
import 'dart:convert';

import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/model/company_time.dart';
import 'package:agent_company/model/models.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import 'support/entry_company.dart';
import 'support/entry_probe.dart';

class _Net {
  final company = EntryCompany(DateTime(2026, 12, 30, 14).millisecondsSinceEpoch);

  /// Requests and the socket are swallowed, and nothing ever fails.
  bool hang = false, socketFails = false, badMessage = false, httpFails = false, httpHangs = false, done = false;
  Map<String, int> ms = {};
  List<Map<String, dynamic>> replay = [];
  int replayAt = 300;
  final gets = <String>[];
  final sockets = <EntrySocket>[];

  http.Client client() => MockClient((r) async {
    final path = r.url.path.replaceFirst('/hq', '');
    if (r.method == 'GET') gets.add(path);
    if (hang || httpHangs) await Completer<void>().future;
    if (httpFails) return http.Response('{}', 502);
    if (r.method == 'POST' && path == '/api/inbox/11/done') done = true;
    Object? body = r.method == 'GET' ? company.get(path, r.url.queryParameters) : <String, dynamic>{};
    if (path == '/api/inbox' && done) body = {'items': [for (final i in (body! as Map)['items'] as List) if (i['id'] != 11) i]};
    if (path == '/api/messages' && badMessage) body = {'messages': [{'id': 'x', 'from_identity': 'gal', 'to_identity': 'owner', 'kind': 'text', 'body': null, 'created_at': 5, 'state': 'handled'}]};
    await Future<void>.delayed(Duration(milliseconds: ms[path] ?? 100));
    return body == null ? http.Response('{}', 404) : http.Response.bytes(utf8.encode(jsonEncode(body)), 200);
  });

  WebSocketChannel socket(Uri u) {
    final s = EntrySocket();
    sockets.add(s);
    if (hang) return s;
    unawaited(() async {
      await Future<void>.delayed(const Duration(milliseconds: 50));
      if (socketFails) return s.drop(error: true);
      s.add({'type': 'ping', 'seq': 0});
      if (u.queryParameters.containsKey('after')) {
        await Future<void>.delayed(Duration(milliseconds: replayAt));
        for (final e in replay) {
          s.add({'seq': ++company.seq, 'ts': 0, ...e});
        }
      }
      s.add({'type': 'live', 'seq': company.seq});
    }());
    return s;
  }
}

void main() {
  void entry(String what, Future<void> Function(WidgetTester t, _Net net, HqBackend hq) body) => testWidgets(what, (t) async {
    final zero = t.binding.clock.now();
    CompanyTime.clock = () => DateTime(2026, 12, 30, 14).add(t.binding.clock.now().difference(zero));
    SharedPreferences.setMockInitialValues({'language': 'he'});
    final net = _Net(), hq = HqBackend(baseUrl: 'https://hive.example/hq', token: 't', client: net.client(), openSocket: net.socket);
    unawaited(hq.start());
    await t.pump(const Duration(seconds: 1));
    await t.pump(const Duration(seconds: 5));
    expect(hq.status.state, LinkState.online);
    await body(t, net, hq);
    hq.dispose();
    await t.pump(const Duration(seconds: 90));
    CompanyTime.clock = DateTime.now;
  });

  Future<void> away(WidgetTester t, HqBackend hq) async {
    hq
      ..setForeground(false)
      ..setVisible(false);
    await t.pump(const Duration(minutes: 20));
  }

  void back(HqBackend hq) => hq
    ..setForeground(true)
    ..setVisible(true);

  int unread(HqBackend hq) => hq.data!.conversations.firstWhere((c) => c.identityId == 'gal').unread;

  entry('back into a network that swallows everything: it says it is updating, then that there is no connection, since he left', (t, net, hq) async {
    await away(t, hq);
    net.hang = true;
    back(hq);
    for (var s = 0; s < 10; s++) {
      expect(hq.updating.value, isTrue, reason: 'at $s');
      await t.pump(const Duration(seconds: 1));
    }
    await t.pump(const Duration(milliseconds: 100));
    for (var s = 10; s < 80; s++) {
      expect(hq.status.state, LinkState.offline, reason: 'at $s');
      expect(hq.status.since, '14:00');
      await t.pump(const Duration(seconds: 1));
    }
    net.hang = false;
    await t.pump(const Duration(seconds: 60));
    expect(hq.status.state, LinkState.online);
    expect(hq.updating.value, isFalse);
  });

  entry('a socket without answers beside it is no connection', (t, net, hq) async {
    await away(t, hq);
    net.httpFails = true;
    back(hq);
    await t.pump(const Duration(seconds: 1));
    expect(hq.updating.value, isTrue);
    await t.pump(const Duration(seconds: 11));
    expect(hq.status.state, LinkState.offline);
    net.httpFails = false;
    for (var s = 0; s < 12; s++) {
      await t.pump(const Duration(seconds: 1));
    }
    expect(hq.status.state, LinkState.online);
    expect(hq.updating.value, isFalse);
  });

  entry('a reload that lands after "no connection" was said takes it back: a drop, then a slow board', (t, net, hq) async {
    net
      ..socketFails = true
      ..ms = {'/api/board': 8000};
    net.sockets.last.drop();
    await t.pump(const Duration(seconds: 5));
    net.socketFails = false;
    final seen = <LinkState>{};
    for (var s = 0; s < 40; s++) {
      net.sockets.last.add({'type': 'ping', 'seq': 0});
      await t.pump(const Duration(seconds: 1));
      seen.add(hq.status.state);
    }
    expect(seen, contains(LinkState.offline));
    expect(hq.status.state, LinkState.online);
    expect(hq.updating.value, isFalse);
  });

  entry('a reload that lands after "no connection" was said takes it back: the first requests lost', (t, net, hq) async {
    await away(t, hq);
    net.httpHangs = true;
    back(hq);
    await t.pump(const Duration(seconds: 2));
    net.httpHangs = false;
    final seen = <LinkState>{};
    for (var s = 0; s < 60; s++) {
      net.sockets.last.add({'type': 'ping', 'seq': 0});
      await t.pump(const Duration(seconds: 1));
      seen.add(hq.status.state);
    }
    expect(seen, contains(LinkState.offline));
    expect(hq.status.state, LinkState.online);
    expect(hq.updating.value, isFalse);
  });

  entry('what he approved while a reload was on its way is not open again', (t, net, hq) async {
    net.ms = {'/api/messages': 900};
    unawaited(hq.debugReload());
    await t.pump(const Duration(milliseconds: 150));
    unawaited(hq.go(hq.data!.waiting.firstWhere((w) => w.kind == WaitKind.go)));
    await t.pump(const Duration(milliseconds: 110));
    for (var i = 0; i < 40; i++) {
      expect(hq.data!.waiting.where((w) => w.kind == WaitKind.go && w.state == WaitState.open), isEmpty, reason: 'after ${i * 100} ms');
      await t.pump(const Duration(milliseconds: 100));
    }
  });

  for (final at in [20, 400]) {
    entry('messages that came while he was away are counted once, with the replay after $at ms', (t, net, hq) async {
      await away(t, hq);
      net.company.later = true;
      net
        ..replay = net.company.replay().take(2).toList()
        ..replayAt = at;
      back(hq);
      for (var i = 0; i < 6; i++) {
        await t.pump(const Duration(seconds: 1));
        expect(unread(hq), 2, reason: 'after ${i + 1} s');
      }
      net.sockets.last.add({'seq': ++net.company.seq, 'ts': 0, 'type': 'message.new', 'identity': 'gal', 'data': {...net.company.replay().first['data'] as Map, 'id': 'm-live'}});
      await t.pump(const Duration(milliseconds: 10));
      expect(unread(hq), 3, reason: 'a live one still counts');
    });
  }

  entry('one message that cannot be read does not fail the reload', (t, net, hq) async {
    net.badMessage = true;
    final reload = hq.debugReload();
    await t.pump(const Duration(seconds: 2));
    await expectLater(reload, completes);
  });

  entry('while only the socket is down, the board is not read on every try', (t, net, hq) async {
    net
      ..socketFails = true
      ..gets.clear();
    net.sockets.last.drop();
    for (var i = 0; i < 60; i++) {
      await t.pump(const Duration(seconds: 1));
    }
    expect(hq.status.state, LinkState.offline);
    expect(net.gets.where((g) => g == '/api/board').length, lessThanOrEqualTo(3));
  });

  testWidgets('closed while it starts: no socket is opened', (t) async {
    SharedPreferences.setMockInitialValues({'language': 'he'});
    final net = _Net()..ms = {'/api/messages': 900};
    final hq = HqBackend(baseUrl: 'https://hive.example/hq', token: 't', client: net.client(), openSocket: net.socket);
    unawaited(hq.start());
    await t.pump(const Duration(milliseconds: 200));
    hq.dispose();
    await t.pump(const Duration(seconds: 3));
    expect(net.sockets, isEmpty);
  });
}
