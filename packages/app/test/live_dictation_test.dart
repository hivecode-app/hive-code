// Live dictation: the text in the field while he speaks, and what happens when the connection does not hold.
// hq's side of it is packages/hq/test/dictate-live.test.ts.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:agent_company/data/dictation.dart';
import 'package:agent_company/data/dictation_files.dart';
import 'package:agent_company/data/live_dictation.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers.dart';

/// hq's end of one connection.
class _Hq {
  final sent = <Object>[];
  final _events = StreamController<dynamic>();
  var opened = 0, closed = false;
  Completer<void>? gate;
  Object? refuse;

  Future<LiveLink> connect() async {
    opened++;
    if (gate != null) await gate!.future;
    if (refuse != null) throw refuse!;
    return LiveLink(events: _events.stream, send: sent.add, close: () => closed = true);
  }

  void text(String settled, String interim) => _events.add(jsonEncode({'type': 'text', 'settled': settled, 'interim': interim}));
  void done(String text) => _events.add(jsonEncode({'type': 'done', 'text': text}));
  void received() => _events.add(jsonEncode({'type': 'received'}));
  void noFallback() => _events.add(jsonEncode({'type': 'no-fallback'}));
  void drop() => _events.close();
  bool get ended => sent.whereType<String>().any((s) => s.contains('"end"'));
}

class _Mic implements Recorder {
  void Function(Uint8List)? onAudio;
  Object? broken;
  @override
  Future<void> start({void Function(Uint8List pcm)? onAudio}) async => this.onAudio = onAudio;
  @override
  Future<Uint8List> stop() async {
    if (broken != null) throw broken!;
    return Uint8List(kDictateRate * 2 * 70); // two pieces
  }

  @override
  Future<void> cancel() async {}
}

