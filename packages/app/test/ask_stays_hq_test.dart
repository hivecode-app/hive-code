// What was asked and answered stays in the conversation, from hq's own list (/api/cards): also when the events and the
// messages of that time are out of the window the app reads, after the app was closed, and when it was answered elsewhere.
import 'dart:convert';
import 'dart:io';

import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/decision.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _Hq {
  late HttpServer server;
  WebSocket? ws;
  bool cardsKnown = true, silent = false;
  List<Map<String, dynamic>> cards = [], inbox = [];
  final events = <Map<String, dynamic>>[];

  Future<void> start() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      final path = req.uri.path;
      if (path == '/ws' && !silent) {
        ws = await WebSocketTransformer.upgrade(req);
        ws!.add(jsonEncode({'type': 'live', 'seq': 100}));
        return;
      }
      Object sample(String n) => jsonDecode(File('test/fixtures/samples/hq/$n.json').readAsStringSync()) as Object;
      final body = switch (path) {
        '/api/board' => sample('board'),
        '/api/toggles' => sample('toggles'),
        '/api/inbox' => {'items': inbox},
        '/api/asks' => {'asks': [for (final i in inbox) {'id': i['ref'], 'question': i['body'], 'options': i['options'], 'state': 'open'}]},
        '/api/messages' => {
            'messages': [
              {'id': 'last', 'from_identity': 'yoav', 'to_identity': 'owner', 'kind': 'tell', 'body': 'אחרונה', 'created_at': 9000, 'state': 'handled'},
              {'id': 'old', 'from_identity': 'yoav', 'to_identity': 'owner', 'kind': 'tell', 'body': 'ישנה', 'created_at': 1000, 'state': 'handled'},
            ],
          },
        '/api/events' => {'events': events},
        '/api/cards' => {'cards': cards},
        _ => {'events': [], 'ok': true},
      };
      req.response.statusCode = silent ? 503 : path == '/api/cards' && !cardsKnown ? 404 : 200;
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(body));
      await req.response.close();
    });
  }

  String get url => 'http://127.0.0.1:${server.port}';
}

Map<String, dynamic> _row(int id, {String kind = 'ask', int at = 2000, bool open = false, String? answer, String? by = 'owner'}) => {
      'id': id, 'kind': kind, 'ref': 'q-$id', 'title': 'יואב שואל', 'body': 'הפרטים של $id', 'headline': 'שאלה $id', 'options': kind == 'ask' ? ['כן', 'לא'] : [],
      'blocking': true, 'created_at': at, 'open': open, 'answer': answer, 'answered_by': answer == null ? null : by, 'answered_at': open ? null : at + 500,
    };

