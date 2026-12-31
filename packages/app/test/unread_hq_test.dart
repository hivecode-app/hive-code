// Unread, read and mute against hq (#task-50): the counts come from hq, a new message counts up and brings its
// conversation to the top, opening it tells hq it is on screen (so it doesn't alert), a message is read when it appears
// (messagesInView) and hq hears how far, the
// background clears that, a read on another device clears it here, and mute is kept on hq.
// A plain test (no widget binding): the widget binding turns every real HTTP request into a 400.
import 'dart:convert';
import 'dart:io';

import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/model/models.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeHq {
  late HttpServer server;
  final calls = <String>[];
  final sockets = <WebSocket>[];
  bool down = false;
  Map<String, List<Map<String, dynamic>>> history = {};
  Map<String, Map<String, dynamic>> convs = {
    'adi': {'identity': 'adi', 'unread': 2, 'read_at': 1500, 'muted_until': null},
    'yoav': {'identity': 'yoav', 'unread': 1, 'muted_until': 99999999999999},
  };

  Future<void> start() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final path = req.uri.path;
      if (path == '/ws') {
        final ws = await WebSocketTransformer.upgrade(req);
        sockets.add(ws);
        ws.add(jsonEncode({'type': 'live', 'seq': 100}));
        return;
      }
      final body = await utf8.decodeStream(req);
      if (req.method != 'GET') calls.add('${req.method} $path ${body.isEmpty ? '' : body}'.trim());
      final name = switch (path) { '/api/board' => 'board', '/api/inbox' => 'inbox', '/api/asks' => 'asks', '/api/toggles' => 'toggles', _ => null };
      Object out;
      if (name != null) {
        out = jsonDecode(File('test/fixtures/samples/hq/$name.json').readAsStringSync()) as Object;
      } else if (path == '/api/seen') {
        out = {'seen': {'chats': 5000}};
      } else if (path == '/api/conversations') {
        out = {'conversations': convs.values.toList()};
      } else if (path == '/api/messages' && req.uri.queryParameters['identity'] == 'owner') {
        out = {
          'messages': [
            {'id': 'a2', 'from_identity': 'adi', 'to_identity': 'owner', 'kind': 'tell', 'body': 'העדכון עלה', 'created_at': 2000, 'state': 'delivered'},
            {'id': 'y1', 'from_identity': 'yoav', 'to_identity': 'owner', 'kind': 'tell', 'body': 'בוקר', 'created_at': 1000, 'state': 'delivered'},
            {'id': 'o1', 'from_identity': 'owner', 'to_identity': 'agent-company-t1', 'kind': 'tell', 'body': 'שלום', 'created_at': 500, 'state': 'delivered'},
          ],
        };
      } else if (path == '/api/messages') {
        out = {'messages': history[req.uri.queryParameters['identity']] ?? []};
      } else if (path.endsWith('/mute')) {
        out = {'conversation': {'identity': path.split('/')[3], 'unread': 0, 'muted_until': 1}};
      } else if (path.endsWith('/read')) {
        if (down) {
          req.response.statusCode = 503;
          await req.response.close();
          return;
        }
        // As hq does it: up to `at`, never back.
        final id = path.split('/')[3], at = (jsonDecode(body) as Map)['at'] as int;
        final c = convs[id]!, from = c['read_at'] as int? ?? 0;
        final to = at > from ? at : from;
        convs[id] = {...c, 'read_at': to, 'unread': (history[id] ?? []).where((m) => m['to_identity'] == 'owner' && m['kind'] != 'note' && (m['created_at'] as int) > to).length};
        out = {'conversation': convs[id]};
      } else {
        out = {'messages': [], 'events': [], 'ok': true};
      }
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(out));
      await req.response.close();
    });
  }

  void send(Map<String, dynamic> e) {
    for (final s in sockets) {
      s.add(jsonEncode(e));
    }
  }

  String get url => 'http://127.0.0.1:${server.port}';
}

