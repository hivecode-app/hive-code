// Words he sends while a question is open are stored by hq as the answer to it, under an id of its own (25/12: his
// answer showed twice, one of them waiting for good). One bubble, with hq's state, and one message in hq per send.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/model/models.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

const kText = 'אולי שילוב של השניים?';

/// hq as mailbox.ts tell/answer behave: words while a question is open become its answer; a known id is not stored again.
class _Hq {
  late HttpServer server;
  WebSocket? ws;
  bool open = true;
  bool eventFirst = true;

  /// Its events do not reach this device.
  bool silent = false;

  /// The next sends reach hq, but its reply is lost on the way.
  int loseReplies = 0;
  final stored = <Map<String, dynamic>>[];
  final took = <String, Map<String, dynamic>>{};
  final sends = <Map<String, dynamic>>[];

  static const ask = {'id': 3, 'kind': 'ask', 'from_identity': 'yoav', 'title': 'q', 'headline': 'השמות', 'body': 'איזה שם?', 'state': 'open', 'blocking': true, 'ref': 'a9', 'created_at': 2000};

  Future<void> start() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final path = req.uri.path;
      if (path == '/ws') {
        ws = await WebSocketTransformer.upgrade(req);
        ws!.add(jsonEncode({'type': 'live', 'seq': 100}));
        return;
      }
      final body = await utf8.decoder.bind(req).join();
      Object out = {'events': [], 'ok': true};
      if (path == '/api/board' || path == '/api/toggles') {
        out = jsonDecode(File('test/fixtures/samples/hq/${path.split('/').last}.json').readAsStringSync()) as Object;
      } else if (path == '/api/inbox') {
        out = {'items': [if (open) ask]};
      } else if (path == '/api/asks') {
        out = {'asks': [if (open) {'id': 'a9', 'from_identity': 'yoav', 'question': 'איזה שם?', 'headline': 'השמות', 'options': [], 'blocking': true, 'state': 'open', 'created_at': 2000}]};
      } else if (path == '/api/messages') {
        out = {'messages': stored.reversed.toList()};
      } else if (path == '/api/events') {
        out = {'events': [{'seq': 5, 'ts': 2000, 'type': 'inbox.new', 'identity': 'yoav', 'data': ask}]};
      } else if (path == '/api/messages/tell' || path == '/api/asks/a9/answer') {
        final b = jsonDecode(body) as Map<String, dynamic>;
        sends.add(b);
        final m = _take(b, answer: path.endsWith('/answer'));
        if (loseReplies > 0) {
          loseReplies--;
          req.response.statusCode = 502;
          await req.response.close();
          return;
        }
        out = path.endsWith('/answer') ? {'ask': {'id': 'a9'}} : {'message': m};
      }
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(out));
      await req.response.close();
    });
  }

  Map<String, dynamic> _take(Map<String, dynamic> b, {required bool answer}) {
    final id = b['msg_id'] as String?;
    if (took[id] case final m?) return m;
    final text = b['body'] ?? b['answer'];
    final m = <String, dynamic>{
      'id': open ? 'a9-answer' : id, 'from_identity': 'owner', 'to_identity': 'yoav', 'kind': open ? 'answer' : 'tell', if (open) 'ref': 'a9',
      'body': open ? 'תשובה לשאלה a9: $text' : text, 'created_at': DateTime.now().millisecondsSinceEpoch, 'state': 'queued',
      if (b['dictated'] == true) 'dictated': 1,
    };
    open = false;
    stored.add(m);
    if (id != null) took[id] = m;
    final copy = {...m};
    void tell() => send({'seq': 0, 'type': 'message.new', 'data': copy});
    if (silent) return m;
    eventFirst ? tell() : Timer(const Duration(milliseconds: 150), tell);
    return m;
  }

  void state(String id, String state) {
    stored.firstWhere((m) => m['id'] == id)['state'] = state;
    send({'seq': 0, 'type': 'message.state', 'data': {'id': id, 'state': state, 'from': 'owner', 'to': 'yoav'}});
  }

  void send(Map<String, dynamic> e) => ws!.add(jsonEncode(e));
}

Future<void> until(bool Function() ok) async {
  for (var i = 0; i < 250 && !ok(); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
}

Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 300));

Future<(AppStore, HqBackend, _Hq)> up({bool eventFirst = true}) async {
  SharedPreferences.setMockInitialValues({'language': 'he'});
  final hq = _Hq()..eventFirst = eventFirst;
  await hq.start();
  addTearDown(() => hq.server.close(force: true));
  final b = HqBackend(baseUrl: 'http://127.0.0.1:${hq.server.port}', token: 't');
  final store = AppStore(b, prefs: await SharedPreferences.getInstance());
  addTearDown(store.dispose);
  await store.start();
  await until(() => b.status.state == LinkState.online && hq.ws != null);
  b.showConversation('yoav');
  await b.openConversation('yoav');
  return (store, b, hq);
}

