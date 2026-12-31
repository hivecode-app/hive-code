// A document in the app: how it is split, how it reads, and what goes to the worker from it.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/dictation.dart';
import 'package:agent_company/data/dictation_files.dart';
import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/live_dictation.dart';
import 'package:agent_company/data/manager_talk.dart';
import 'package:agent_company/ui/chat/markdown.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:agent_company/ui/media/doc_parse.dart';
import 'package:agent_company/ui/media/document.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'helpers.dart' show kDemoNow;
import 'product_test.dart' show productApp;

const _png = 'iVBORw0KGgoAAAANSUhEUgAAAUAAAAB4CAIAAAAMrLyJAAABGUlEQVR42u3TQQkAAAgEwQthNGPY/20IX8LAJFjY1DTwVCQAAwMGBgwMBgYMDBgYMDAYGDAwYGAwMGBgwMCAgcHAgIEBAwMGBgMDBgYMDAYGDAwYGDAwGBgwMGBgwMBgYMDAgIHBwICBAQMDBgYDAwYGDAwGVgEMDBgYMDAYGDAwYGDAwGBgwMCAgcHAgIEBAwMGBgMDBgYMDBgYDAwYGDAwGBgwMGBgwMBgYMDAgIEBA4OBAQMDBgYDAwYGDAwYGAwMGBgwMBgYMDBgYMDAYGDAwICBAQODgQEDAwYGAwMGBgwMGBgMDBgYMDBgYDAwYGDAwGBgwMCAgQEDg4EBAwMGBgwMBgYMDBgYDAwYGDAwYGAwMGBg4GoBG28/Rc/PzwoAAAAASUVORK5CYII=';

const _he = '''
# מה לקחת מאפטו

עברתי על כל המסכים של אפטו. למטה הכללים שמצאתי, ועל כל אחד אפשר להחליט בנפרד.

## בקצרה

- **מה טוב:** הטקסט קצר, והפעולה החשובה תמיד למטה.
- **מה פחות:** יותר מדי צבעים, ב-`dashboard` יש שישה.

## כלל אחד לכל המסכים

הכפתור הראשי נמצא [בתחתית המסך](https://example.com), בהישג האגודל.

- רק כפתור אחד בצבע מלא
- שאר הכפתורים באפור

[choice: לקחת | לא לקחת]

### איפה זה כבר קיים

| מסך | היום | מה ישתנה |
|---|---|---|
| משימות | הכפתור למעלה, ליד הכותרת, וקשה להגיע אליו ביד אחת | יורד לתחתית המסך |
| הגדרות | אין כפתור ראשי, וכל שורה פותחת מסך | בלי שינוי |

## צבעים

![לוח הצבעים](colors.png)

![מהרשת](https://example.com/a.png)

[choice: לקחת | לא לקחת]
''';

const _en = '''
# What to take from Apto

I went through every screen. The rules are below, and each can be decided on its own.

## In short

- **Good:** short text, and the main action is always at the bottom.
- **Less good:** too many colours, six of them in `dashboard`.

## One rule for every screen

The main button is [at the bottom](https://example.com), where the thumb is.

1. One button in a full colour
2. The rest are grey

[choice: Take | Leave]

## Numbers

| Screen | Today | After |
|---|---|---|
| Tasks | 3 | 1 |
| Chats | 2 | 1 |
''';

class _Docs extends FakeBackend {
  _Docs(this.text) : super(simulate: false, now: kDemoNow);
  String text;
  int latest = 1;
  bool ok = true, broken = false;
  bool failOnce = false;
  final said = <String>[], images = <String>[], ids = <String>[];
  final choices = <String, ({String choice, String? sent})>{};
  final notes = <Map<String, dynamic>>[];
  Completer<void>? slow;

  Map<String, dynamic> get info => {
    'id': 'a-doc', 'kind': 'doc', 'owner': 'dana', 'task_id': 7, 'title': parseDoc(text).title, 'latest': latest, 'expires_at': 0, 'pinned': true, 'expired': false,
    'minutes': 8, 'choices': parseDoc(text).sections.where((s) => s.options.isNotEmpty).length,
    'versions': [for (var n = latest; n > 0; n--) {'version': n, 'title': parseDoc(text).title, 'note': n == 2 ? 'Shorter' : '', 'network': false, 'created_at': kDemoNow.millisecondsSinceEpoch}],
  };

