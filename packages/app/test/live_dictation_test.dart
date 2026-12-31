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
  var _events = StreamController<dynamic>();
  final connections = <List<Object>>[];
  var opened = 0, closed = false;
  var _confirmed = 0;
  Completer<void>? gate;
  Object? refuse;

  Future<LiveLink> connect() async {
    opened++;
    if (gate != null) await gate!.future;
    if (refuse != null) throw refuse!;
    if (connections.isNotEmpty) _events = StreamController<dynamic>();
    _confirmed = 0;
    final mine = <Object>[];
    connections.add(mine);
    return LiveLink(events: _events.stream, send: (f) { sent.add(f); mine.add(f); }, close: () => closed = true);
  }

  void text(String settled, String interim) => _events.add(jsonEncode({'type': 'text', 'settled': settled, 'interim': interim}));
  void done(String text) => _events.add(jsonEncode({'type': 'done', 'text': text}));
  void received() {
    _confirmed++;
    _events.add(jsonEncode({'type': 'received'}));
  }
  /// Confirms the sound this connection has and did not confirm yet.
  void confirm() {
    final has = connections.last.whereType<Uint8List>().fold(0, (n, b) => n + b.length) ~/ (64 * 1024);
    while (_confirmed < has) {
      received();
    }
  }

  void noFallback() => _events.add(jsonEncode({'type': 'no-fallback'}));
  void failed(String why) => _events.add(jsonEncode({'type': 'failed', 'why': why}));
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
  Uint8List take() => Uint8List(kDictateRate * 2);

  @override
  Future<void> cancel() async {}
}