void main() {
  late _Hq hq;
  late _Mic mic;
  late int uploads;
  late MemoryDictationFiles files;
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    hq = _Hq();
    mic = _Mic();
    uploads = 0;
    files = MemoryDictationFiles();
    Dictation.instance = Dictation(
      recorder: mic,
      jobs: DictationJobs(files),
      live: () => LiveDictation(hq.connect),
      client: DictateClient(
        baseUrl: 'https://d.example',
        token: 't',
        client: MockClient((_) async => http.Response('{"text":"מההקלטה ${++uploads}"}', 200, headers: {'content-type': 'application/json; charset=utf-8'})),
      ),
    );
  });

  Future<AppStore> open(WidgetTester tester) => pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 4; i++) {
      await tester.pump();
    }
  }

  Future<void> start(WidgetTester tester) async {
    await tester.tap(find.bySemanticsLabel('הכתבה'));
    await settle(tester);
  }

  Future<void> stop(WidgetTester tester) async {
    await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
    await settle(tester);
  }

  String field(WidgetTester tester) => tester.widget<TextField>(find.byType(TextField)).controller!.text;
  int mine(AppStore s) => s.data!.chats['ido']!.items.whereType<UserMsg>().length;

  testWidgets('the words show while he speaks and change until they are final; nothing is sent', (tester) async {
    final store = await open(tester);
    final before = mine(store);
    await start(tester);
    mic.onAudio!(Uint8List.fromList([1, 2]));
    hq.text('', 'תבדוק');
    await settle(tester);
    expect(find.text('תבדוק'), findsOneWidget);
    hq.text('תבדוק את הבילד.', 'ותע');
    await settle(tester);
    expect(find.text('תבדוק'), findsNothing);
    expect(find.text('תבדוק את הבילד. ותע'), findsOneWidget);
    expect(find.text('0:00'), findsOneWidget);
    expect(store.data!.chats['ido']!.draft, '', reason: 'text that may still change is not a draft');
    await stop(tester);
    expect(files.audio, isNotEmpty, reason: 'the recording is saved before the end is waited for');
    expect(find.text('תבדוק את הבילד. ותע'), findsOneWidget, reason: 'no blank field while the last words come');
    expect(hq.sent.first, [1, 2]);
    expect(hq.ended, isTrue);
    hq.done('תבדוק את הבילד. ותעדכן אותי.');
    await settle(tester);
    expect(field(tester), 'תבדוק את הבילד. ותעדכן אותי.');
    expect(uploads, 0);
    expect(files.audio, isEmpty);
    expect(hq.closed, isTrue);
    expect(mine(store), before);
  });

  testWidgets('what was already written stays, before and after the cursor', (tester) async {
    final store = await open(tester);
    await start(tester);
    final c = tester.state<State<ChatScreen>>(find.byType(ChatScreen));
    final text = (c as dynamic).controller as TextEditingController;
    text.value = const TextEditingValue(text: 'שלום סוף', selection: TextSelection.collapsed(offset: 4));
    hq.text('', 'באמצע');
    await settle(tester);
    expect(find.text('שלום באמצע סוף'), findsOneWidget);
    expect(text.text, 'שלום סוף', reason: 'the field itself is not touched yet');
    // The button stays the recording's: stop while it records, and nothing goes out until the text is in.
    final before = mine(store);
    expect(find.bySemanticsLabel('שליחה'), findsNothing);
    await stop(tester);
    expect(find.bySemanticsLabel('שליחה'), findsNothing);
    await tester.tap(find.bySemanticsLabel('מתמלל').last, warnIfMissed: false);
    hq.done('באמצע');
    await settle(tester);
    expect(mine(store), before);
    expect(text.text, 'שלום באמצע סוף');
    expect(find.bySemanticsLabel('שליחה'), findsOneWidget);
  });

  testWidgets('cut in the middle: the text stays, he is told, and all of it comes from the recording, with no second try', (tester) async {
    await open(tester);
    await start(tester);
    hq.text('חצי משפט', '');
    await settle(tester);
    hq.drop();
    await settle(tester);
    expect(find.text('חצי משפט'), findsOneWidget);
    expect(find.text('הטקסט החי נעצר. ההקלטה ממשיכה, והטקסט המלא יופיע בסוף.'), findsOneWidget);
    mic.onAudio!(Uint8List(2));
    await tester.pump(const Duration(seconds: 30));
    expect(hq.opened, 1);
    await stop(tester);
    await settle(tester);
    expect(field(tester), 'מההקלטה 1 מההקלטה 2');
  });

  testWidgets('cut in the middle on a server with no dictate-server: the text goes into the field and the recording stays', (tester) async {
    var asked = 0;
    Dictation.instance = Dictation(
      recorder: mic,
      jobs: DictationJobs(files),
      live: () => LiveDictation(hq.connect),
      client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async {
        asked++;
        throw http.ClientException('offline');
      })),
    );
    final store = await open(tester);
    await start(tester);
    hq.noFallback();
    hq.text('חצי משפט', 'ועוד');
    await settle(tester);
    hq.drop();
    await settle(tester);
    expect(find.text('הטקסט החי נעצר. ההקלטה ממשיכה ותישמר, ומה שהופיע עד עכשיו ייכנס להודעה.'), findsOneWidget);
    await stop(tester);
    await settle(tester);
    expect(field(tester), 'חצי משפט ועוד');
    expect(store.isDictated('ido'), isTrue);
    expect(asked, 0, reason: 'the connection may be gone too, and there is nothing to ask');
    expect(files.audio, isNotEmpty);
    expect(store.error, 'אולי חסר הסוף של הטקסט. ההקלטה נשמרה, ואפשר לנסות שוב.');
    expect(find.textContaining('אולי חסר הסוף של ההקלטה'), findsOneWidget);
    expect(find.textContaining('אין בשרת הזה'), findsNothing);
    expect(find.bySemanticsLabel('שליחה'), findsOneWidget);
    await tester.pump(const Duration(seconds: 30));
    expect(hq.opened, 1, reason: 'no other try until he asks');

    // One tap, one connection: the whole recording goes out, and its text replaces the part, with what he added around it.
    await tester.enterText(find.byType(TextField), 'היי, חצי משפט ועוד. תודה');
    hq = _Hq();
    await tester.tap(find.text('לנסות שוב'));
    await settle(tester);
    expect(hq.sent.whereType<Uint8List>().fold(0, (n, b) => n + b.length), kDictateRate * 2 * 70);
    expect(hq.ended, isTrue);
    hq.noFallback();
    hq.text('חצי משפט ועוד קצת', '');
    await settle(tester);
    expect(find.text('היי, חצי משפט ועוד קצת. תודה'), findsOneWidget, reason: 'the part is not shown twice');
    hq.done('חצי משפט ועוד קצת עד הסוף');
    await settle(tester);
    expect(field(tester), 'היי, חצי משפט ועוד קצת עד הסוף. תודה');
    expect(hq.opened, 1);
    expect(asked, 0);
    expect(files.audio, isEmpty);
    expect(find.text('לנסות שוב'), findsNothing);
    await tester.pump(const Duration(seconds: 10));
  });

  testWidgets('another try never overwrites his own words: a part inside a word, twice, or in a draft written after it was sent', (tester) async {
    await open(tester);
    Future<void> check(String part, List<String> drafts, String draft, String then) async {
      hq = _Hq();
      await start(tester);
      hq.noFallback();
      hq.text(part, '');
      await settle(tester);
      hq.drop();
      await stop(tester);
      expect(field(tester), part);
      for (final d in [...drafts, draft]) {
        await tester.enterText(find.byType(TextField), d);
      }
      hq = _Hq();
      await tester.tap(find.text('לנסות שוב'));
      await settle(tester);
      hq.done('NEW');
      await settle(tester);
      expect(field(tester), then);
      await tester.enterText(find.byType(TextField), '');
      await settle(tester);
    }

    await check('the', [], 'Ask the other team', 'Ask NEW other team');
    await check('the', [], 'Ask other team', 'Ask other team NEW');
    await check('שלום', [], 'שלומית', 'שלומית NEW');
    await check('the', [], 'the one or the other', 'the one or the other NEW');
    await check('the', [''], 'Ask the team', 'Ask the team NEW');
    await tester.pump(const Duration(seconds: 10));
  });

  test('another try that hears nothing keeps a recording that had words in it, also after a restart', () async {
    final client = DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('{"text":""}', 200)));
    final jobs = DictationJobs(files);
    final job = await jobs.add('ido', Uint8List(kDictateRate * 2));
    job.placed = 'חצי משפט';
    await expectLater(jobs.run(job, client), throwsA(same(kPartial)));
    final live = LiveDictation(hq.connect);
    hq
      ..noFallback()
      ..done('');
    await expectLater(jobs.run(job, client, live: live, again: true), throwsA(same(kPartial)));
    final reopened = DictationJobs(files);
    await reopened.load();
    expect(reopened.take('ido'), isEmpty);
    expect(reopened.pending.single.placed, 'חצי משפט');
    expect(files.audio, isNotEmpty);
  });

  testWidgets('no speech: he is told, and no recording is kept', (tester) async {
    final store = await open(tester);
    await start(tester);
    hq.noFallback();
    await stop(tester);
    hq.done('');
    await settle(tester);
    expect(store.error, 'לא נשמע דיבור.');
    expect(files.audio, isEmpty);
    expect(find.text('לנסות שוב'), findsNothing);
    expect(field(tester), '');
    await tester.pump(const Duration(seconds: 10));
  });

  test('another try: a fall keeps the recording, neither service is said only when hq says so, and the longer part stays', () async {
    final answers = [http.Response('', 503), http.Response('{"code":"no_dictate_server"}', 503)];
    final client = DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => answers.removeAt(0)));
    final jobs = DictationJobs(files);
    final job = await jobs.add('ido', Uint8List(kDictateRate * 2));
    Future<void> again(_Hq to, void Function() then) async {
      final run = jobs.run(job, client, live: LiveDictation(to.connect), again: true)..ignore();
      await Future<void>.delayed(Duration.zero);
      then();
      await run;
    }

    Matcher fails({required bool noService}) => throwsA(isA<DictationError>().having((e) => e.noService, 'noService', noService));

    final first = _Hq(), second = _Hq();
    await expectLater(again(first, () => first..noFallback()..text('חצי משפט ועוד', '')..drop()), throwsA(same(kPartial)));
    expect(jobs.take('ido'), [(text: 'חצי משפט ועוד', instead: '')]);
    await expectLater(again(second, () => second..noFallback()..text('חצי', '')..drop()), throwsA(same(kPartial)));
    expect(jobs.take('ido'), isEmpty);
    expect(job.placed, 'חצי משפט ועוד');
    final off = _Hq()..refuse = StateError('503');
    await expectLater(again(off, () {}), fails(noService: false));
    await expectLater(again(off, () {}), fails(noService: true));
    expect((first.opened, second.opened, off.opened), (1, 1, 2));
    expect(files.audio, isNotEmpty);
  });

  testWidgets('another try waits as long as hq says it receives, and not for ever', (tester) async {
    final live = LiveDictation(hq.connect)..replay(Uint8List(kDictateRate * 2));
    String? text = 'waiting';
    unawaited(live.finish().then((t) => text = t));
    await tester.pump(LiveDictation.replaySilence - const Duration(seconds: 1));
    hq.received();
    await tester.pump(LiveDictation.replaySilence - const Duration(seconds: 1));
    expect(text, 'waiting');
    await tester.pump(const Duration(seconds: 2));
    expect(text, isNull);
    expect(hq.closed, isTrue);
  });

  test('nothing said on a server with no dictate-server: no speech, and not a missing service', () async {
    final jobs = DictationJobs(files);
    final job = await jobs.add('ido', Uint8List(kDictateRate * 2));
    final live = LiveDictation(hq.connect);
    hq.noFallback();
    final run = jobs.run(job, DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('', 500))), live: live);
    hq.done('');
    await expectLater(run, throwsA(same(kNoSpeech)));
    expect(jobs.pending, isEmpty);
  });

  test('the recording comes back empty after live words were shown: the words are the text', () async {
    final jobs = DictationJobs(files);
    final job = await jobs.add('ido', Uint8List(kDictateRate * 2));
    final live = LiveDictation(hq.connect);
    hq.text('חצי משפט', '');
    await Future<void>.delayed(Duration.zero);
    hq.drop();
    await Future<void>.delayed(Duration.zero);
    await jobs.run(job, DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('{"text":""}', 200))), live: live);
    expect(jobs.take('ido').single.text, 'חצי משפט');
  });

  test('a live text that fell goes into the field once, and after a restart the whole text still replaces it', () async {
    final answers = [http.Response('', 502), http.Response('{"text":"a whole sentence"}', 200)];
    final client = DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => answers.removeAt(0)));
    final live = LiveDictation(hq.connect);
    hq.text('חצי משפט', '');
    await Future<void>.delayed(Duration.zero);
    hq.drop();
    await Future<void>.delayed(Duration.zero);
    final first = DictationJobs(files);
    final job = await first.add('ido', Uint8List(kDictateRate * 2));
    await expectLater(first.run(job, client, live: live), throwsA(isA<DictationError>()));
    expect(first.take('ido'), [(text: 'חצי משפט', instead: '')]);
    expect(first.take('ido'), isEmpty);

    final reopened = DictationJobs(files);
    await reopened.load();
    await reopened.run(reopened.pending.single, client);
    expect(reopened.take('ido'), [(text: 'a whole sentence', instead: 'חצי משפט')]);
    expect(files.audio, isEmpty);
  });

  testWidgets('switched off, or no answer to the connection: dictation as it always was', (tester) async {
    hq.refuse = StateError('503');
    final store = await open(tester);
    await start(tester);
    expect(find.text('0:00'), findsOneWidget);
    expect(find.textContaining('הטקסט החי'), findsNothing);
    await stop(tester);
    await settle(tester);
    expect(field(tester), 'מההקלטה 1 מההקלטה 2');
    expect(hq.opened, 1);
    expect(store.error, isNull);
  });

  testWidgets('switched off: a draft can be sent while the recording is transcribed', (tester) async {
    hq.refuse = StateError('503');
    final upload = Completer<http.Response>();
    Dictation.instance = Dictation(
      recorder: mic,
      jobs: DictationJobs(files),
      live: () => LiveDictation(hq.connect),
      client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) => upload.future)),
    );
    final store = await open(tester);
    final before = mine(store);
    await tester.enterText(find.byType(TextField), 'draft');
    await start(tester);
    await stop(tester);
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await settle(tester);
    expect(mine(store), before + 1);
    upload.complete(http.Response('{"text":"x"}', 200, headers: {'content-type': 'application/json; charset=utf-8'}));
    await settle(tester);
    expect(field(tester), 'x x');
  });

  testWidgets('no last word after the end: after the silence it is taken from the recording', (tester) async {
    await open(tester);
    await start(tester);
    hq.text('משהו', '');
    await stop(tester);
    expect(uploads, 0);
    await tester.pump(LiveDictation.silence);
    await settle(tester);
    expect(field(tester), 'מההקלטה 1 מההקלטה 2');
  });

  testWidgets('cancelled, or the microphone broke: the connection closes and nothing goes into the field', (tester) async {
    final store = await open(tester);
    await start(tester);
    hq.text('לא חשוב', '');
    await settle(tester);
    await tester.tap(find.text('ביטול'));
    await settle(tester);
    expect(hq.closed, isTrue);
    expect(field(tester), '');
    hq = _Hq();
    mic.broken = const DictationError('המיקרופון נפל');
    await start(tester);
    hq.text('חצי', '');
    await settle(tester);
    await stop(tester);
    expect(hq.closed, isTrue);
    expect(field(tester), '');
    expect(store.error, 'המיקרופון נפל');
    expect(find.bySemanticsLabel('הכתבה'), findsOneWidget);
  });

  testWidgets('a dictated message says so to hq until the field is emptied, also after it is pulled back', (tester) async {
    final store = await open(tester);
    await start(tester);
    await stop(tester);
    hq.done('הוכתב');
    await settle(tester);
    expect(store.isDictated('ido'), isTrue);
    await tester.enterText(find.byType(TextField), 'הוכתב ותוקן');
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await settle(tester);
    final sent = store.data!.chats['ido']!.items.whereType<UserMsg>().last;
    expect((sent.text, sent.dictated), ('הוכתב ותוקן', true));
    expect(store.isDictated('ido'), isFalse);
    sent.delivery = Delivery.queued; // not read yet
    expect(await store.retract('ido', sent), sent.text);
    expect(store.isDictated('ido'), isTrue);
    await tester.enterText(find.byType(TextField), sent.text); // as the chat puts it back
    await tester.enterText(find.byType(TextField), '');
    await tester.enterText(find.byType(TextField), 'הוקלד');
    await settle(tester);
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await settle(tester);
    expect(store.data!.chats['ido']!.items.whereType<UserMsg>().last.dictated, isFalse);
    await tester.pump(const Duration(seconds: 5));
  });

  test('sound recorded before the connection is up waits for it, in order, and the end comes last', () async {
    hq.gate = Completer<void>();
    final live = LiveDictation(hq.connect);
    live.add(Uint8List.fromList([1]));
    live.add(Uint8List.fromList([2]));
    final text = live.finish();
    hq.gate!.complete();
    await Future<void>.delayed(Duration.zero);
    expect(hq.sent, [
      [1],
      [2],
      '{"type":"end"}',
    ]);
    hq.done('');
    expect(await text, isNull, reason: 'nothing heard: the recording decides');
  });
}
