import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/chat/conversation_tasks.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:agent_company/ui/media/artifact.dart';
import 'package:agent_company/ui/media/document.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart';
import 'product_test.dart' show productApp;
import 'task_product_test.dart' show TaskBackend;

Map<String, dynamic> _page(String id, String title, Duration ago, {String kind = 'page', int version = 1, Duration? first, Map<String, dynamic> more = const {}}) {
  final at = kDemoNow.subtract(ago).millisecondsSinceEpoch;
  return {
    'id': id, 'name': title, 'mime': 'application/x-company-artifact', 'bytes': 0, 'sender': 'dana',
    'created_at': first == null ? at : kDemoNow.subtract(first).millisecondsSinceEpoch,
    'artifact': {
      'id': id, 'owner': 'dana', 'title': title, 'kind': kind, 'latest': version, 'pinned': kind == 'doc', 'expired': false,
      'expires_at': kDemoNow.add(const Duration(days: 9)).millisecondsSinceEpoch,
      'versions': [{'version': version, 'title': title, 'note': '', 'network': false, 'created_at': at}],
      ...more,
    },
  };
}

class PagesBackend extends TaskBackend {
  PagesBackend(this.rows);
  List<Map<String, dynamic>> rows;
  bool fail = false;
  int reads = 0;

  @override
  Future<List<Map<String, dynamic>>> files({String? chat, int? task, String? kind}) async {
    reads++;
    if (fail) throw StateError('files');
    return chat == 'dana' ? rows : [];
  }
}

List<Map<String, dynamic>> _sample() => [
  _page('a1', 'מה עובר מאפטו ל-Hive Code: הרשימה הסופית', const Duration(minutes: 20), kind: 'doc'),
  _page('a2', 'הודעות קצרות', const Duration(hours: 3)),
  _page('gone', 'דף שנמחק', const Duration(days: 40), more: {'expired': true}),
  _page('due', 'דף שפג עכשיו', const Duration(days: 30), more: {'expires_at': kDemoNow.millisecondsSinceEpoch - 1}),
  _page('a4', 'השוואה בין שתי דרכים לשמור קבצים', const Duration(days: 12), kind: 'doc'),
  _page('a3', 'אייקון וצבע לכל מצב', const Duration(days: 1), version: 4, first: const Duration(days: 20)),
];

const _button = Key('chat-pages');
const _chat = ChatScreen(identityId: 'dana');

Future<void> _open(WidgetTester tester) async {
  await tester.tap(find.byKey(_button));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('the title opens every page, newest version first, without the deleted ones', (tester) async {
    await productApp(tester, language: 'he', backend: PagesBackend(_sample()), home: _chat);
    expect(find.descendant(of: find.byKey(_button), matching: find.text('4 דפים')), findsOneWidget);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/chat/pages-title.png'));
    await _open(tester);
    expect([for (final r in tester.widgetList<KitRow>(find.byType(KitRow))) r.title],
        ['מה עובר מאפטו ל-Hive Code: הרשימה הסופית', 'הודעות קצרות', 'אייקון וצבע לכל מצב', 'השוואה בין שתי דרכים לשמור קבצים']);
    expect(findShown('אתמול 14:06 · גרסה 4'), findsOneWidget);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/chat/pages-list.png'));
  });

  testWidgets('a row opens its page or its document, and back returns to the conversation', (tester) async {
    await productApp(tester, language: 'he', backend: PagesBackend(_sample()), home: _chat);
    for (final (title, screen) in [('הודעות קצרות', ArtifactScreen), ('השוואה בין שתי דרכים לשמור קבצים', DocumentScreen)]) {
      await _open(tester);
      await tester.tap(find.widgetWithText(KitRow, title));
      await tester.pumpAndSettle();
      expect(find.byType(screen), findsOneWidget);
      expect(find.byType(KitRow), findsNothing);
      Navigator.of(tester.element(find.byType(screen))).pop();
      await tester.pumpAndSettle();
      expect(find.byType(ChatScreen), findsOneWidget);
    }
  });

  testWidgets('no pages: no button; one that arrives brings it', (tester) async {
    final backend = PagesBackend([]);
    await productApp(tester, language: 'he', backend: backend, home: _chat);
    expect(find.byKey(_button), findsNothing);
    backend.rows = [_page('n', 'חדש', Duration.zero)];
    backend.artifactRevision.value++;
    await tester.pumpAndSettle();
    expect(find.text('דף אחד'), findsOneWidget);
  });

  testWidgets('a failed refresh keeps the pages that were known, and does not ask again on every rebuild', (tester) async {
    final backend = PagesBackend(_sample());
    final store = await productApp(tester, language: 'he', backend: backend, home: _chat);
    backend.fail = true;
    backend.artifactRevision.value++;
    await tester.pumpAndSettle();
    expect(find.text('4 דפים'), findsOneWidget);
    final reads = backend.reads;
    for (var i = 0; i < 5; i++) {
      store.touch();
      await tester.pump();
    }
    expect(backend.reads, reads);
  });

  testWidgets('narrow, large text, dark', (tester) async {
    await productApp(tester, language: 'he', dark: true, scale: 2, size: const Size(320, 640), backend: PagesBackend(_sample()), home: _chat);
    final semantics = tester.ensureSemantics();
    expect(tester.takeException(), isNull);
    expect(find.bySemanticsLabel(RegExp('4 דפים')), findsOneWidget);
    final size = tester.getSize(find.byKey(_button));
    expect(size.width >= 48 && size.height >= 48, isTrue);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/chat/pages-title-narrow.png'));
    await _open(tester);
    expect(tester.takeException(), isNull);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/chat/pages-list-narrow.png'));
    semantics.dispose();
  });

  testWidgets('wide: the same list is the pages tab, with no second button', (tester) async {
    await productApp(tester, language: 'he', size: const Size(1280, 800), backend: PagesBackend(_sample()), home: _chat);
    expect(find.byKey(_button), findsNothing);
    await tester.tap(find.byKey(const ValueKey('chat-tab-2')));
    await tester.pumpAndSettle();
    expect(find.descendant(of: find.byType(ConversationNotes), matching: find.byType(NoteLine)), findsNWidgets(4));
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/chat/pages-tab.png'));
  });
}