// A timeout fails here, with what was awaited, not at the next expect with a state that only says it did not come.
Future<void> until(bool Function() ok, {int ms = 5000, String what = 'condition'}) async {
  for (var i = 0; i < ms ~/ 20 && !ok(); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
  if (!ok()) fail('timeout waiting for $what');
}

int unreadOf(HqBackend hq, String id) => hq.data!.conversation(id)?.unread ?? -1;

void main() {
  test('hq backend: a message with a page or a file refreshes the lists of pages, a plain one does not', () async {
    final fake = _FakeHq();
    await fake.start();
    addTearDown(() => fake.server.close(force: true));
    final hq = HqBackend(baseUrl: fake.url, token: 't');
    addTearDown(hq.dispose);
    await hq.start();
    await until(() => hq.status.state == LinkState.online && unreadOf(hq, 'adi') == 2);
    final start = hq.artifactRevision.value;
    void message(int seq, Map<String, dynamic> more) => fake.send({'seq': seq, 'type': 'message.new', 'identity': 'owner', 'data': {
      'id': 'p$seq', 'from_identity': 'adi', 'to_identity': 'owner', 'kind': 'tell', 'body': 'x', 'created_at': 3000 + seq, ...more}});
    message(101, {});
    await until(() => unreadOf(hq, 'adi') == 3, what: 'the plain message');
    expect(hq.artifactRevision.value, start);
    message(102, {'artifact': {'id': 'a', 'title': 'Page', 'latest': 1, 'versions': <Object>[]}});
    await until(() => unreadOf(hq, 'adi') == 4, what: 'the page');
    expect(hq.artifactRevision.value, start + 1);
    message(103, {'attachments': [{'id': 'u', 'name': 'r.pdf', 'mime': 'application/pdf', 'bytes': 3}]});
    await until(() => unreadOf(hq, 'adi') == 5, what: 'the file');
    expect(hq.artifactRevision.value, start + 2);
  });

  test('hq backend: counts, a new message counts up and goes first, open reads it, presence, read elsewhere, mute', () async {
    final fake = _FakeHq();
    await fake.start();
    addTearDown(() => fake.server.close(force: true));
    final hq = HqBackend(baseUrl: fake.url, token: 't');
    addTearDown(hq.dispose);
    await hq.start();
    await until(() => hq.status.state == LinkState.online && unreadOf(hq, 'adi') == 2);

    expect(unreadOf(hq, 'adi'), 2);
    expect(hq.data!.conversation('yoav')!.muted, isTrue);
    expect(hq.data!.unreadCount, 2, reason: 'the muted one shows its count but stays out of the total');

    // A message from a worker whose conversation is closed: one more, and it goes to the top.
    fake.send({'seq': 101, 'type': 'message.new', 'identity': 'owner', 'data': {
      'id': 't1', 'from_identity': 'agent-company-t1', 'to_identity': 'owner', 'kind': 'tell', 'body': 'סיימתי', 'created_at': 3000}});
    await until(() => unreadOf(hq, 'agent-company-t1') == 1);
    expect(unreadOf(hq, 'agent-company-t1'), 1);
    expect(hq.data!.conversations.first.identityId, 'agent-company-t1');
    fake.send({'seq': 102, 'type': 'message.new', 'identity': 'owner', 'data': {
      'id': 't2', 'from_identity': 'agent-company-t1', 'to_identity': 'owner', 'kind': 'tell', 'body': 'ועוד', 'created_at': 3100}});
    await until(() => unreadOf(hq, 'agent-company-t1') == 2);
    expect(unreadOf(hq, 'agent-company-t1'), 2);

    // Opening says which conversation is on screen, and reads nothing by itself.
    Map<String, dynamic> told(String id, int at) => {'id': id, 'from_identity': 'adi', 'to_identity': 'owner', 'kind': 'tell', 'body': id, 'created_at': at, 'state': 'delivered'};
    fake.history['adi'] = [told('a2', 2000), told('a1', 1800), told('a0', 1200)];
    hq.showConversation('adi');
    await hq.openConversation('adi');
    await until(() => fake.calls.contains('PUT /api/presence {"identity":"adi"}'), what: 'presence');
    Conversation chat() => hq.data!.chats['adi']!;
    TextMsg item(String id) => chat().items.whereType<TextMsg>().singleWhere((m) => m.id == 'msg:$id');
    List<String> reads() => [for (final c in fake.calls) if (c.contains('/read')) c];
    expect(chat().unread.map((m) => m.id), ['msg:a1', 'msg:a2']);
    expect(unreadOf(hq, 'adi'), 2);
    expect(reads(), isEmpty);

    // The first one appears, then the second: the row counts down at once, and hq hears it once.
    hq.messagesInView('adi', [item('a1')]);
    expect(unreadOf(hq, 'adi'), 1);
    hq.messagesInView('adi', [item('a2')]);
    hq.messagesInView('adi', []);
    expect(unreadOf(hq, 'adi'), 0);
    await until(() => reads().isNotEmpty, what: 'the read');
    expect(reads(), ['POST /api/conversations/adi/read {"at":2000}']);

    // A message in the open conversation is unread until it appears.
    fake.calls.clear();
    fake.history['adi'] = [told('a3', 4000), ...fake.history['adi']!];
    fake.send({'seq': 103, 'type': 'message.new', 'identity': 'owner', 'data': told('a3', 4000)});
    await until(() => unreadOf(hq, 'adi') == 1, what: 'a3 unread');
    hq.messagesInView('adi', [item('a3')]);
    expect(unreadOf(hq, 'adi'), 0);

    // The app goes to the background: what he read is said at once, nothing is on screen, and what comes now counts.
    hq.setVisible(false);
    await until(() => reads().isNotEmpty && fake.calls.contains('PUT /api/presence {"identity":null}'), ms: 800, what: 'said on leaving');
    fake.history['adi'] = [told('a4', 5000), ...fake.history['adi']!];
    fake.send({'seq': 104, 'type': 'message.new', 'identity': 'owner', 'data': told('a4', 5000)});
    await until(() => unreadOf(hq, 'adi') == 1);
    hq.messagesInView('adi', [item('a4')]);
    expect(unreadOf(hq, 'adi'), 1, reason: 'drawn, but nobody looks');
    hq.setVisible(true);
    expect(unreadOf(hq, 'adi'), 1);
    hq.messagesInView('adi', [item('a4')]);
    expect(unreadOf(hq, 'adi'), 0);
    hq.closeConversation('adi');

    // Read on another device: hq says so, and the count here goes.
    fake.convs['agent-company-t1'] = {'identity': 'agent-company-t1', 'unread': 0, 'muted_until': null};
    fake.send({'seq': 105, 'type': 'conv.read', 'identity': 'agent-company-t1', 'data': {'identity': 'agent-company-t1'}});
    await until(() => unreadOf(hq, 'agent-company-t1') == 0);
    expect(unreadOf(hq, 'agent-company-t1'), 0);

    final r = await hq.mute('agent-company-t1', MuteFor.week);
    expect(r.ok, isTrue);
    expect(fake.calls, contains('POST /api/conversations/agent-company-t1/mute {"for":"week"}'));
    expect(hq.data!.conversation('agent-company-t1')!.muted, isTrue);
  });

  test('hq backend: a message the busy server keeps is still there after a reload, and goes away when it is sent on', () async {
    final fake = _FakeHq();
    await fake.start();
    addTearDown(() => fake.server.close(force: true));
    fake.history['agent-company-t1'] = [
      {'id': 'b1', 'from_identity': 'owner', 'to_identity': 'agent-company-t1', 'kind': 'tell', 'body': 'b1', 'created_at': 500, 'state': 'queued', 'waiting_on': {'busy': 'choose', 'lead': 'yoav'}},
    ];
    final hq = HqBackend(baseUrl: fake.url, token: 't');
    addTearDown(hq.dispose);
    await hq.start();
    await until(() => hq.status.state == LinkState.online);
    await hq.openConversation('agent-company-t1');
    UserMsg msg() => hq.data!.chats['agent-company-t1']!.items.whereType<UserMsg>().single;
    expect(msg().serverBusy, (state: BusyState.choose, lead: 'yoav'));
    void state(int seq, String state, Object? waiting) => fake.send({'seq': seq, 'type': 'message.state', 'identity': 'agent-company-t1', 'data': {
      'id': 'b1', 'state': state, 'from': 'owner', 'to': 'agent-company-t1', 'waiting_on': ?waiting}});
    state(101, 'queued', {'busy': 'wait', 'lead': 'yoav'});
    await until(() => msg().serverBusy?.state == BusyState.wait);
    state(102, 'delivered', null);
    await until(() => msg().delivery == Delivery.delivered);
    expect(msg().serverBusy, isNull);
  });

  test('hq backend: a message to a finished worker says who has it, from the history and live', () async {
    final fake = _FakeHq();
    await fake.start();
    addTearDown(() => fake.server.close(force: true));
    Map<String, dynamic> mine(String id, int at, {String state = 'failed', Object? forwarded}) =>
        {'id': id, 'from_identity': 'owner', 'to_identity': 'agent-company-t1', 'kind': 'tell', 'body': id, 'created_at': at, 'state': state, 'forwarded': forwarded};
    fake.history['agent-company-t1'] = [
      mine('lost', 400),
      mine('old', 450, forwarded: {'to': 'yoav', 'id': 'old-fwd', 'reply': 'r1'}),
      mine('o1', 500, state: 'queued'),
      {'id': 'r9', 'from_identity': 'agent-company-t1', 'to_identity': 'owner', 'kind': 'tell', 'body': 'א\n\nב', 'text_ref': 'b2', 'created_at': 300, 'state': 'handled'},
    ];
    final hq = HqBackend(baseUrl: fake.url, token: 't');
    addTearDown(hq.dispose);
    await hq.start();
    await until(() => hq.status.state == LinkState.online);
    await hq.openConversation('agent-company-t1');
    UserMsg msg(String id) => hq.data!.chats['agent-company-t1']!.items.whereType<UserMsg>().firstWhere((m) => m.id == id);
    expect(hq.data!.chats['agent-company-t1']!.refs['r9']!.textRef, 'b2');
    expect(msg('lost').delivery, Delivery.failed);
    expect((msg('old').delivery, msg('old').forwarded), (Delivery.forwarded, (to: 'yoav', id: 'old-fwd', reply: 'r1')));

    void state(int seq, Object? forwarded) => fake.send({'seq': seq, 'type': 'message.state', 'identity': 'agent-company-t1', 'data': {
      'id': 'o1', 'state': 'failed', 'from': 'owner', 'to': 'agent-company-t1', 'forwarded': ?forwarded}});
    state(101, {'to': 'yoav', 'id': 'o1-fwd', 'reply': null});
    await until(() => msg('o1').delivery == Delivery.forwarded);
    expect(msg('o1').forwarded, (to: 'yoav', id: 'o1-fwd', reply: null));
    expect(hq.data!.conversation('agent-company-t1')!.delivery, Delivery.forwarded);
    state(102, {'to': 'yoav', 'id': 'o1-fwd', 'reply': 'r2'});
    await until(() => msg('o1').forwarded?.reply == 'r2');
    expect(msg('o1').forwarded?.reply, 'r2');
    state(103, null);
    await until(() => msg('o1').delivery == Delivery.failed);
    expect(msg('o1').delivery, Delivery.failed);
  });

  test('hq backend: "since you were here" comes from hq, follows another device, and is told when he leaves', () async {
    final fake = _FakeHq();
    await fake.start();
    addTearDown(() => fake.server.close(force: true));
    final hq = HqBackend(baseUrl: fake.url, token: 't');
    addTearDown(hq.dispose);
    await hq.start();
    // `GET /api/seen` can answer before the socket is up, and an event the fake sends with no socket is lost (#477): wait for both.
    await until(() => hq.seenAt('chats') != null && hq.status.state == LinkState.online, what: 'seen and the socket live');
    expect(hq.seenAt('chats'), DateTime.fromMillisecondsSinceEpoch(5000));
    // Left the chats screen on the laptop.
    fake.send({'seq': 101, 'type': 'seen.changed', 'identity': null, 'data': {'screen': 'chats', 'at': 8000}});
    await until(() => hq.seenAt('chats') == DateTime.fromMillisecondsSinceEpoch(8000));
    expect(hq.seenAt('chats'), DateTime.fromMillisecondsSinceEpoch(8000));
    fake.send({'seq': 102, 'type': 'seen.changed', 'identity': null, 'data': {'screen': 'chats', 'at': 6000}});
    await Future<void>.delayed(const Duration(milliseconds: 100));
    expect(hq.seenAt('chats'), DateTime.fromMillisecondsSinceEpoch(8000), reason: 'only forward');
    // Left it here.
    await hq.markSeen('chats', DateTime.fromMillisecondsSinceEpoch(9000));
    expect(fake.calls, contains('PUT /api/seen/chats {"at":9000}'));
    expect(hq.seenAt('chats'), DateTime.fromMillisecondsSinceEpoch(9000));
  });

  Map<String, dynamic> told(String id, int at, {String kind = 'tell', String? body, String? textRef}) =>
      {'id': id, 'from_identity': 'adi', 'to_identity': 'owner', 'kind': kind, 'body': body ?? id, 'created_at': at, 'state': 'delivered', 'text_ref': ?textRef};

  Future<(HqBackend, _FakeHq)> open(List<Map<String, dynamic>> history, {int readAt = 1500, int unread = 2}) async {
    final fake = _FakeHq();
    await fake.start();
    addTearDown(() => fake.server.close(force: true));
    fake.convs['adi'] = {'identity': 'adi', 'unread': unread, 'read_at': readAt, 'muted_until': null};
    fake.history['adi'] = history;
    final hq = HqBackend(baseUrl: fake.url, token: 't');
    addTearDown(hq.dispose);
    await hq.start();
    await until(() => hq.status.state == LinkState.online && unreadOf(hq, 'adi') == unread, what: 'online');
    hq.showConversation('adi');
    await hq.openConversation('adi');
    return (hq, fake);
  }

  test('hq backend: a message he jumped over stays unread, and one read on another device goes from the open chat', () async {
    final (hq, fake) = await open([told('a3', 4000), told('a2', 3000), told('a1', 2000)], unread: 3);
    Conversation chat() => hq.data!.chats['adi']!;
    TextMsg item(String id) => chat().items.whereType<TextMsg>().singleWhere((m) => m.id == 'msg:$id');
    hq.messagesInView('adi', [item('a3')]);
    expect(unreadOf(hq, 'adi'), 3, reason: 'read_at says "up to here", and he has not seen a1 and a2');
    fake.convs['adi'] = {'identity': 'adi', 'unread': 2, 'read_at': 2000, 'muted_until': null};
    fake.send({'seq': 101, 'type': 'conv.read', 'identity': 'adi', 'data': {'identity': 'adi', 'read_at': 2000}});
    await until(() => unreadOf(hq, 'adi') == 2, what: 'the read from the phone');
    hq.messagesInView('adi', [item('a2')]);
    expect(unreadOf(hq, 'adi'), 0, reason: 'a3 was on screen already');
    await until(() => fake.calls.any((c) => c.contains('/read')));
    expect(fake.calls.where((c) => c.contains('/read')), ['POST /api/conversations/adi/read {"at":4000}']);
  });

  test('hq backend: a reply that streamed in several texts is one message, from its first text; a note is none', () async {
    final (hq, fake) = await open([told('a1', 2000)], unread: 1);
    final chat = hq.data!.chats['adi']!;
    void text(int seq, String id, String text) => fake.send({'seq': seq, 'ts': 5000 + seq, 'type': 'engine.text', 'identity': 'adi', 'data': {'shift': 'adi-1', 'seq': seq, 'ev': {'kind': 'text', 'text': text, 'messageId': id}}});
    hq.messagesInView('adi', chat.unseen.toList());
    text(201, 'n', 'הערה');
    text(202, 'b1', 'בודק.');
    text(203, 'b2', 'סיימתי.');
    await until(() => chat.items.any((i) => i.id == 't:b2'), what: 'the texts');
    expect(chat.unread, isEmpty, reason: 'not a message before hq stores it');
    fake.send({'seq': 204, 'type': 'message.new', 'identity': 'owner', 'data': told('note', 6000, kind: 'note', body: 'הערה', textRef: 'n')});
    fake.send({'seq': 205, 'type': 'message.new', 'identity': 'owner', 'data': told('r', 6100, body: 'בודק.\n\nסיימתי.', textRef: 'b2')});
    await until(() => unreadOf(hq, 'adi') == 1, what: 'the reply');
    expect((chat.unread.single.id, chat.unread.single.firstId), ('t:b2', 't:b1'));
    hq.messagesInView('adi', [chat.unread.single]);
    expect(unreadOf(hq, 'adi'), 0);
  });

  test('hq backend: a read hq did not take is sent again', () async {
    final (hq, fake) = await open([told('a1', 2000)], unread: 1);
    fake.down = true;
    hq.messagesInView('adi', hq.data!.chats['adi']!.unread);
    await until(() => fake.calls.any((c) => c.contains('/read')));
    fake.down = false;
    await until(() => fake.convs['adi']!['read_at'] == 2000, ms: 8000, what: 'sent again');
    expect((unreadOf(hq, 'adi'), fake.convs['adi']!['unread']), (0, 0));
  });
}
