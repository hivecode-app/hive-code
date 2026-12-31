// A tap on a link in a message always does something: a page of ours opens in the app, a site in the browser, and
// what cannot open says so.
import 'dart:async';

import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/hq_backend.dart' show ArtifactAccessFailure;
import 'package:agent_company/model/models.dart';
import 'package:agent_company/native/native_bridge.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/chat/items.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:agent_company/ui/media/artifact.dart';
import 'package:agent_company/ui/media/document.dart';
import 'package:agent_company/ui/workspace/manager_button.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart' show kDemoNow;
import 'product_test.dart' show productApp;

const _id = 'a-30d318359dd969fb52b97beba76d00b5';

class _Pages extends FakeBackend {
  _Pages({this.kind = 'page'}) : super(simulate: false, now: kDemoNow);
  final String kind;
  bool known = true, expired = false, down = false;
  Completer<void>? slow;
  final asked = <String>[];

  @override
  Future<Map<String, dynamic>?> artifact(String id) async {
    asked.add(id);
    await slow?.future;
    if (down) throw StateError('down');
    if (!known) return null;
    return {
      'id': id, 'kind': kind, 'owner': 'dana', 'task_id': 7, 'title': 'דף משימה', 'latest': 3, 'expires_at': kDemoNow.millisecondsSinceEpoch, 'pinned': false, 'expired': expired,
      'minutes': 1, 'choices': 0,
      'versions': [for (var n = 3; n > 0; n--) {'version': n, 'title': 'דף משימה', 'note': '', 'network': false, 'created_at': kDemoNow.millisecondsSinceEpoch}],
    };
  }

  @override
  Future<Map<String, dynamic>> openArtifact(String id, int version) async => throw ArtifactAccessFailure(expired ? 410 : 503);
  @override
  Future<Map<String, dynamic>> document(String id, int version) async =>
      {'id': id, 'version': version, 'title': 'x', 'markdown': '# מסמך\n\nגרסה $version', 'notes': const [], 'choices': const []};
}

Future<void> _tap(WidgetTester tester, _Pages backend, String text, String on, {bool settle = true, String language = 'he', bool dark = false, double scale = 1, Size size = const Size(390, 844)}) async {
  await tester.pumpWidget(const SizedBox.shrink());
  await productApp(tester, language: language, dark: dark, scale: scale, size: size, backend: backend, home: Scaffold(body: Center(child: TextBubble(msg: TextMsg(id: 'm', ts: kDemoNow, text: text)))));
  await tester.tapOnText(find.textRange.ofSubstring(on));
  settle ? await tester.pumpAndSettle() : await tester.pump();
}

List<String> _browser(WidgetTester tester, {bool opens = true}) {
  final urls = <String>[];
  NativeBridge.debugSupportedOverride = true;
  tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(NativeBridge.channel, (call) async {
    if (call.method != 'openUrl') return null;
    urls.add((call.arguments as Map)['url'] as String);
    return opens;
  });
  addTearDown(() {
    NativeBridge.debugSupportedOverride = null;
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(NativeBridge.channel, null);
  });
  return urls;
}