  @override
  Future<Map<String, dynamic>?> artifact(String id) async => info;
  @override
  Future<Map<String, dynamic>> document(String id, int version) async {
    if (broken) throw StateError('down');
    return {
      'id': id, 'version': version, 'title': 'x', 'markdown': text, 'notes': [...notes],
      'choices': [for (final MapEntry(:key, :value) in choices.entries) {'section': key, 'choice': value.choice, 'sent': value.sent}],
    };
  }

  @override
  Future<Uint8List?> documentImage(String id, int version, String src) async {
    images.add(src);
    return src == 'colors.png' ? base64Decode(_png) : null;
  }

  CommandResult get _answer => ok ? const CommandResult.ok() : CommandResult.fail('no');
  @override
  Future<CommandResult> markDocument(String id, int version, String section, String? choice) async {
    said.add('mark $section: $choice');
    await slow?.future;
    final sent = choices[section]?.sent, now = choice ?? sent;
    if (ok) now == null ? choices.remove(section) : choices[section] = (choice: now, sent: sent);
    return _answer;
  }

  @override
  Future<CommandResult> sendDocumentChoices(String id, int version, {required String msgId, required String to}) async {
    said.add('choices to $to');
    ids.add(msgId);
    if (ok) choices.updateAll((_, c) => (choice: c.choice, sent: c.choice));
    return _answer;
  }

  @override
  Future<CommandResult> noteOnDocument(String id, int version, String text, {required String msgId, required String to, String? section, bool dictated = false}) async {
    said.add('note to $to on $section${dictated ? ' (said)' : ''}: $text');
    ids.add(msgId);
    if (failOnce) {
      failOnce = false;
      return const CommandResult.fail('no', transient: true);
    }
    if (ok) notes.add({'id': msgId, 'section': section, 'text': text, 'dictated': dictated});
    return _answer;
  }
}

class _Mic implements Recorder {
  @override
  Future<void> start({void Function(Uint8List pcm)? onAudio}) async {}
  @override
  Future<Uint8List> stop() async => Uint8List(kDictateRate * 6);
  @override
  Uint8List take() => Uint8List(0);
  @override
  Future<void> cancel() async {}
}

