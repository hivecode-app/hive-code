// A tap on an answer: what he sees from the tap until hq has it, against a real server on this machine. "buttons" is
// the item open with nothing said on it, which reads as "my tap did nothing" (31/12: he approved a release, hq
// restarted seconds later, and the card stayed as it was).
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/decision.dart';
import 'package:agent_company/ui/decisions/decisions_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

class DecideHq {
  late HttpServer server;
  int port = 0;
  final open = <int>{71, 72, 73};
  final took = <String>[];

  /// The next answers reach hq, but its reply is lost.
  int loseReplies = 0;

  /// hq is restarting: the proxy answers for it.
  bool down = false;

  /// It goes down right after it takes an answer.
  bool downAfterAnswer = false;
  int? refuse;

  String goState = 'resolved';

  /// What hq keeps as the answer to the question.
  String askAnswer = 'אורן';
  Duration replyDelay = Duration.zero;

  static Map<String, dynamic> item(int id) => {
    'id': id, 'state': 'open', 'from_identity': 'yoav', 'blocking': true, 'created_at': 2000 + id,
    ...switch (id) {
      71 => {'kind': 'go', 'title': 'GO: x', 'headline': 'לשחרר את הגרסה?', 'body': 'מה נכנס', 'ref': 'go-71'},
      72 => {'kind': 'ask', 'title': 'q', 'headline': 'השמות', 'body': 'איזה שם?', 'ref': 'a9'},
      _ => {'kind': 'awaiting', 'title': 'לבדוק', 'headline': 'לבדוק את המפה', 'body': 'לפתוח את המפה', 'ref': 'task-5'},
    },
  };

  Future<void> start() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, port);
    port = server.port;
    server.listen(_serve);
  }

  Future<void> _serve(HttpRequest req) async {
    final path = req.uri.path;
    Future<void> say(int code, Object out) async {
      req.response.statusCode = code;
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(out));
      await req.response.close();
    }

    final body = path == '/ws' ? '' : await utf8.decoder.bind(req).join();
    if (down) return say(502, {});
    if (path == '/ws') {
      final ws = await WebSocketTransformer.upgrade(req);
      ws.add(jsonEncode({'type': 'live', 'seq': 100}));
      return;
    }
    final id = path == '/api/asks/a9/answer' ? 72 : int.tryParse(RegExp(r'^/api/inbox/(\d+)/(done|failed|irrelevant|dismiss)$').firstMatch(path)?[1] ?? '');
    if (id != null && req.method == 'POST') {
      if (refuse case final code?) return say(code, {});
      final again = !open.remove(id);
      if (!again) took.add('$id ${(jsonDecode(body) as Map)['answer'] ?? (jsonDecode(body) as Map)['note'] ?? path.split('/').last}');
      if (downAfterAnswer) down = true;
      await Future<void>.delayed(replyDelay);
      if (loseReplies > 0) {
        loseReplies--;
        return say(502, {});
      }
      if (again && id == 73) return say(409, {});
      return say(200, id == 72 ? {'ask': {'id': 'a9', 'state': 'answered', 'answer': askAnswer}} : {'item': {'id': id, 'state': goState}, 'message': null});
    }
    if (path == '/api/board' || path == '/api/toggles') return say(200, jsonDecode(File('test/fixtures/samples/hq/${path.split('/').last}.json').readAsStringSync()) as Object);
    if (path == '/api/inbox') return say(200, {'items': [for (final i in open) if (i != 73) item(i)], 'checks': [if (open.contains(73)) item(73)]});
    if (path == '/api/asks') return say(200, {'asks': [if (open.contains(72)) {'id': 'a9', 'from_identity': 'yoav', 'question': 'איזה שם?', 'options': ['אורן', 'אלון'], 'blocking': true, 'state': 'open', 'created_at': 2072}]});
    if (path == '/api/messages') return say(200, {'messages': []});
    return say(200, {'events': [], 'ok': true});
  }
}