void main() {
  for (final (form, version) in [
    ('/artifact/$_id?version=2', 2),
    ('/artifact/$_id', 3),
    ('https://hive.example/artifact/$_id?version=2', 2),
    ('https://hive.example:8443/artifacts/$_id/v2/1799999999-c2ln_-/index.html', 2),
  ]) {
    testWidgets('a page opens in the app: $form', (tester) async {
      final backend = _Pages();
      await _tap(tester, backend, '[דף משימה, גרסה 2]($form)', 'משימה');
      final screen = tester.widget<ArtifactScreen>(find.byType(ArtifactScreen));
      expect((screen.id, screen.version), (_id, version));
    });
    testWidgets('a document opens in the app: $form', (tester) async {
      await _tap(tester, _Pages(kind: 'doc'), '[דף משימה, גרסה 2]($form)', 'משימה');
      final screen = tester.widget<DocumentScreen>(find.byType(DocumentScreen));
      expect((screen.id, screen.version), (_id, version));
      expect(find.textContaining('גרסה $version', findRichText: true), findsWidgets);
    });
  }

  testWidgets('it answers at once, before the server does', (tester) async {
    final backend = _Pages()..slow = Completer();
    await _tap(tester, backend, '[הדף](/artifact/$_id)', 'הדף', settle: false);
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    backend.slow!.complete();
    await tester.pumpAndSettle();
    expect(find.byType(ArtifactScreen), findsOneWidget);
  });

  testWidgets('a deleted page says it was deleted', (tester) async {
    await _tap(tester, _Pages()..expired = true, '[הדף](/artifact/$_id?version=2)', 'הדף');
    expect(find.text('הדף נמחק. הכרטיס נשאר בשיחה.'), findsOneWidget);
  });

  testWidgets('a page or a version that is not there says so', (tester) async {
    await _tap(tester, _Pages()..known = false, '[הדף](/artifact/$_id)', 'הדף');
    expect(find.textContaining('הדף הזה לא נמצא'), findsOneWidget);
    await _tap(tester, _Pages(), '[הדף](/artifact/$_id?version=9)', 'הדף');
    expect(find.textContaining('הדף הזה לא נמצא'), findsOneWidget);
  });

  testWidgets('no connection: it says so, and can be tried again', (tester) async {
    final backend = _Pages()..down = true;
    await _tap(tester, backend, '[הדף](/artifact/$_id)', 'הדף');
    expect(find.text('הדף לא נפתח'), findsOneWidget);
    backend.down = false;
    await tester.tap(find.text('לנסות שוב'));
    await tester.pumpAndSettle();
    expect(find.byType(ArtifactScreen), findsOneWidget);
  });

  testWidgets('a site opens in the browser, and so does a file inside a page', (tester) async {
    final urls = _browser(tester);
    for (final url in ['https://example.com/a?b=1', 'https://hive.example:8443/artifacts/$_id/v2/1799999999-c2ln/data.csv']) {
      final backend = _Pages();
      await _tap(tester, backend, '[האתר]($url)', 'האתר');
      expect(urls.last, url);
      expect(backend.asked, isEmpty);
    }
    expect(find.byType(KitToast), findsNothing);
  });

  for (final link in ['/home/ao/notes.md', 'docs/notes.md', 'file:///tmp/notes.md', 'http://localhost:3000', 'mailto:a@example.com', 'https://[']) {
    testWidgets('what cannot open says so, for a moment: $link', (tester) async {
      final urls = _browser(tester);
      await _tap(tester, _Pages(), '[הקובץ]($link)', 'הקובץ');
      expect(urls, isEmpty);
      expect(find.text('הקישור לא נפתח'), findsOneWidget);
      await tester.tapOnText(find.textRange.ofSubstring('הקובץ'));
      await tester.pump();
      expect(find.byType(KitToast), findsOneWidget, reason: 'one message at a time');
      await tester.pump(const Duration(seconds: 6));
      await tester.pump();
      expect(find.byType(KitToast), findsNothing);
    });
  }

  testWidgets('an address opens as a browser writes it', (tester) async {
    final urls = _browser(tester);
    await _tap(tester, _Pages(), '[האתר](HTTPS://Example.com/A)', 'האתר');
    expect(urls, ['https://example.com/A']);
  });

  for (final scale in [1.0, 2.0]) {
    testWidgets('the message stands above a long draft, text at $scale', (tester) async {
      await productApp(
        tester,
        language: 'he',
        scale: scale,
        backend: _Pages(),
        home: const ChatScreen(identityId: 'dana'),
        prepare: (s) {
          s.data!.chats['dana']!.items.add(TextMsg(id: 'm', ts: kDemoNow, text: '[הקובץ](/home/ao/notes.md)'));
          s.setDraft('dana', 'שורה אחת\nשורה שתיים\nשורה שלוש\nשורה ארבע\nשורה חמש');
        },
      );
      await tester.tapOnText(find.textRange.ofSubstring('הקובץ'));
      await tester.pumpAndSettle();
      final gap = tester.getTopLeft(find.byType(ComposerSpace)).dy - tester.getBottomLeft(find.byType(KitToast)).dy;
      expect(gap, inInclusiveRange(4, 16));
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/media/link-over-draft-${scale.toInt()}.png'));
      await tester.pump(const Duration(seconds: 6));
    });
  }

  testWidgets('a site no browser took says so', (tester) async {
    _browser(tester, opens: false);
    await _tap(tester, _Pages(), 'הנה https://example.com', 'example');
    expect(find.text('הקישור לא נפתח'), findsOneWidget);
  });

  for (final (name, language, dark, scale, size) in [
    ('he-light', 'he', false, 1.0, const Size(390, 844)),
    ('en-dark', 'en', true, 1.0, const Size(390, 844)),
    ('he-narrow-large', 'he', false, 2.0, const Size(320, 640)),
  ]) {
    testWidgets('how it looks: $name', (tester) async {
      Future<void> shot(String what) => expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/media/link-$what-$name.png'));
      Future<void> tap(_Pages backend, String url) => _tap(tester, backend, '[הקישור]($url)', 'הקישור', language: language, dark: dark, scale: scale, size: size);
      await tap(_Pages()..known = false, '/artifact/$_id');
      await shot('missing');
      await tap(_Pages()..down = true, '/artifact/$_id');
      await shot('failed');
      await tap(_Pages()..expired = true, '/artifact/$_id');
      await shot('deleted');
      await tap(_Pages(), '/home/ao/notes.md');
      await shot('not-opened');
      await tester.pump(const Duration(seconds: 6));
    });
  }
}
