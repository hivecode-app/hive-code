// The composer's dictation states on the phone (342 px), light, dark and text at 130%: a dictation that failed
// (with "לנסות שוב"), an old one that was deleted, one on its way ("חלק 2 מתוך 5 · שולח 40%"),
// and the live text while he speaks: as it comes, and after its connection fell.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:agent_company/data/dictation.dart';
import 'package:agent_company/data/dictation_files.dart';
import 'package:agent_company/data/live_dictation.dart';
import 'package:agent_company/data/backend.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'helpers.dart';

PendingDictation _job(String id, DateTime at, int seconds, int pieces) =>
    PendingDictation(id: id, identityId: 'ido', at: at, seconds: seconds, texts: List.filled(pieces, null), pcm: Uint8List(0));

void main() {
  for (final (look, dark, scale) in [('light', false, 1.0), ('dark', true, 1.0), ('text13', false, 1.3)]) {
    testWidgets('dictation that failed: the end is missing, with another try; and an old one that was deleted ($look)', (tester) async {
      final jobs = DictationJobs(MemoryDictationFiles());
      Dictation.instance = Dictation(recorder: _NoMic(), jobs: jobs, client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('', 500))));
      final store = await pumpApp(tester, dark: dark, textScale: scale, home: const ChatScreen(identityId: 'ido'));
      await tester.pumpAndSettle();
      final cut = _job('b', kDemoNow, 75, 2)
        ..placed = 'x'
        ..heardTo = 40
        ..reason = DictationReason.noConnection;
      jobs.pending.add(cut);
      await tester.enterText(find.byType(TextField), 'תבדוק למה ה-build של Android נופל מאז אתמול.');
      Future<void> shot(DictationNotice n, String name) async {
        jobs.notices.add(n);
        // ignore: invalid_use_of_protected_member, invalid_use_of_visible_for_testing_member
        jobs.notifyListeners();
        await tester.pump();
        await tester.pump();
        await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/dictation/$name-$look.png'));
      }

      await shot(DictationNotice(cut, deleted: false), 'failed');
      await tester.pump(KitPassing.time);
      final old = _job('a', kDemoNow.subtract(const Duration(days: 1, hours: 2)), 109, 2)..reason = DictationReason.noService;
      await shot(DictationNotice(old, deleted: true), 'deleted');
      await tester.pump(KitPassing.time);

      store.data!.automations.add(Automation(key: CompanyData.kNewDesign, team: '', sentence: '', meta: '', enabled: true));
      store.touch();
      cut.told = false;
      await shot(DictationNotice(cut, deleted: false), 'new-failed');
      await tester.pump(KitPassing.time);
      await shot(DictationNotice(old, deleted: true), 'new-deleted');
      await tester.pump(KitPassing.time);
      tester.view.physicalSize = const Size(900, 800) * 2;
      cut.told = false;
      await shot(DictationNotice(cut, deleted: false), 'new-failed-wide');
    });

    testWidgets('on its way: piece 2 of 5, 40% sent ($look)', (tester) async {
      final jobs = DictationJobs(MemoryDictationFiles());
      jobs.pending.add(_job('c', kDemoNow, 290, 5)
        ..texts[0] = 'א'
        ..running = true
        ..piece = 1
        ..sent = 0.4
        ..startedAt = kDemoNow.subtract(const Duration(seconds: 34)));
      Dictation.instance = Dictation(recorder: _NoMic(), jobs: jobs, client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('', 500))));
      await pumpApp(tester, dark: dark, textScale: scale, home: const ChatScreen(identityId: 'ido'));
      await tester.pump();
      await tester.pump();
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/dictation/sending-$look.png'));
    });

    testWidgets('dictated text, with a picture: the microphone is beside the send button ($look)', (tester) async {
      Dictation.instance = Dictation(recorder: _NoMic(), client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('', 500))));
      final store = await pumpApp(tester, dark: dark, textScale: scale, home: const ChatScreen(identityId: 'ido'));
      await store.addImage('ido', Attachment(id: 'a', bytes: 70, data: base64Decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), name: 'a.png', mime: 'image/png'));
      await tester.enterText(find.byType(TextField), 'תבדוק למה ה-build של Android נופל מאז אתמול.');
      await tester.pumpAndSettle();
      expect(find.bySemanticsLabel('הכתבה'), findsOneWidget);
      expect(find.bySemanticsLabel('שליחה'), findsOneWidget);
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/dictation/beside-send-$look.png'));
    });

    testWidgets('live text ($look)', (tester) async {
      final hq = StreamController<dynamic>();
      Dictation.instance = Dictation(
        recorder: _NoMic(),
        client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('', 500))),
        live: () => LiveDictation(() async => LiveLink(events: hq.stream, send: (_) {}, close: () {})),
      );
      await pumpApp(tester, dark: dark, textScale: scale, home: const ChatScreen(identityId: 'ido'));
      await tester.pumpAndSettle();
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      hq.add(jsonEncode({'type': 'text', 'settled': 'תבדוק למה ה-build של Android נופל מאז אתמול.', 'interim': 'ואם זה קשור לעדכון של Gradle'}));
      await tester.pump();
      await tester.pump(const Duration(seconds: 7));
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/dictation/live-$look.png'));
      unawaited(hq.close());
      await tester.pump();
      await tester.pump();
      expect(find.text('החיבור נפל. ההקלטה ממשיכה, והטקסט יושלם.'), findsOneWidget);
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/dictation/live-cut-$look.png'));
    });

    testWidgets('the microphone turned off by itself ($look)', (tester) async {
      final hq = StreamController<dynamic>();
      Dictation.instance = Dictation(
        recorder: _NoMic(),
        client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => http.Response('', 500))),
        live: () => LiveDictation(() async => LiveLink(events: hq.stream, send: (_) {}, close: () {})),
      );
      await pumpApp(tester, dark: dark, textScale: scale, home: const ChatScreen(identityId: 'ido'));
      await tester.pumpAndSettle();
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      for (var i = 0; i < 30; i++) {
        hq.add(jsonEncode({'type': 'received'}));
      }
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();
      expect(find.bySemanticsLabel('הכתבה'), findsOneWidget);
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/dictation/idle-$look.png'));
      unawaited(hq.close());
    });
  }
}

class _NoMic implements Recorder {
  @override
  Uint8List take() => Uint8List(0);
  @override
  Future<void> start({void Function(Uint8List pcm)? onAudio}) async {}
  @override
  Future<Uint8List> stop() async => Uint8List(0);
  @override
  Future<void> cancel() async {}
}