List<UserMsg> mine(AppStore s) => s.data!.chats['yoav']!.items.whereType<UserMsg>().toList();
AskCard card(AppStore s) => s.data!.chats['yoav']!.items.whereType<AskCard>().single;

void main() {
  const wait = Timeout(Duration(seconds: 30));

  for (final dictated in [false, true]) {
    for (final eventFirst in [true, false]) {
      test('words while a question is open: one bubble (${dictated ? 'dictated' : 'typed'}, hq\'s event ${eventFirst ? 'before' : 'after'} its reply)', () async {
        final (store, b, hq) = await up(eventFirst: eventFirst);
        expect(card(store).state, AskState.open);
        await store.send('yoav', kText, Priority.now, dictated: dictated);
        await settle();
        expect(hq.stored, hasLength(1));
        final one = mine(store).single;
        expect(one.text, kText);
        expect(one.delivery, Delivery.queued);
        expect(one.replyTo?.askId, 'a9', reason: 'it reads as the answer it is');
        expect(card(store).state, AskState.answered);
        expect(card(store).answer, kText);

        // The worker was at rest: it wakes, gets it and reads it.
        hq.state('a9-answer', 'delivered');
        await until(() => mine(store).single.delivery == Delivery.delivered);
        expect(mine(store).single.delivery, Delivery.delivered);
        hq.state('a9-answer', 'seen');
        await until(() => mine(store).single.delivery == Delivery.read);
        expect(mine(store).single.delivery, Delivery.read);

        for (var i = 0; i < 2; i++) {
          await b.openConversation('yoav'); // a refresh, and what a restored link does
          expect(mine(store).map((m) => (m.text, m.delivery, m.replyTo?.askId, m.dictated)), [(kText, Delivery.read, 'a9', dictated)]);
        }
      }, timeout: wait);
    }
  }

  test('sent while the history loads: one bubble', () async {
    final (store, b, hq) = await up();
    final opening = b.openConversation('yoav');
    await Future.wait([opening, store.send('yoav', kText, Priority.now)]);
    await settle();
    expect(mine(store), hasLength(1));
    expect(hq.stored, hasLength(1));
  }, timeout: wait);

  test('an answer typed on the card: one bubble, and its state moves on', () async {
    final (store, b, hq) = await up();
    await store.send('yoav', kText, Priority.now, quote: const Quote(author: 'יואב', text: 'השמות', askId: 'a9'));
    await settle();
    hq.state('a9-answer', 'seen');
    await until(() => mine(store).single.delivery == Delivery.read);
    expect(mine(store).single.delivery, Delivery.read);
    await b.openConversation('yoav');
    expect(mine(store).map((m) => m.delivery), [Delivery.read]);
  }, timeout: wait);

  test('hq\'s reply is lost but its event came: not sent again, one message and one bubble', () async {
    final (store, _, hq) = await up();
    hq.loseReplies = 1;
    await store.send('yoav', kText, Priority.now);
    await Future<void>.delayed(const Duration(milliseconds: 2600)); // past the first retry
    expect(hq.sends, hasLength(1));
    expect(hq.stored, hasLength(1));
    expect(mine(store).single.delivery, Delivery.queued);
    expect((await SharedPreferences.getInstance()).getString('outbox'), isNull, reason: 'nothing left to send after a restart');
  }, timeout: wait);

  test('the first try got there, but neither the reply nor the event came back: the retry settles it into one bubble', () async {
    final (store, _, hq) = await up();
    hq
      ..loseReplies = 1
      ..silent = true;
    await store.send('yoav', kText, Priority.now);
    expect(mine(store).single.delivery, Delivery.pendingConnection);
    await until(() => mine(store).single.delivery == Delivery.queued);
    expect(hq.sends.map((s) => s['msg_id']).toSet(), hasLength(1), reason: 'the same id, so hq takes it once');
    expect(hq.sends, hasLength(2));
    expect(hq.stored, hasLength(1));
    expect(mine(store).map((m) => (m.delivery, m.replyTo?.askId)), [(Delivery.queued, 'a9')]);
  }, timeout: wait);

  test('the same words sent twice on purpose are two messages', () async {
    final (store, b, hq) = await up();
    await store.send('yoav', 'כן', Priority.now);
    await store.send('yoav', 'כן', Priority.now);
    await settle();
    expect(hq.stored.map((m) => m['kind']), ['answer', 'tell']);
    expect(mine(store), hasLength(2));
    await b.openConversation('yoav');
    expect(mine(store), hasLength(2));
  }, timeout: wait);
}