Future<void> until(bool Function() ok, {int seconds = 8}) async {
  for (var i = 0; i < seconds * 50 && !ok(); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
}

/// The copy the app keeps on the device, once it has (or no longer has) the item.
Future<void> kept(int id, {required bool has}) async {
  final prefs = await SharedPreferences.getInstance();
  await until(() {
    final copy = prefs.getString(HqBackend.kCacheKey);
    if (copy == null) return false;
    final inbox = (jsonDecode(copy) as Map)['inbox'] as Map;
    return [...inbox['items'] as List, ...inbox['checks'] as List].any((i) => (i as Map)['id'] == id) == has;
  }, seconds: 20);
}

const _go = AskOption(id: 'go', label: 'אישור'), _oren = AskOption(id: 'אורן', label: 'אורן');

WaitItem? itemOf(AppStore s, int id) => [...s.data!.waiting, ...s.data!.checks].where((w) => w.inboxId == id).firstOrNull;

/// What the item says now, in every list and card.
String seen(AppStore s, int id) {
  final w = itemOf(s, id);
  if (w == null || w.state == WaitState.answered) return 'closed';
  return s.decision(w.askId, w.id) == null ? 'buttons' : 'line';
}

/// The backend too: left open, it writes its copy into the next test's device.
void close(AppStore s) {
  if (s.isDisposed) return;
  s.dispose();
  s.backend.dispose();
}

Future<(AppStore, DecideHq)> up({DecideHq? hq, bool fresh = true, bool wait = true, int seconds = 1, Duration again = AppStore.kAnswerAgainFor}) async {
  if (fresh) SharedPreferences.setMockInitialValues({'language': 'he'});
  final h = hq ?? DecideHq();
  if (hq == null) {
    await h.start();
    addTearDown(() => h.server.close(force: true));
  }
  final store = AppStore(HqBackend(baseUrl: 'http://127.0.0.1:${h.port}', token: 't'), prefs: await SharedPreferences.getInstance(), decisionUndoSeconds: seconds, answerAgainFor: again);
  addTearDown(() => close(store));
  if (wait) {
    await store.start();
    await until(() => store.status.state == LinkState.online);
  }
  return (store, h);
}

/// Everything shown on the item from the tap on, without repeats.
List<String> watch(AppStore s, int id) {
  final out = <String>[seen(s, id)];
  void look() {
    final now = seen(s, id);
    if (out.last != now) out.add(now);
  }

  s.addListener(look);
  addTearDown(() => s.removeListener(look));
  return out;
}

void main() {
  const wait = Timeout(Duration(seconds: 40));

  for (final (id, option, said) in [(71, _go, '71 GO'), (72, _oren, '72 אורן'), (73, kAwaitingOptions.first, '73 done')]) {
    test('$id: the buttons do not come back between the tap and the answer', () async {
      final (store, hq) = await up();
      hq.replyDelay = const Duration(milliseconds: 400);
      final shown = watch(store, id);
      store.answerWait(itemOf(store, id)!, option);
      await until(() => seen(store, id) == 'closed');
      await Future<void>.delayed(const Duration(milliseconds: 600));
      expect(hq.took, [said]);
      expect(shown.skipWhile((s) => s == 'buttons'), ['line', 'closed']);
    }, timeout: wait);

    test('$id: hq took it and went down at once: it stays closed', () async {
      final (store, hq) = await up();
      hq.downAfterAnswer = true;
      final shown = watch(store, id);
      store.answerWait(itemOf(store, id)!, option);
      await until(() => hq.took.isNotEmpty);
      await Future<void>.delayed(const Duration(seconds: 2));
      expect(shown.skipWhile((s) => s == 'buttons'), ['line', 'closed']);
      hq.down = false;
    }, timeout: wait);

    test('$id: hq is restarting when it is sent: it goes again by itself, once', () async {
      final (store, hq) = await up();
      final shown = watch(store, id);
      store.answerWait(itemOf(store, id)!, option);
      hq.down = true;
      await Future<void>.delayed(const Duration(milliseconds: 2500));
      expect(seen(store, id), 'line');
      hq.down = false;
      await until(() => hq.took.isNotEmpty && seen(store, id) == 'closed');
      expect(hq.took, [said]);
      expect(shown.skipWhile((s) => s == 'buttons'), ['line', 'closed']);
      expect(store.error, isNull);
    }, timeout: wait);
  }

  for (final (id, option, said) in [(71, _go, '71 GO'), (72, _oren, '72 אורן'), (73, kAwaitingOptions[1], '73 failed')]) {
    test('$id: hq took it but its reply was lost: sent again, taken once', () async {
      final (store, hq) = await up();
      hq.loseReplies = 1;
      final shown = watch(store, id);
      store.answerWait(itemOf(store, id)!, option);
      await until(() => hq.loseReplies == 0 && seen(store, id) == 'closed');
      await Future<void>.delayed(const Duration(milliseconds: 1600));
      expect(hq.took, [said]);
      expect(shown.skipWhile((s) => s == 'buttons'), ['line', 'closed']);
      if (id == 73) {
        // hq says only that it is closed, not with which outcome.
        expect(store.error, isNotNull);
        final w = itemOf(store, 73);
        expect((w?.outcome, w?.failed ?? false), (null, false));
      } else {
        expect(store.error, isNull);
      }
    }, timeout: wait);

    test('$id: hq did not take it: the buttons are back, it says so, and the next tap works', () async {
      final (store, hq) = await up();
      hq.refuse = 500;
      final w = itemOf(store, id)!;
      final shown = watch(store, id);
      store.answerWait(w, option);
      await until(() => store.notTaken(w.askId, w.id));
      expect(shown, ['buttons', 'line', 'buttons']);
      expect(w.state, WaitState.open);
      expect(store.error, isNotNull);
      hq.refuse = null;
      store.answerWait(itemOf(store, id)!, option);
      expect(store.notTaken(w.askId, w.id), isFalse);
      await until(() => seen(store, id) == 'closed');
      expect(hq.took, [said]);
    }, timeout: wait);
  }

  test('no link for longer than a restart: not "אישרת" for good, the buttons are back', () async {
    final (store, hq) = await up(again: const Duration(seconds: 2));
    final w = itemOf(store, 71)!;
    store.answerWait(w, _go);
    expect(pendingLine(store.decision(w.askId, w.id)!), startsWith('אישרת · '));
    hq.down = true;
    await until(() => store.decision(w.askId, w.id)?.phase == AnswerPhase.again);
    final p = store.decision(w.askId, w.id)!;
    expect((pendingLine(p), pendingIcon(p), undoOf(store, p)), ('עוד לא נקלט. מתבצע ניסיון נוסף', 'autorenew', null));
    await until(() => store.notTaken(w.askId, w.id));
    expect(seen(store, 71), 'buttons');
    expect(hq.took, isEmpty);
    expect(store.errorReported, isFalse, reason: 'no link is not a fault');
    hq.down = false;
  }, timeout: wait);

  test('a second tap, on the same item from any screen, sends nothing more', () async {
    final (store, hq) = await up();
    hq.replyDelay = const Duration(milliseconds: 300);
    final check = itemOf(store, 73)!;
    final card = CheckCard(id: 'check:73', ts: DateTime.now(), askId: checkAskId(check), from: 'yoav', headline: 'x', details: 'y');
    store.answerWait(check, kAwaitingOptions[0]);
    store.answerWait(check, kAwaitingOptions[1]);
    store.answerCard(card, kAwaitingOptions[1]);
    expect(store.decision(card.askId, card.id)?.answerId, 'done', reason: 'the card in the chat shows it too');
    await until(() => store.decision(check.askId, check.id)?.phase == AnswerPhase.sending);
    store.answerWait(check, kAwaitingOptions[1]);
    store.cancelUndo(AppStore.decisionKey(check.askId, check.id)); // too late to take back
    await until(() => seen(store, 73) == 'closed');
    await Future<void>.delayed(const Duration(milliseconds: 1500));
    expect(hq.took, ['73 done']);
  }, timeout: wait);

  test('works / does not work: another outcome in hq is never shown as his', () async {
    final (store, hq) = await up();
    final w = itemOf(store, 73)!;
    hq.down = true;
    store.answerWait(w, kAwaitingOptions[1]);
    await until(() => store.decision(w.askId, w.id)?.phase == AnswerPhase.again);
    hq.open.remove(73); // "עובד" from another device
    hq.down = false;
    await until(() => seen(store, 73) == 'closed');
    expect((w.state, w.outcome, w.failed), (WaitState.answered, null, false));
    expect(w.answerLine, isNot(contains('לא עובד')));
    expect(hq.took, isEmpty);
  }, timeout: wait);

  test('approve and "לא" on the same item: only the first is sent', () async {
    final (store, hq) = await up();
    final w = itemOf(store, 71)!;
    expect(store.answerWait(w, _go), isTrue);
    expect(store.dismiss(w), isFalse);
    await until(() => hq.took.isNotEmpty);
    expect(store.dismiss(w), isFalse);
    await until(() => seen(store, 71) == 'closed');
    await Future<void>.delayed(const Duration(milliseconds: 1500));
    expect(hq.took, ['71 GO']);
  }, timeout: wait);

  test('someone else answered first: closed, and it does not say his answer was taken', () async {
    final (store, hq) = await up();
    hq.askAnswer = 'אלון';
    final w = itemOf(store, 72)!;
    store.answerWait(w, _oren);
    await until(() => store.error != null);
    expect(store.error, 'הפריט כבר טופל, ולכן התשובה לא נשלחה.');
    expect(store.errorReported, isFalse);
    expect(w.answerLine, isNot(contains('ענית')));
    await until(() => itemOf(store, 72) == null);
    expect(store.decision(w.askId, w.id), isNull);
  }, timeout: wait);

  test('a release declined on another device first: it does not say it was approved', () async {
    final (store, hq) = await up();
    hq.goState = 'dismissed';
    final w = itemOf(store, 71)!;
    store.answerWait(w, _go);
    await until(() => store.error != null);
    expect(store.error, 'הפריט כבר טופל, ולכן התשובה לא נשלחה.');
    expect(w.answerLine, isNot(contains('אישור נשלח')));
  }, timeout: wait);

  test('answered on what the device kept, while hq restarts: it waits for hq and is taken, for each kind', () async {
    final (first, hq) = await up();
    await kept(73, has: true);
    close(first);
    hq.down = true;
    final (store, _) = await up(hq: hq, fresh: false, wait: false);
    unawaited(store.start());
    await until(() => store.data != null);
    for (final (id, o) in [(71, _go), (72, _oren), (73, kAwaitingOptions.first)]) {
      store.answerWait(itemOf(store, id)!, o);
    }
    await Future<void>.delayed(const Duration(milliseconds: 1500));
    hq.down = false;
    await until(() => hq.took.length == 3, seconds: 15);
    expect(hq.took, unorderedEquals(['71 GO', '72 אורן', '73 done']));
    await until(() => [71, 72, 73].every((id) => seen(store, id) == 'closed'));
    expect([for (final id in [71, 72, 73]) seen(store, id)], everyElement('closed'));
    expect(store.error, isNull);
  }, timeout: wait);

  test('the app goes away within the 5 seconds: the answer goes at once', () async {
    final (store, hq) = await up(seconds: 5);
    store.answerWait(itemOf(store, 71)!, _go);
    store.sendAnswersNow();
    await until(() => hq.took.isNotEmpty, seconds: 2);
    expect(hq.took, ['71 GO']);
  }, timeout: wait);

  test('opened again while hq restarts: what he answered does not ask again from the copy on the device', () async {
    final (store, hq) = await up();
    hq.downAfterAnswer = true;
    store.answerWait(itemOf(store, 71)!, _go);
    await until(() => seen(store, 71) == 'closed');
    await kept(71, has: false);
    close(store);
    final (again, _) = await up(hq: hq, fresh: false, wait: false);
    await again.backend.restore();
    expect(itemOf(again, 72), isNotNull);
    expect(itemOf(again, 71), isNull);
  }, timeout: wait);

  test('the pile: an answer hq did not take comes back to it', () async {
    final (store, hq) = await up();
    hq.refuse = 500;
    final q = DecisionQueue(), w = itemOf(store, 71)!;
    q.sync(store.data!);
    store.answerWait(w, _go, onFailed: () => q.back(w.id));
    q.decided(w, 'אישרת');
    q.sync(store.data!);
    expect(q.done, contains(w.id));
    await until(() => store.notTaken(w.askId, w.id));
    q.sync(store.data!);
    expect(q.done, isEmpty);
    expect(q.order, contains(w.id));
    expect(q.lastId, isNull);
  }, timeout: wait);
}