Matcher why(DictationReason reason) => isA<DictationError>().having((e) => e.reason, 'reason', reason);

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
    expect(field(tester), 'תבדוק את הבילד. ותע', reason: 'the field is his again, with the words so far');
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
    await open(tester);
    await start(tester);
    final c = tester.state<State<ChatScreen>>(find.byType(ChatScreen));
    final text = (c as dynamic).controller as TextEditingController;
    text.value = const TextEditingValue(text: 'שלום סוף', selection: TextSelection.collapsed(offset: 4));
    hq.text('', 'באמצע');
    await settle(tester);
    expect(find.text('שלום באמצע סוף'), findsOneWidget);
    expect(text.text, 'שלום סוף', reason: 'the field itself is not touched yet');
    // While it records the button is the recording's. From the stop on the field is his again, and the end comes into it.
    expect(find.bySemanticsLabel('שליחה'), findsNothing);
    await stop(tester);
    expect(text.text, 'שלום באמצע סוף');
    expect(find.bySemanticsLabel('שליחה'), findsOneWidget);
    expect(find.bySemanticsLabel('הכתבה'), findsOneWidget);
    text.selection = const TextSelection.collapsed(offset: 2);
    hq.done('באמצע המשפט');
    await settle(tester);
    expect(text.text, 'שלום באמצע המשפט סוף');
    expect(text.selection, const TextSelection.collapsed(offset: 2), reason: 'where he is, he stays');
  });

  testWidgets('stop, and go on dictating at once: the end of the first and the second both land, each in its place', (tester) async {
    await open(tester);
    await start(tester);
    hq.text('החלק הראשון', '');
    await settle(tester);
    await stop(tester);
    final first = hq;
    expect(field(tester), 'החלק הראשון');
    hq = _Hq();
    await start(tester);
    hq.text('והשני', '');
    await settle(tester);
    expect(find.text('החלק הראשון והשני'), findsOneWidget);
    first.done('החלק הראשון נגמר.');
    await settle(tester);
    expect(find.text('החלק הראשון נגמר. והשני'), findsOneWidget);
    await stop(tester);
    hq.done('והשני גם.');
    await settle(tester);
    expect(field(tester), 'החלק הראשון נגמר. והשני גם.');
    expect(files.audio, isEmpty);
  });

  testWidgets('sent right after the stop: the message waits a moment for the last words, and not longer', (tester) async {
    final store = await open(tester);
    final before = mine(store);
    String last() => store.data!.chats['ido']!.items.whereType<UserMsg>().last.text;
    await start(tester);
    hq.text('תבדוק את הבילד', 'ותע');
    await settle(tester);
    await stop(tester);
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await settle(tester);
    expect(mine(store), before);
    hq.done('תבדוק את הבילד. ותעדכן אותי.');
    await settle(tester);
    expect(last(), 'תבדוק את הבילד. ותעדכן אותי.');
    expect(field(tester), '');

    hq = _Hq();
    await start(tester);
    hq.text('עוד משהו חשוב', 'מאו');
    await settle(tester);
    await stop(tester);
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await tester.pump(const Duration(milliseconds: 1600));
    await settle(tester);
    expect(last(), 'עוד משהו חשוב מאו');
    hq.done('עוד משהו חשוב מאוד למחר.');
    await settle(tester);
    expect(field(tester), 'מאוד למחר.', reason: 'what he sent does not come back, and the rest is not lost');
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets('sent right after the stop, and he leaves the conversation: the message goes out', (tester) async {
    final shown = ValueNotifier(true);
    final store = await pumpApp(tester, size: const Size(342, 1500),
        home: ValueListenableBuilder(valueListenable: shown, builder: (_, on, _) => on ? const ChatScreen(identityId: 'ido') : const SizedBox()));
    final before = mine(store);
    await start(tester);
    hq.text('תבדוק את הבילד', '');
    await settle(tester);
    await stop(tester);
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await tester.pump();
    shown.value = false;
    await tester.pump(const Duration(milliseconds: 1600));
    await settle(tester);
    expect(mine(store), before + 1);
    expect(store.data!.chats['ido']!.items.whereType<UserMsg>().last.text, 'תבדוק את הבילד');
    expect(store.data!.chats['ido']!.draft, '');
    hq.done('תבדוק את הבילד.');
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets('sent right after the stop, and he leaves: the last words that came in time go too; back already, nothing is sent twice', (tester) async {
    final shown = ValueNotifier(true);
    final store = await pumpApp(tester, size: const Size(342, 1500),
        home: ValueListenableBuilder(valueListenable: shown, builder: (_, on, _) => on ? const ChatScreen(identityId: 'ido') : const SizedBox()));
    Future<void> sendAndLeave() async {
      hq = _Hq();
      await start(tester);
      hq.text('תבדוק את הבילד', '');
      await settle(tester);
      await stop(tester);
      await tester.tap(find.bySemanticsLabel('שליחה'));
      await tester.pump();
      shown.value = false;
      await settle(tester);
    }

    final before = mine(store);
    await sendAndLeave();
    hq.done('תבדוק את הבילד. ותעדכן אותי.');
    await settle(tester);
    expect(mine(store), before + 1);
    expect(store.data!.chats['ido']!.items.whereType<UserMsg>().last.text, 'תבדוק את הבילד. ותעדכן אותי.');
    shown.value = true;
    await settle(tester);
    expect(field(tester), '');

    await sendAndLeave();
    shown.value = true;
    await settle(tester);
    hq.done('תבדוק את הבילד. ותעדכן אותי.');
    await settle(tester);
    expect(mine(store), before + 1);
    expect(field(tester), 'תבדוק את הבילד. ותעדכן אותי.');
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets('cut in the middle: the words stay, a new connection gets the sound from its start, and it goes on', (tester) async {
    await open(tester);
    await start(tester);
    mic.onAudio!(Uint8List.fromList([1]));
    hq.text('חצי משפט', '');
    await settle(tester);
    hq.drop();
    await settle(tester);
    mic.onAudio!(Uint8List.fromList([2]));
    expect(find.text('חצי משפט'), findsOneWidget);
    expect(find.text('החיבור נפל. ההקלטה ממשיכה, והטקסט יושלם.'), findsOneWidget);
    await tester.pump(const Duration(milliseconds: 1900));
    expect(hq.opened, 1, reason: 'hq needs 1.5 s to know that the service refused');
    await tester.pump(const Duration(milliseconds: 200));
    await settle(tester);
    expect(hq.connections, [
      [[1]],
      [[1], [2]],
    ]);
    hq.text('חצי', '');
    await settle(tester);
    expect(find.text('חצי משפט'), findsOneWidget, reason: 'the words do not go back while it catches up');
    hq.text('חצי משפט ועוד', '');
    await settle(tester);
    expect(find.text('חצי משפט ועוד'), findsOneWidget);
    expect(find.textContaining('החיבור נפל'), findsNothing);
    await stop(tester);
    hq.done('חצי משפט ועוד קצת.');
    await settle(tester);
    expect(field(tester), 'חצי משפט ועוד קצת.');
    expect(uploads, 0);
  });

  // A second of the clock at a time, with its sound; hq confirms what it has, as dictate-live.ts does.
  Future<void> speak(WidgetTester tester, int seconds, {bool confirmed = true}) async {
    for (var i = 0; i < seconds; i++) {
      mic.onAudio!(Uint8List(kDictateRate * 2));
      if (confirmed) hq.confirm();
      await tester.pump(const Duration(seconds: 1));
    }
    await settle(tester);
  }

  Finder on() => find.bySemanticsLabel('עצירת ההקלטה');
  Finder idleLine() => find.text('המיקרופון נכבה אחרי 60 שניות בלי מילים חדשות.');

  testWidgets('60 seconds with no new words: it stops as on a tap, says why, and a tap goes on at the cursor', (tester) async {
    final store = await open(tester);
    final before = mine(store);
    await tester.enterText(find.byType(TextField), 'היי תודה');
    tester.widget<TextField>(find.byType(TextField)).controller!.selection = const TextSelection.collapsed(offset: 3);
    await start(tester);
    await speak(tester, 20);
    hq.text('', 'תבדוק');
    await speak(tester, 55);
    expect(on(), findsOneWidget, reason: 'a pause of less than a minute');
    hq.text('תבדוק את', 'הבילד');
    await speak(tester, 59);
    expect(on(), findsOneWidget, reason: 'a new word starts the count again');
    expect(idleLine(), findsNothing);
    await speak(tester, 6);
    expect(on(), findsNothing);
    expect(hq.ended, isTrue);
    expect(field(tester), 'היי תבדוק את הבילד תודה');
    expect(idleLine(), findsOneWidget);
    hq.done('תבדוק את הבילד.');
    await settle(tester);
    expect(field(tester), 'היי תבדוק את הבילד. תודה');
    expect((mine(store), store.error, uploads), (before, null, 0));
    expect(find.bySemanticsLabel('שליחה'), findsOneWidget);
    expect(idleLine(), findsOneWidget, reason: 'it stays until he goes on');

    hq = _Hq();
    await start(tester);
    expect(idleLine(), findsNothing);
    hq.text('ותעדכן', '');
    await settle(tester);
    await stop(tester);
    hq.done('ותעדכן');
    await settle(tester);
    expect(field(tester), 'היי תבדוק את הבילד. ותעדכן תודה');
    expect(idleLine(), findsNothing, reason: 'he stopped it');
  });

  testWidgets('60 seconds and nothing was said: it turns off, and nothing is kept, sent or reported', (tester) async {
    final store = await open(tester);
    await start(tester);
    await speak(tester, 66);
    expect(on(), findsNothing);
    expect(idleLine(), findsOneWidget);
    expect(find.bySemanticsLabel('הכתבה'), findsOneWidget);
    expect(hq.ended, isTrue);
    hq.done('');
    await settle(tester);
    expect((field(tester), store.error, uploads), ('', null, 0));
    expect(files.audio, isEmpty);
    expect(Dictation.instance.jobs.pending, isEmpty);
    expect(hq.closed, isTrue);
  });

  testWidgets('he starts to speak as it turns off: the first words are on their way, and land', (tester) async {
    final store = await open(tester);
    await start(tester);
    await speak(tester, 66);
    expect(on(), findsNothing);
    hq.done('רגע, עוד משהו');
    await settle(tester);
    expect((field(tester), store.error, uploads), ('רגע, עוד משהו', null, 0));
  });

  testWidgets('it turns off with no words and the connection falls: the recording says what there was', (tester) async {
    final store = await open(tester);
    await start(tester);
    await speak(tester, 66);
    expect(files.audio, isNotEmpty);
    hq.drop();
    await settle(tester);
    expect((field(tester), store.error, uploads), ('מההקלטה 1 מההקלטה 2', null, 2));
  });

  testWidgets('the same, and the recording has no speech either: nothing is kept or reported', (tester) async {
    Dictation.instance = Dictation(
      recorder: mic,
      jobs: DictationJobs(files),
      live: () => LiveDictation(hq.connect),
      client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('{"text":""}', 200))),
    );
    final store = await open(tester);
    await start(tester);
    await speak(tester, 66);
    hq.drop();
    await settle(tester);
    expect((field(tester), store.error), ('', null));
    expect(files.audio, isEmpty);
    expect(idleLine(), findsOneWidget);
  });

  testWidgets('no words because the link is slow or gone is not silence; the count starts again with the connection', (tester) async {
    await open(tester);
    await start(tester);
    hq.received();
    hq.text('חצי משפט', '');
    await speak(tester, 50);
    hq.drop();
    hq.refuse = StateError('offline');
    await speak(tester, 90, confirmed: false);
    expect(on(), findsOneWidget);
    hq.refuse = null;
    while (hq.connections.length < 2) {
      await speak(tester, 1, confirmed: false);
    }
    hq.confirm();
    await settle(tester);
    expect(on(), findsOneWidget, reason: 'the sound of before, sent again, does not count');
    await speak(tester, 55);
    expect(on(), findsOneWidget);
    await speak(tester, 10);
    expect(on(), findsNothing);
    expect(field(tester), 'חצי משפט');
    hq.done('חצי משפט');
    await settle(tester);
  });

  testWidgets('hq is behind: words that are late do not turn it off, until it has the sound', (tester) async {
    await open(tester);
    await start(tester);
    hq.text('אחת', '');
    await settle(tester);
    for (var i = 0; i < 10; i++) {
      await speak(tester, 10, confirmed: false);
      hq.received(); // alive, 2 s of sound for every 10
    }
    await settle(tester);
    expect(on(), findsOneWidget);
    hq.text('אחת שתיים', '');
    await settle(tester);
    hq.confirm();
    await speak(tester, 50);
    expect(on(), findsOneWidget);
    await tester.tap(find.text('ביטול'));
    await tester.pump();
  });

  testWidgets('no live dictation: no words to count, and the recording goes on until he stops it', (tester) async {
    hq.refuse = StateError('503');
    await open(tester);
    await start(tester);
    await speak(tester, 180, confirmed: false);
    expect(on(), findsOneWidget);
    expect(find.text('3:00'), findsOneWidget);
    await stop(tester);
    expect(field(tester), 'מההקלטה 1 מההקלטה 2');
  });

  testWidgets('hq stops confirming the sound: the link is dead, also when nothing says so', (tester) async {
    final live = LiveDictation(hq.connect);
    await tester.pump();
    live.add(Uint8List(2));
    await tester.pump(LiveDictation.lost * 2);
    expect(hq.opened, 1, reason: 'an older hq never confirms');
    hq.received();
    await tester.pump();
    live.add(Uint8List(2));
    await tester.pump(LiveDictation.lost + LiveDictation.pause(0));
    await tester.pump();
    expect(hq.opened, 2);
    live.cancel();
  });

  testWidgets('it does not connect for ever: a few times to the service, and after the stop a few looks for hq', (tester) async {
    final live = LiveDictation(hq.connect);
    await tester.pump();
    hq.noFallback();
    await tester.pump();
    for (var i = 0; i < 20; i++) {
      hq.drop();
      await tester.pump(const Duration(seconds: 20));
      await tester.pump();
    }
    expect((hq.opened, live.failed), (LiveDictation.maxOpens, true));

    hq = _Hq();
    final off = LiveDictation(hq.connect);
    await tester.pump();
    hq.noFallback();
    await tester.pump();
    hq.refuse = StateError('503');
    hq.drop();
    await tester.pump();
    var over = false;
    unawaited(off.finish().then((_) => over = true));
    for (var i = 0; i < 20; i++) {
      await tester.pump(const Duration(seconds: 10));
    }
    expect((hq.opened, over), (1 + LiveDictation.maxMisses, true));
  });

  testWidgets('cut, and he stops before it is back: with a dictate-server the recording goes there at once', (tester) async {
    await open(tester);
    await start(tester);
    hq.text('חצי משפט', '');
    await settle(tester);
    hq.drop();
    await settle(tester);
    await stop(tester);
    await settle(tester);
    expect(hq.opened, 1);
    expect(field(tester), 'מההקלטה 1 מההקלטה 2');
  });

  testWidgets('past 13 minutes: cut between two sentences, the first part keeps its connection to its end, and the text is one', (tester) async {
    await open(tester);
    await start(tester);
    final first = hq;
    hq.text('החלק הראשון.', 'ועו');
    await settle(tester);
    hq = _Hq();
    await tester.pump(const Duration(seconds: 13 * 60 - 20));
    expect(hq.opened, 0, reason: 'not in the middle of a sentence yet');
    first.text('החלק הראשון. ועוד.', '');
    await settle(tester);
    await tester.pump(const Duration(seconds: 1));
    await settle(tester);
    expect((hq.opened, first.ended, first.closed), (1, true, false));
    mic.onAudio!(Uint8List.fromList([7]));
    expect(hq.sent, [[7]]);
    expect(first.sent.whereType<Uint8List>(), isEmpty);
    first.done('החלק הראשון. ועוד.');
    hq.text('השני', '');
    await settle(tester);
    expect(find.text('החלק הראשון. ועוד. השני'), findsOneWidget);
    await stop(tester);
    hq.done('השני.');
    await settle(tester);
    expect(field(tester), 'החלק הראשון. ועוד. השני.');
    expect(files.audio, isEmpty);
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
    hq.refuse = StateError('offline');
    hq.drop();
    await settle(tester);
    await stop(tester);
    expect(field(tester), 'חצי משפט ועוד');
    expect(find.bySemanticsLabel('שליחה'), findsOneWidget);
    expect(find.bySemanticsLabel('הכתבה'), findsOneWidget);
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('משלים את סוף ההכתבה'), findsOneWidget);
    await tester.pump(const Duration(seconds: 4));
    await settle(tester);
    final looked = hq.opened;
    expect(store.isDictated('ido'), isTrue);
    expect(asked, 0, reason: 'the connection may be gone too, and there is nothing to ask');
    expect(files.audio, isNotEmpty);
    expect(store.error, isNull);
    expect(find.text('אולי חסר סוף הטקסט. אורך ההקלטה 1:10'), findsOneWidget, reason: 'this hq did not say how much it had: no times are made up');
    expect(find.text('אין חיבור לשירות ההכתבה.'), findsOneWidget);
    expect(find.textContaining('אין בשרת הזה'), findsNothing);
    expect(find.bySemanticsLabel('שליחה'), findsOneWidget);
    await tester.pump(const Duration(seconds: 3));
    expect(hq.opened, looked, reason: 'no other try until he asks');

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
    expect(field(tester), 'היי, חצי משפט ועוד. תודה', reason: 'the field is his while it goes out');
    hq.done('חצי משפט ועוד קצת עד הסוף');
    await settle(tester);
    expect(field(tester), 'היי, חצי משפט ועוד קצת עד הסוף. תודה');
    expect(hq.opened, 1);
    expect(asked, 0);
    expect(files.audio, isEmpty);
    expect(find.text('לנסות שוב'), findsNothing);
    await tester.pump(const Duration(seconds: 10));
  });

  // A server with no dictate-server, a first connection that confirmed the sound, and 70 s of recording.
  Future<void> dictate(WidgetTester tester, {int seconds = 40}) async {
    await open(tester);
    await start(tester);
    hq.noFallback();
    await speak(tester, seconds);
    hq.text('חצי משפט', '');
    await settle(tester);
  }

  testWidgets('a failure the service told of shows at once, with the part that is missing and why; the words stay', (tester) async {
    for (final (said, text, again) in [('service', 'שירות ההכתבה החזיר שגיאה.', true), ('refused', 'שירות ההכתבה סירב לבקשה.', false)]) {
      hq = _Hq();
      await dictate(tester);
      await stop(tester);
      hq.failed(said);
      hq.drop();
      await settle(tester); // no time passes
      expect(hq.opened, 1);
      expect(find.text('חלק מההקלטה לא תומלל: בערך 0:38 עד 1:10'), findsOneWidget);
      expect(find.text(text), findsOneWidget);
      expect(find.text('לנסות שוב'), again ? findsOneWidget : findsNothing);
      expect(field(tester), 'חצי משפט');
      await tester.pumpWidget(const SizedBox());
      Dictation.instance = Dictation(recorder: mic, jobs: DictationJobs(files = MemoryDictationFiles()), live: () => LiveDictation(hq.connect), client: Dictation.instance.client);
    }
  });

  testWidgets('the service went quiet: the sound goes out once more by itself, and only then is it said', (tester) async {
    for (final works in [true, false]) {
      hq = _Hq();
      await dictate(tester);
      await stop(tester);
      hq.failed('timeout');
      hq.drop();
      await settle(tester);
      expect(find.text('לנסות שוב'), findsNothing);
      expect(field(tester), 'חצי משפט');
      await tester.pump(LiveDictation.pause(0));
      await settle(tester);
      expect(hq.opened, 2);
      expect(hq.connections.last.whereType<Uint8List>().fold(0, (n, b) => n + b.length), hq.connections.first.whereType<Uint8List>().fold(0, (n, b) => n + b.length));
      if (works) {
        hq.done('חצי משפט ועוד הסוף');
        await settle(tester);
        expect(field(tester), 'חצי משפט ועוד הסוף');
        expect(files.audio, isEmpty);
      } else {
        hq.failed('timeout');
        hq.drop();
        await settle(tester);
        expect(hq.opened, 2);
        expect(find.text('חלק מההקלטה לא תומלל: בערך 0:38 עד 1:10'), findsOneWidget);
        expect(find.text('שירות ההכתבה לא ענה בזמן.'), findsOneWidget);
        expect(find.text('לנסות שוב'), findsOneWidget);
      }
      await tester.pumpWidget(const SizedBox());
      Dictation.instance = Dictation(recorder: mic, jobs: DictationJobs(files = MemoryDictationFiles()), live: () => LiveDictation(hq.connect), client: Dictation.instance.client);
    }
  });

  testWidgets('it fails while the message waits for its last words: the message goes, and the failure is still said', (tester) async {
    final store = await open(tester);
    await start(tester);
    hq.noFallback();
    hq.text('חצי משפט', '');
    await settle(tester);
    await stop(tester);
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await tester.pump(const Duration(milliseconds: 500));
    hq.failed('service');
    hq.drop();
    await settle(tester);
    await settle(tester);
    expect(store.data!.chats['ido']!.items.whereType<UserMsg>().last.text, 'חצי משפט');
    expect(find.text('לנסות שוב'), findsOneWidget);
    await tester.pump(const Duration(seconds: 4));
    expect(find.text('לנסות שוב'), findsOneWidget);
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('לנסות שוב'), findsNothing);
  });

  testWidgets('refused while he records: not asked again, and said as soon as he stops', (tester) async {
    await dictate(tester);
    hq.failed('refused');
    hq.drop();
    await speak(tester, 30, confirmed: false);
    expect(hq.opened, 1);
    expect(on(), findsOneWidget);
    await stop(tester);
    expect(find.text('שירות ההכתבה סירב לבקשה.'), findsOneWidget);
    expect(hq.opened, 1);
  });

  testWidgets('hq says no to the next connection: that is an answer, and no other one is opened', (tester) async {
    await dictate(tester);
    hq.refuse = const LiveRefused(DictationReason.service);
    hq.drop();
    await settle(tester);
    await stop(tester);
    await tester.pump(LiveDictation.pause(0));
    await settle(tester);
    expect(hq.opened, 2);
    expect(find.text('שירות ההכתבה החזיר שגיאה.'), findsOneWidget);
  });

  testWidgets('the reason is the one of the last connection, not of one before it', (tester) async {
    await dictate(tester);
    hq.failed('service');
    hq.refuse = const LiveRefused(DictationReason.signedOut);
    hq.drop();
    await tester.pump(LiveDictation.pause(0));
    await settle(tester);
    await stop(tester);
    expect(hq.opened, 2);
    expect(find.text('שירות ההכתבה החזיר שגיאה.'), findsNothing);
    expect(find.text('לנסות שוב'), findsNothing);
  });

  testWidgets('a slow end that goes on is not a failure, however long', (tester) async {
    await dictate(tester);
    await stop(tester);
    for (var i = 0; i < 6; i++) {
      await tester.pump(LiveDictation.patience(0) - const Duration(seconds: 1));
      i.isEven ? hq.received() : hq.text('חצי משפט ועוד $i', '');
      await settle(tester);
    }
    expect(find.text('לנסות שוב'), findsNothing);
    hq.done('חצי משפט ועוד הסוף');
    await settle(tester);
    expect(field(tester), 'חצי משפט ועוד הסוף');
    expect(files.audio, isEmpty);
  });

  testWidgets('the longest wait after the stop, with nothing from hq: one more connection, and then it is said', (tester) async {
    await dictate(tester);
    await stop(tester);
    await tester.pump(LiveDictation.patience(0));
    await tester.pump(LiveDictation.pause(0));
    await settle(tester);
    expect(hq.opened, 2);
    expect(files.audio, isNotEmpty);
    expect(find.text('לנסות שוב'), findsNothing);
    await tester.pump(LiveDictation.patience(kDictateRate * 2 * 40));
    await settle(tester);
    expect(hq.opened, 2);
    expect(find.text('לנסות שוב'), findsOneWidget);
    expect(field(tester), 'חצי משפט');
  });

  testWidgets('a part of a dictation that was cut at 13 minutes: the times are of the whole dictation', (tester) async {
    final answers = [http.Response('{"text":"a"}', 200), http.Response('', 500)];
    Dictation.instance = Dictation(recorder: mic, jobs: DictationJobs(files),
        client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => answers.removeAt(0))));
    await open(tester);
    await start(tester);
    await tester.pump(const Duration(seconds: 13 * 60));
    await settle(tester);
    await stop(tester); // the microphone here gives a second for the first part, and 70 for the second
    expect(find.text('ההקלטה לא תומללה: 0:01 עד 1:11'), findsOneWidget);
  });

  testWidgets('another try never overwrites his own words: a part inside a word, twice, or in a draft written after it was sent', (tester) async {
    await open(tester);
    Future<void> check(String part, List<String> drafts, String draft, String then) async {
      hq = _Hq();
      await start(tester);
      hq.noFallback();
      hq.text(part, '');
      await settle(tester);
      hq.refuse = StateError('offline');
      hq.drop();
      await stop(tester);
      await tester.pump(const Duration(seconds: 5));
      await settle(tester);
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
    await expectLater(jobs.run(job, client), throwsA(why(DictationReason.noText)));
    final live = LiveDictation(hq.connect);
    hq
      ..noFallback()
      ..done('');
    await expectLater(jobs.run(job, client, live: live, again: true), throwsA(why(DictationReason.noText)));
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
    Future<void> again(_Hq to, void Function() then, {bool auto = false}) async {
      final run = jobs.run(job, client, live: LiveDictation(to.connect), again: true, auto: auto)..ignore();
      await Future<void>.delayed(Duration.zero);
      then();
      await run;
    }

    final first = _Hq(), second = _Hq();
    await expectLater(again(first, () => first..noFallback()..text('חצי משפט ועוד', '')..drop()), throwsA(why(DictationReason.noConnection)));
    expect(jobs.take('ido'), [(text: 'חצי משפט ועוד', instead: '')]);
    await expectLater(again(second, () => second..noFallback()..text('חצי', '')..drop()), throwsA(why(DictationReason.noConnection)));
    expect(jobs.take('ido'), isEmpty);
    expect(job.placed, 'חצי משפט ועוד');
    final off = _Hq()..refuse = StateError('503');
    await expectLater(again(off, () {}, auto: true), throwsA(why(DictationReason.service)));
    await expectLater(again(off, () {}, auto: true), throwsA(why(DictationReason.noService)));
    expect((first.opened, second.opened, off.opened), (1, 1, 2));
    expect(files.audio, isNotEmpty);
  });

  testWidgets('another try waits as long as hq says it receives, and not for ever', (tester) async {
    final live = LiveDictation(hq.connect)..replay(Uint8List(kDictateRate * 2));
    String? text = 'waiting';
    unawaited(live.finish().then((t) => text = t));
    await tester.pump(LiveDictation.patience(kDictateRate * 2) - const Duration(seconds: 1));
    hq.received();
    await tester.pump(LiveDictation.patience(kDictateRate * 2) - const Duration(seconds: 1));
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
    await pumpEventQueue(); // saved

    final reopened = DictationJobs(files);
    await reopened.load();
    await reopened.run(reopened.pending.single, client);
    expect(reopened.take('ido'), [(text: 'a whole sentence', instead: 'חצי משפט')]);
    await pumpEventQueue(); // deleted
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
    await tester.pump(LiveDictation.patience(0));
    await settle(tester);
    expect(field(tester), 'מההקלטה 1 מההקלטה 2');
  });

  testWidgets('cancelled: nothing goes into the field; the microphone broke: the words so far do; the connection closes', (tester) async {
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
    expect(field(tester), 'חצי', reason: 'the words he saw stay');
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