void main() {
  Future<void> open(WidgetTester tester, _Docs docs, {String language = 'he', bool dark = false, Size size = const Size(390, 844), double scale = 1, int version = 1}) async {
    await productApp(tester, language: language, dark: dark, size: size, scale: scale, backend: docs, home: DocumentScreen(id: 'a-doc', version: version));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 60)));
    await tester.pumpAndSettle();
  }

  Future<void> shot(WidgetTester tester, String name) => expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/media/document-$name.png'));
  Finder heading(String text) => find.textContaining(text, findRichText: true).first;

  group('the split', () {
    test('sections, their names, and choices only outside code', () {
      final d = parseDoc('\n# T\nintro\n## A\n```\n## no\n[choice: x | y]\n```\n[choice: a | b]\n[choice: c | d]\n## A\n# B\n[choice: one]');
      expect(d.title, 'T');
      expect([for (final s in d.sections) (s.name, s.heading, s.level, s.options.length)], [('A', 'A', 2, 2), ('A (2)', 'A', 2, 0), ('B', 'B', 1, 0)]);
      expect(d.intro, hasLength(1));
      final last = d.sections.last.parts.single as DocText;
      expect((last.blocks.single as MdPara).text, '[choice: one]', reason: 'what is not a choice is not hidden');
      expect(parseDoc('text\n# T').title, isNull);
      expect([for (final s in parseDoc('## A\n## A\n## A (2)\n## A').sections) s.name], ['A', 'A (2)', 'A (2) (2)', 'A (3)'], reason: 'as hq names them');
    });

    test('a line made to be slow is read in linear time', () {
      const n = 100000;
      for (final line in ['# a${' ' * n}b', '#${' ' * n}a\rb', '#${' ' * n}a\u2028b', '[choice: a${' ' * n}', '[choice:${' ' * n}', '![' * n, '](' * n]) {
        final watch = Stopwatch()..start();
        parseDoc('$line\n');
        expect(watch.elapsedMilliseconds, lessThan(1500), reason: line.substring(0, 9));
      }
    });

    test('a wrapped list item stays one item; an image from the network is only a link', () {
      final d = parseDoc('- one\n  goes on\n- two\n![a](https://e.com/a.png)\n![b](b.png)');
      expect([for (final i in ((d.intro.first as DocText).blocks.single as MdList).items) i.text], ['one goes on', 'two']);
      expect([for (final p in d.intro.whereType<DocImage>()) p.remote], [true, false]);
    });
  });

  for (final dark in [false, true]) {
    final theme = dark ? 'dark' : 'light';
    testWidgets('reads $theme', (tester) async {
      await open(tester, _Docs(_he), dark: dark);
      await shot(tester, 'he-$theme');
      await tester.tap(find.bySemanticsLabel(RegExp('^תוכן')));
      await tester.pumpAndSettle();
      await shot(tester, 'contents-$theme');
      await tester.tap(find.text('צבעים').last);
      await tester.pumpAndSettle();
      await shot(tester, 'end-$theme');
      expect(find.text('צבעים'), findsNWidgets(2), reason: 'the bar names where he went, also when it cannot reach the top');
      expect(tester.takeException(), isNull);
    });
  }
  testWidgets('English, and a small table stays a table', (tester) async {
    await open(tester, _Docs(_en), language: 'en');
    await shot(tester, 'en');
    await tester.drag(find.byType(SingleChildScrollView).first, const Offset(0, -900));
    await tester.pumpAndSettle();
    expect(find.byType(Table), findsOneWidget);
  });
  testWidgets('desktop: the contents stay at the side', (tester) async {
    await open(tester, _Docs(_he), size: const Size(1280, 860));
    await shot(tester, 'desktop');
    expect(find.byType(Table), findsOneWidget);
  });
  testWidgets('large text on a narrow phone fits', (tester) async {
    await open(tester, _Docs(_he), size: const Size(320, 640), scale: 2);
    expect(tester.takeException(), isNull);
    await shot(tester, 'large-text');
    await tester.ensureVisible(heading('בקצרה'));
    await tester.pumpAndSettle();
    await tester.tap(heading('בקצרה'));
    await tester.pumpAndSettle();
    expect(find.byType(TextField), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a note on a section reaches the worker with its name, and shows under it', (tester) async {
    final docs = _Docs(_he);
    await open(tester, docs);
    await tester.tap(heading('בקצרה'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'קצר מדי');
    await tester.pumpAndSettle();
    await shot(tester, 'note');
    docs.ok = false;
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await tester.pumpAndSettle();
    expect(find.text('לא נשלח. הטקסט נשאר כאן'), findsOneWidget);
    expect(tester.widget<TextField>(find.byType(TextField)).controller!.text, 'קצר מדי');
    docs.ok = true;
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await tester.pumpAndSettle();
    expect(docs.said.last, 'note to ${docs.said.last.split(' ')[2]} on בקצרה: קצר מדי');
    expect(find.byType(TextField), findsNothing);
    expect(find.text('קצר מדי'), findsOneWidget);
    expect(docs.ids, hasLength(2));
    expect(docs.ids.toSet(), hasLength(1), reason: 'the same words are the same message');
    await shot(tester, 'note-sent');
    await tester.pump(KitPassing.time + const Duration(seconds: 1));
  });

  testWidgets('a note on the whole document has no section; back closes the field before the page', (tester) async {
    final docs = _Docs(_he);
    await open(tester, docs);
    await tester.tap(find.bySemanticsLabel('הערה על כל המסמך'));
    await tester.pumpAndSettle();
    expect(find.text('על כל המסמך', findRichText: true), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.byType(TextField), findsNothing);
    expect(find.byType(DocumentScreen), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('הערה על כל המסמך'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'טוב');
    await tester.pumpAndSettle();
    await tester.tap(find.bySemanticsLabel('שליחה'));
    await tester.pumpAndSettle();
    expect(docs.said.single, endsWith('on null: טוב'));
    await tester.pump(KitPassing.time + const Duration(seconds: 1));
  });

  testWidgets('a recording goes out as a note on the section', (tester) async {
    Dictation.instance = Dictation(
      recorder: _Mic(),
      jobs: DictationJobs(MemoryDictationFiles()),
      client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('{"text":"said it"}', 200))),
      live: () => LiveDictation(() async => LiveLink(events: const Stream<dynamic>.empty(), send: (_) {}, close: () {})),
    );
    final docs = _Docs(_he)..failOnce = true;
    await open(tester, docs);
    await tester.tap(heading('בקצרה'));
    await tester.pumpAndSettle();
    await tester.tap(find.bySemanticsLabel('הקלטה'));
    await tester.pump(const Duration(seconds: 2));
    expect(ManagerTalk.instance.phase, TalkPhase.locked);
    await shot(tester, 'recording');
    await tester.tap(find.bySemanticsLabel('שליחה'));
    for (var i = 0; i < 40 && docs.said.isEmpty; i++) {
      await tester.pump(const Duration(seconds: 1));
    }
    await tester.pumpAndSettle();
    expect(docs.said, hasLength(2), reason: 'tried once more');
    expect(docs.said.toSet().single, endsWith('on בקצרה (said): said it'));
    expect(docs.ids.toSet(), hasLength(1));
    expect(docs.notes, hasLength(1));
    expect(ManagerTalk.instance.phase, TalkPhase.off);
    await tester.pump(KitPassing.time + const Duration(seconds: 1));
  });

  testWidgets('choices wait until they are sent, can be taken back before, and a failure is undone and said', (tester) async {
    final docs = _Docs(_he);
    await open(tester, docs, size: const Size(390, 2400));
    final take = find.text('לקחת');
    expect(take, findsNWidgets(2));
    await tester.tap(take.first);
    await tester.pumpAndSettle();
    expect(find.text('סומנו 1 מתוך 2'), findsOneWidget);
    await tester.tap(take.first);
    await tester.pumpAndSettle();
    expect(find.text('סומנו 1 מתוך 2'), findsNothing);
    docs.ok = false;
    await tester.tap(take.last);
    await tester.pumpAndSettle();
    expect(find.text('הבחירה לא נשמרה. אפשר לנסות שוב'), findsOneWidget);
    expect(find.text('סומנו 1 מתוך 2'), findsNothing);
    docs.ok = true;
    // Pressing send right after a mark waits for the mark.
    docs.slow = Completer<void>();
    await tester.tap(take.first);
    await tester.pump();
    await tester.tap(find.text('שליחה'));
    await tester.pump();
    expect(docs.said.where((s) => s.startsWith('choices')), isEmpty);
    docs.slow!.complete();
    docs.slow = null;
    await tester.pumpAndSettle();
    expect(docs.said.last, startsWith('choices to '));
    expect(find.text('שליחה'), findsNothing);
    final before = docs.said.length;
    await tester.tap(take.first);
    await tester.pumpAndSettle();
    expect(docs.said, hasLength(before), reason: 'what the worker has does not go away');
    await tester.tap(find.text('לא לקחת').first);
    await tester.pumpAndSettle();
    expect(find.text('סומנו 1 מתוך 2'), findsOneWidget);
    await shot(tester, 'choices');
    await tester.pump(KitPassing.time + const Duration(seconds: 1));
  });

  testWidgets('one mark that failed does not stop the next ones, and a changed choice goes back to what was sent', (tester) async {
    final docs = _Docs(_he)..ok = false;
    await open(tester, docs, size: const Size(390, 2400));
    final take = find.text('לקחת'), leave = find.text('לא לקחת'), send = find.text('שליחה');
    Future<void> tap(Finder f) async {
      await tester.tap(f);
      await tester.pumpAndSettle();
    }

    await tap(take.first);
    docs.ok = true;
    await tap(take.first);
    docs.ok = false;
    await tap(send);
    await tap(send);
    expect(docs.ids, hasLength(2));
    expect(docs.ids.toSet(), hasLength(1), reason: 'the same choices are the same message');
    docs.ok = true;
    await tap(leave.first);
    await tap(send);
    expect(docs.ids.toSet(), hasLength(2));
    expect(docs.choices['כלל אחד לכל המסכים'], (choice: 'לא לקחת', sent: 'לא לקחת'));
    await tap(take.first);
    expect(send, findsOneWidget);
    await tap(take.first);
    expect(docs.choices['כלל אחד לכל המסכים'], (choice: 'לא לקחת', sent: 'לא לקחת'));
    expect(send, findsNothing, reason: 'nothing new to send');
    await tap(take.first);
    await tap(send);
    expect(docs.ids.toSet(), hasLength(3), reason: 'changed back is a new message');
    await tester.pump(KitPassing.time + const Duration(seconds: 1));
  });

  for (final offline in [false, true]) {
    testWidgets('mark, a mark that fails, and send: only what is on the screen goes out, offline=$offline', (tester) async {
      final docs = _Docs(_he);
      await open(tester, docs, size: const Size(390, 2400));
      Future<void> tap(Finder f) async {
        await tester.tap(f);
        await tester.pumpAndSettle();
      }

      await tap(find.text('לקחת').first);
      docs
        ..ok = false
        ..broken = offline;
      await tap(find.text('לקחת').last);
      expect(find.text('סומנו 1 מתוך 2'), findsOneWidget, reason: 'the failed mark is off the screen');
      docs.ok = true;
      if (offline) {
        await tap(find.text('שליחה'));
        expect(docs.ids, isEmpty, reason: 'it is not known what hq has');
        expect(find.text('שליחה'), findsOneWidget);
        // The mark did arrive, and only its answer was lost.
        docs
          ..broken = false
          ..choices['צבעים'] = (choice: 'לקחת', sent: null);
        await tap(find.text('שליחה'));
        expect(docs.ids, isEmpty, reason: 'he has not seen it yet');
        expect(find.text('סומנו 2 מתוך 2'), findsOneWidget);
      }
      await tap(find.text('שליחה'));
      expect(docs.ids, hasLength(1));
      expect(docs.choices, hasLength(offline ? 2 : 1));
      expect(find.text('שליחה'), findsNothing);
      await tester.pump(KitPassing.time + const Duration(seconds: 1));
    });
  }

  testWidgets('a mark that fails while another is on its way: both are tried, and nothing is sent', (tester) async {
    final docs = _Docs(_he)..slow = Completer<void>();
    await open(tester, docs, size: const Size(390, 2400));
    await tester.tap(find.text('לקחת').first);
    await tester.tap(find.text('לקחת').last);
    await tester.pump();
    await tester.tap(find.text('שליחה'));
    docs.ok = false;
    docs.slow!.complete();
    docs.slow = null;
    await tester.pumpAndSettle();
    expect(docs.said.where((s) => s.startsWith('mark')), hasLength(2));
    expect(docs.said.where((s) => s.startsWith('choices')), isEmpty);
    await tester.pump(KitPassing.time + const Duration(seconds: 1));
  });

  testWidgets('a newer version waits for him; a document that did not load can be tried again; only its own images are asked for', (tester) async {
    final docs = _Docs(_he)..broken = true;
    await open(tester, docs, size: const Size(390, 2400));
    expect(find.text('המסמך לא נפתח'), findsOneWidget);
    docs.broken = false;
    await tester.tap(find.text('לנסות שוב'));
    await tester.pumpAndSettle();
    expect(docs.images, ['colors.png']);
    docs.latest = 2;
    docs.artifactRevision.value++;
    await tester.pumpAndSettle();
    expect(find.text('יש גרסה חדשה'), findsOneWidget);
    await tester.tap(find.text('פתיחה'));
    await tester.pumpAndSettle();
    expect(find.text('יש גרסה חדשה'), findsNothing);
    expect(find.textContaining('גרסה 2'), findsOneWidget);
  });

  for (final dark in [false, true]) {
    testWidgets('the card in the chat dark=$dark', (tester) async {
      final docs = _Docs(_he);
      await productApp(tester, language: 'he', dark: dark, backend: docs, home: Scaffold(body: Center(child: DocumentCard(info: docs.info, at: kDemoNow))));
      await shot(tester, 'card-${dark ? 'dark' : 'light'}');
      await tester.tap(find.byType(DocumentCard));
      await tester.pumpAndSettle();
      expect(find.byType(DocumentScreen), findsOneWidget);
    });
  }
}