Future<void> until(bool Function() ok, {int ms = 6000}) async {
  for (var i = 0; i < ms ~/ 20 && !ok(); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
}

Future<HqBackend> _app(_Hq hq) async {
  final b = HqBackend(baseUrl: hq.url, token: 't');
  await b.start();
  return b;
}

Future<_Hq> _hq() async {
  SharedPreferences.setMockInitialValues({'language': 'he'});
  final hq = _Hq();
  await hq.start();
  addTearDown(() => hq.server.close(force: true));
  return hq;
}

List<AskCard> _cards(HqBackend b) => [...?b.data?.chats['yoav']?.items.whereType<AskCard>()];
String? _chosen(AskCard c) => chosenOption(c, null)?.label;

void main() {
  test('from before the events the app reads: at its place, whole, with what was chosen or written', () async {
    final hq = await _hq();
    hq.cards = [
      _row(1, at: 2000, answer: 'לא'),
      _row(2, at: 3000, answer: 'כן, אבל רק מחר'),
      _row(3, at: 4000, answer: 'כן', by: 'manager'),
      _row(4, at: 5000),
      _row(5, at: 6000, kind: 'go', answer: 'GO'),
      _row(6, at: 7000, kind: 'go', answer: 'not_now'),
    ];
    final b = await _app(hq);
    addTearDown(b.dispose);
    await until(() => b.data != null);
    await b.openConversation('yoav');
    final cards = _cards(b);
    expect([for (final i in b.data!.chats['yoav']!.items) i.id], ['msg:old', 'ask:q-1', 'ask:q-2', 'ask:q-3', 'ask:q-4', 'go:5', 'go:6', 'msg:last']);
    expect(cards.first.question, 'הפרטים של 1');
    expect([for (final o in cards.first.options) o.label], ['כן', 'לא']);
    expect(cards.map(_chosen), ['לא', null, 'כן', null, cards[4].options.first.label, cards[5].options.last.label]);
    expect(cards.map((c) => c.answer), ['לא', 'כן, אבל רק מחר', 'כן', null, 'GO', 'not_now']);
    expect(cards[2].state, AskState.decidedByManager);
    expect(cards.any((c) => c.state == AskState.open), isFalse);
    expect(cards.first.answeredAt, DateTime.fromMillisecondsSinceEpoch(2500));
  }, timeout: const Timeout(Duration(seconds: 20)));

  test('answered on another screen while the conversation is open: it says with what', () async {
    final hq = await _hq();
    hq.cards = [_row(1, open: true)];
    final b = await _app(hq);
    addTearDown(b.dispose);
    await until(() => hq.ws != null && b.data != null);
    await b.openConversation('yoav');
    hq.cards = [_row(1, answer: 'לא')];
    hq.ws!.add(jsonEncode({'seq': 101, 'type': 'ask.answered', 'identity': 'yoav', 'data': {'id': 'q-1'}}));
    await until(() => _cards(b).single.answer != null);
    expect(_cards(b).single.state, AskState.answered);
    expect(_chosen(_cards(b).single), 'לא');
  }, timeout: const Timeout(Duration(seconds: 20)));

  test('a question the inbox did not have yet asks again once it has it', () async {
    final hq = await _hq();
    hq.cards = [_row(1, open: true)];
    final b = await _app(hq);
    addTearDown(b.dispose);
    await until(() => hq.ws != null && b.data != null);
    b.showConversation('yoav');
    await b.openConversation('yoav');
    hq.inbox = [{..._row(1), 'from_identity': 'yoav', 'state': 'open'}];
    hq.ws!.add(jsonEncode({'seq': 101, 'type': 'inbox.new', 'identity': 'yoav', 'data': hq.inbox.single}));
    await until(() => _cards(b).single.state == AskState.open);
    expect(_cards(b).single.state, AskState.open);
  }, timeout: const Timeout(Duration(seconds: 20)));

  test('the app opened again shows it before hq answers', () async {
    final hq = await _hq();
    hq.cards = [_row(1, answer: 'לא')];
    final first = await _app(hq);
    await until(() => first.data != null);
    await first.openConversation('yoav');
    final prefs = await SharedPreferences.getInstance();
    await until(() => prefs.getString(HqBackend.kChatsKey)?.contains('q-1') ?? false);
    first.dispose();

    hq.silent = true;
    final second = await _app(hq);
    addTearDown(second.dispose);
    await until(() => second.data != null);
    await second.openConversation('yoav');
    expect(_cards(second).single.answer, 'לא');
    expect(_cards(second).single.state, AskState.answered);
  }, timeout: const Timeout(Duration(seconds: 25)));

  test('an hq from before the list: the cards come from the events, as they did', () async {
    final hq = await _hq();
    hq.cardsKnown = false;
    hq.events.add({'seq': 5, 'type': 'inbox.new', 'identity': 'yoav', 'data': {..._row(1), 'from_identity': 'yoav'}});
    final b = await _app(hq);
    addTearDown(b.dispose);
    await until(() => b.data != null);
    await b.openConversation('yoav');
    expect(_cards(b).single.id, 'ask:q-1');
  }, timeout: const Timeout(Duration(seconds: 20)));
}
