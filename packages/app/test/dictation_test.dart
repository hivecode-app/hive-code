// Dictation: the WAV the service gets, the client's Hebrew errors, and the composer's mic flow
// (record -> transcribe -> text in the field, not sent). The real service: dictate_live_test.dart.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:agent_company/data/auth_client.dart';
import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/dictation.dart';
import 'package:agent_company/data/dictation_files.dart';
import 'package:agent_company/data/live_dictation.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'helpers.dart';

class FakeRecorder implements Recorder {
  FakeRecorder({this.pcm, this.startError, this.gate});
  Uint8List? pcm;
  DictationError? startError;
  Completer<void>? gate; // holds start() open, like a permission prompt
  bool started = false, cancelled = false;
  int starts = 0, stops = 0, takes = 0;
  @override
  Future<void> start({void Function(Uint8List pcm)? onAudio}) async {
    starts++;
    if (gate != null) await gate!.future;
    if (startError != null) throw startError!;
    started = true;
  }

  @override
  Future<Uint8List> stop() async {
    stops++;
    return pcm ?? Uint8List(kDictateRate * 2);
  }
  @override
  Uint8List take() {
    takes++;
    return Uint8List(kDictateRate * 2);
  }

  @override
  Future<void> cancel() async => cancelled = true;
}

DictateClient client(http.Response Function(http.Request) answer) =>
    DictateClient(baseUrl: 'https://d.example/dictate', token: 'gateway', client: MockClient((r) async => answer(r)));

void main() {
  test('wavFromPcm writes a 16 kHz mono 16-bit header', () {
    final wav = wavFromPcm(Uint8List(320));
    final b = ByteData.sublistView(wav);
    expect(String.fromCharCodes(wav.sublist(0, 4)), 'RIFF');
    expect(String.fromCharCodes(wav.sublist(8, 16)), 'WAVEfmt ');
    expect(b.getUint32(4, Endian.little), 36 + 320);
    expect(b.getUint16(22, Endian.little), 1);
    expect(b.getUint32(24, Endian.little), 16000);
    expect(b.getUint16(34, Endian.little), 16);
    expect(b.getUint32(40, Endian.little), 320);
    expect(wav.length, 44 + 320);
  });

  group('DictateClient', () {
    test('posts the WAV as multipart with the token and returns the text', () async {
      late http.Request seen;
      final c = DictateClient(
        baseUrl: 'https://d.example/dictate/',
        token: 'gateway',
        client: MockClient((r) async {
          seen = r;
          return http.Response('{"text":"שלום","ms":900,"engine":"openai"}', 200, headers: {'content-type': 'application/json; charset=utf-8'});
        }),
      );
      expect(await c.transcribe(wavFromPcm(Uint8List(4))), 'שלום');
      expect(seen.url.toString(), 'https://d.example/dictate/transcribe');
      expect(seen.headers['authorization'], 'Bearer gateway');
      expect(seen.headers['content-type'], startsWith('multipart/form-data'));
      final body = String.fromCharCodes(seen.bodyBytes);
      expect(body, contains('name="audio"; filename="audio.wav"'));
      expect(body, contains('name="engine"'));
      expect(body, contains('RIFF'));
    });

    test('Hebrew text comes back as UTF-8, trimmed', () async {
      final c = client((_) => http.Response('{"text":" שלום עולם "}', 200, headers: {'content-type': 'application/json; charset=utf-8'}));
      expect(await c.transcribe(Uint8List(0)), 'שלום עולם');
    });

    Future<String> err(DictateClient c) async {
      try {
        await c.transcribe(Uint8List(0));
      } on DictationError catch (e) {
        return e.message;
      }
      fail('expected DictationError');
    }

    test('network failure is reported in Hebrew', () async {
      final c = DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) => throw const SocketException('down')));
      expect(await err(c), 'אין חיבור לשירות ההכתבה.');
    });
    test('bad token, server error, empty text', () async {
      expect(await err(client((_) => http.Response('bad token', 401))), 'שירות ההכתבה סירב לבקשה.');
      expect(await err(client((_) => http.Response('no', 403))), 'שירות ההכתבה סירב לבקשה.');
      expect(await err(client((_) => http.Response('{"error":"x","code":"dictate_refused"}', 502))), 'שירות ההכתבה סירב לבקשה.');
      expect(await err(client((_) => http.Response('{"error":"x","code":"dictate_timeout"}', 504))), 'שירות ההכתבה לא ענה בזמן.');
      expect(await err(client((_) => http.Response('{"error":"x","code":"no_dictate_server"}', 503))), 'אין בשרת הזה שירות תמלול.');
      expect(await err(client((_) => http.Response('openai 500', 502))), 'שירות ההכתבה החזיר שגיאה.');
      expect(await err(client((_) => http.Response('{"text":"  "}', 200))), contains('לא נשמע דיבור'));
      expect(await err(client((_) => http.Response('<html>', 200))), 'שירות ההכתבה החזיר שגיאה.');
    });

    test('through hq: posts to <hq>/api/dictate/transcribe with the device token', () async {
      late http.Request seen;
      final c = DictateClient.viaHq(
        () async => const Session('https://app.example/hq', 'dev-token'),
        client: MockClient((r) async {
          seen = r;
          return http.Response('{"text":"שלום"}', 200, headers: {'content-type': 'application/json; charset=utf-8'});
        }),
      );
      expect(await c.transcribe(wavFromPcm(Uint8List(4))), 'שלום');
      expect(seen.url.toString(), 'https://app.example/hq/api/dictate/transcribe');
      expect(seen.headers['authorization'], 'Bearer dev-token');
    });

    test('through hq: no session or a revoked device is a Hebrew error, nothing is sent without a session', () async {
      var sent = 0;
      final none = DictateClient.viaHq(() async => null, client: MockClient((_) async { sent++; return http.Response('', 200); }));
      expect(await err(none), contains('לא מחובר'));
      expect(sent, 0);
      final revoked = DictateClient.viaHq(() async => const Session('https://app.example/hq', 'old'),
          client: MockClient((_) async => http.Response('{"error":"unauthorized"}', 401)));
      expect(await err(revoked), contains('להתחבר מחדש'));
    });
  });

  Future<void> record(WidgetTester tester) async {
    await tester.tap(find.bySemanticsLabel('הכתבה'));
    await tester.pump();
    await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
    await tester.pump();
    await tester.pump();
  }

  group('composer mic', () {
    testWidgets('record, stop: the text lands in the field and is not sent', (tester) async {
      final rec = FakeRecorder();
      Dictation.instance = Dictation(recorder: rec, client: client((_) => http.Response('{"text":"תבדוק את הבילד"}', 200, headers: {'content-type': 'application/json; charset=utf-8'})));
      final store = await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      final sentBefore = store.data!.chats['ido']!.items.whereType<UserMsg>().length;
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      expect(rec.started, isTrue);
      expect(find.text('0:00'), findsOneWidget);
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      await tester.pump();
      await tester.pump();
      expect(find.text('תבדוק את הבילד'), findsOneWidget);
      expect(find.bySemanticsLabel('שליחה'), findsOneWidget);
      expect(store.data!.chats['ido']!.items.whereType<UserMsg>().length, sentBefore);
    });

    testWidgets('a network error shows in Hebrew and the field stays empty', (tester) async {
      Dictation.instance = Dictation(
          recorder: FakeRecorder(),
          client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) => throw const SocketException('down'))));
      final store = await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      await tester.pump();
      await tester.pump();
      expect(store.error, isNull, reason: 'said above the field, and not on the bar');
      expect(find.text('ההקלטה לא תומללה: 0:00 עד 0:01'), findsOneWidget);
      expect(find.text('אין חיבור לשירות ההכתבה.'), findsOneWidget);
      expect(find.bySemanticsLabel('הכתבה'), findsOneWidget);
    });

    testWidgets('no microphone permission: Hebrew error, no recording', (tester) async {
      Dictation.instance = Dictation(
          recorder: FakeRecorder(startError: const DictationError('אין הרשאה למיקרופון. אפשר לאשר אותה בהגדרות המכשיר ולנסות שוב.')),
          client: client((_) => http.Response('{}', 200)));
      final store = await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      expect(store.error, startsWith('אין הרשאה למיקרופון'));
      expect(find.bySemanticsLabel('עצירת ההקלטה'), findsNothing);
    });

    testWidgets('cancel drops the recording', (tester) async {
      final rec = FakeRecorder();
      Dictation.instance = Dictation(recorder: rec, client: client((_) => fail('nothing should be sent')));
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.tap(find.text('ביטול'));
      await tester.pump();
      expect(rec.cancelled, isTrue);
      expect(find.bySemanticsLabel('הכתבה'), findsOneWidget);
    });

    testWidgets('taps while the mic is starting do not start a second recording', (tester) async {
      final rec = FakeRecorder(gate: Completer<void>());
      Dictation.instance = Dictation(recorder: rec, client: client((_) => http.Response('{"text":"א"}', 200)));
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      rec.gate!.complete();
      await tester.pump();
      expect(rec.starts, 1);
      await tester.pump(const Duration(seconds: 3));
      expect(find.text('0:03'), findsOneWidget);
      await tester.tap(find.text('ביטול'));
      await tester.pump();
    });

    testWidgets('a long recording is cut at 13:00 and goes on: nothing stops, and both parts land in the field', (tester) async {
      final rec = FakeRecorder();
      var n = 0;
      Dictation.instance = Dictation(recorder: rec, client: client((_) => http.Response('{"text":"חלק ${++n}"}', 200, headers: {'content-type': 'application/json; charset=utf-8'})));
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.pump(const Duration(seconds: 13 * 60 - 1));
      expect(rec.takes, 0);
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();
      expect((rec.takes, rec.stops), (1, 0));
      expect(find.text('13:00'), findsOneWidget);
      expect(find.bySemanticsLabel('עצירת ההקלטה'), findsOneWidget);
      await tester.pump(const Duration(seconds: 13 * 60));
      expect(rec.takes, 2);
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      await tester.pump();
      await tester.pump();
      expect(find.text('חלק 1 חלק 2 חלק 3'), findsOneWidget);
    });

    test('restOf: what comes after the part he already sent or edited', () {
      expect(restOf('תבדוק את הבילד. ותעדכן אותי.', 'תבדוק את הבילד ותע'), 'ותעדכן אותי.');
      expect(restOf('Check the build, please.', 'check the build'), 'please.');
      expect(restOf('Check the build.', 'Check the build'), '');
      expect(restOf('Yesterday the bild broke, tell Dana.', 'Yesterday the build broke'), 'tell Dana.', reason: 'another engine heard one word otherwise');
      expect(restOf('So we should check the build now', 'we should check the build'), 'now');
      expect(restOf('Check', 'Check the build'), '');
      expect(restOf('Something else', 'Check the build'), isNull);
      expect(restOf('one two three for all', 'one two three four'), 'for all', reason: 'only the last word was heard otherwise');
      expect(restOf('all of it', ''), 'all of it');
    });

    testWidgets('a failed recording is kept: "לנסות שוב" sends it again and the text lands in the field', (tester) async {
      var up = false;
      final jobs = DictationJobs(MemoryDictationFiles());
      Dictation.instance = Dictation(
        recorder: FakeRecorder(),
        jobs: jobs,
        client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async {
          if (!up) throw const SocketException('down');
          return http.Response('{"text":"עכשיו זה עבר"}', 200, headers: {'content-type': 'application/json; charset=utf-8'});
        })),
      );
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      await tester.pump();
      await tester.pump();
      expect(find.text('אין חיבור לשירות ההכתבה.'), findsOneWidget);
      expect(jobs.of('ido'), hasLength(1));
      expect(find.text('לנסות שוב'), findsOneWidget);
      up = true;
      await tester.tap(find.text('לנסות שוב'));
      await tester.pump();
      await tester.pump();
      expect(find.text('עכשיו זה עבר'), findsOneWidget);
      expect(find.text('לנסות שוב'), findsNothing);
      expect(jobs.pending, isEmpty);
    });

    // A recording an earlier run of the app left on the device.
    Future<MemoryDictationFiles> leftBehind(DateTime at, {String? json}) async {
      final files = MemoryDictationFiles();
      await files.write('1-0', json ?? PendingDictation(id: '1-0', identityId: 'ido', at: at, seconds: 3, texts: [null]).toJson(), pcm: Uint8List(kDictateRate * 2 * 3));
      return files;
    }

    // [ok]: what the service answers now; null: no connection. How many requests came: calls().
    (DictateClient, int Function()) service(String? Function() ok) {
      var calls = 0;
      return (
        DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async {
          calls++;
          final text = ok();
          if (text == null) throw const SocketException('down');
          return http.Response('{"text":"$text"}', 200, headers: {'content-type': 'application/json; charset=utf-8'});
        })),
        () => calls,
      );
    }

    Future<void> settle(WidgetTester tester) async {
      for (var i = 0; i < 6; i++) {
        await tester.pump();
      }
    }

    testWidgets('left by an earlier run of the app: it goes out by itself once, and its text lands', (tester) async {
      final files = await leftBehind(kDemoNow.subtract(const Duration(hours: 2)));
      final (c, calls) = service(() => 'מהפעם הקודמת');
      Dictation.instance = Dictation(recorder: FakeRecorder(), jobs: DictationJobs(files), client: c);
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await settle(tester);
      expect(find.text('מהפעם הקודמת'), findsOneWidget);
      expect(calls(), 1);
      expect([...files.meta.keys, ...files.audio.keys], isEmpty);
    });

    testWidgets('the same, and it fails: one try, "לנסות שוב", and the next run of the app does not try by itself again', (tester) async {
      final files = await leftBehind(kDemoNow.subtract(const Duration(hours: 2)));
      final (c, calls) = service(() => null);
      for (var run = 0; run < 2; run++) {
        Dictation.instance = Dictation(recorder: FakeRecorder(), jobs: DictationJobs(files), client: c);
        await pumpApp(tester, size: const Size(342, 1500), home: ChatScreen(key: ValueKey(run), identityId: 'ido'));
        await settle(tester);
        expect(calls(), 1);
        expect(find.text('ההקלטה לא תומללה: 0:00 עד 0:03'), findsOneWidget);
        expect(find.text('אין חיבור לשירות ההכתבה.'), findsOneWidget);
        expect(find.text('הוקלטה: 12:06'), findsOneWidget);
        expect(find.text('לנסות שוב'), findsOneWidget);
        expect(files.audio, isNotEmpty);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('24 hours after it was recorded: one try by itself, and then it is deleted and said; also one of an earlier version', (tester) async {
      final at = kDemoNow.subtract(const Duration(hours: 24));
      for (final json in [null, '{"identity":"ido","at":${at.millisecondsSinceEpoch},"seconds":3,"texts":[null],"placed":"חצי"}']) {
        final files = await leftBehind(at, json: json);
        final (c, calls) = service(() => null);
        Dictation.instance = Dictation(recorder: FakeRecorder(), jobs: DictationJobs(files), client: c);
        await pumpApp(tester, size: const Size(342, 1500), home: ChatScreen(key: UniqueKey(), identityId: 'dana'));
        await settle(tester);
        expect(calls(), 1);
        expect([...files.meta.keys, ...files.audio.keys], isEmpty);
        expect(find.text(json == null ? 'ההקלטה לא תומללה: 0:00 עד 0:03' : 'אולי חסר סוף הטקסט. אורך ההקלטה 0:03'), findsOneWidget, reason: 'said in any conversation');
        expect(find.text('אין חיבור לשירות ההכתבה. ההקלטה נמחקה.'), findsOneWidget);
        expect(find.text('הוקלטה: אתמול, 14:06'), findsOneWidget);
        expect(find.text('לנסות שוב'), findsNothing);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('a minute before 24 hours it stays, and once they pass, opening a conversation tries and deletes it', (tester) async {
      final files = await leftBehind(kDemoNow.subtract(const Duration(hours: 23, minutes: 59)));
      final (c, calls) = service(() => null);
      Dictation.instance = Dictation(recorder: FakeRecorder(), jobs: DictationJobs(files), client: c);
      final shown = ValueNotifier<int?>(0);
      await pumpApp(tester, size: const Size(342, 1500), home: _Host(shown, id: 'ido'));
      await settle(tester);
      expect(files.audio, isNotEmpty);
      pinClock(kDemoNow.add(const Duration(minutes: 1)));
      shown.value = 1;
      await settle(tester);
      expect(calls(), 2);
      expect(files.audio, isEmpty);
      expect(find.text('אין חיבור לשירות ההכתבה. ההקלטה נמחקה.'), findsOneWidget);
    });

    testWidgets('three taps on "לנסות שוב" that fail: deleted, and said without the button; the message goes away by itself and deletes nothing', (tester) async {
      final files = MemoryDictationFiles();
      final (c, calls) = service(() => null);
      Dictation.instance = Dictation(recorder: FakeRecorder(), jobs: DictationJobs(files), client: c);
      final shown = ValueNotifier<int?>(0);
      await pumpApp(tester, size: const Size(342, 1500), home: _Host(shown, id: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      await settle(tester);
      for (var tap = 1; tap <= DictationJobs.maxTries; tap++) {
        expect(find.text('לנסות שוב'), findsOneWidget);
        expect(find.text('מחיקה'), findsNothing);
        expect(files.audio, isNotEmpty);
        await tester.tap(find.text('לנסות שוב'));
        await settle(tester);
        expect(calls(), tap + 1);
      }
      expect(find.text('אין חיבור לשירות ההכתבה. ההקלטה נמחקה.'), findsOneWidget);
      expect(find.text('לנסות שוב'), findsNothing);
      expect([...files.meta.keys, ...files.audio.keys, ...Dictation.instance.jobs.pending], isEmpty);
      await tester.pump(const Duration(seconds: 1));
      shown.value = 9;
      await settle(tester);
      expect(find.textContaining('ההקלטה נמחקה'), findsNothing, reason: 'said once');
    });

    testWidgets('the taps are counted across runs of the app', (tester) async {
      final files = MemoryDictationFiles();
      final (c, _) = service(() => null);
      final first = DictationJobs(files);
      final job = await first.add('ido', Uint8List(kDictateRate * 2));
      await expectLater(first.run(job, c), throwsA(isA<DictationError>()));
      for (var i = 0; i < 2; i++) {
        await expectLater(first.run(job, c, again: true), throwsA(isA<DictationError>()));
      }
      final next = DictationJobs(files);
      await next.recover(c);
      expect((next.pending.single.tries, next.notices.single.deleted), (2, false), reason: 'the try by itself is not a tap');
      await expectLater(next.run(next.pending.single, c, again: true), throwsA(isA<DictationError>()));
      expect([...next.pending, ...files.audio.keys], isEmpty);
      expect(next.notices.single.deleted, isTrue);
    });

    testWidgets('no service, or refused: the reason, and no "לנסות שוב"', (tester) async {
      for (final (answer, why) in [
        (http.Response('{"code":"no_dictate_server"}', 503), 'אין בשרת הזה שירות תמלול.'),
        (http.Response('', 401), 'שירות ההכתבה סירב לבקשה.'),
      ]) {
        Dictation.instance = Dictation(recorder: FakeRecorder(), client: client((_) => answer));
        await pumpApp(tester, size: const Size(342, 1500), home: ChatScreen(key: UniqueKey(), identityId: 'ido'));
        await tester.tap(find.bySemanticsLabel('הכתבה'));
        await tester.pump();
        await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
        await settle(tester);
        expect(find.text(why), findsOneWidget);
        expect(find.text('לנסות שוב'), findsNothing);
        await tester.pumpWidget(const SizedBox());
      }
    });

    testWidgets('some of the pieces came: their words are in the field, and the message says which part is missing', (tester) async {
      var n = 0;
      final (c, _) = service(() => ++n == 2 ? null : 'חלק $n');
      final files = MemoryDictationFiles();
      Dictation.instance = Dictation(recorder: FakeRecorder(pcm: Uint8List(kDictateRate * 2 * 130)), jobs: DictationJobs(files), client: c);
      final store = await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      await settle(tester);
      expect(store.data!.chats['ido']!.draft, 'חלק 1');
      final cut = splitPcm(Uint8List(kDictateRate * 2 * 130)).first.length ~/ (kDictateRate * 2);
      expect(find.text('חלק מההקלטה לא תומלל: בערך 0:$cut עד 2:10'), findsOneWidget);
      // The message is over the chat: the field is where it was, and not under it.
      expect(tester.getRect(find.text('לנסות שוב')).bottom, lessThan(tester.getRect(find.byType(TextField)).top));
      expect(tester.getSemantics(find.textContaining('חלק מההקלטה')), isSemantics(isLiveRegion: true));
      await tester.tap(find.text('לנסות שוב'));
      await settle(tester);
      expect(store.data!.chats['ido']!.draft, 'חלק 1 חלק 3 חלק 4');
      expect([...files.meta.keys, ...files.audio.keys], isEmpty);
    });

    test('deleted before its conversation was opened: the words that came wait for it, also when the sound is gone', () async {
      final (c, _) = service(() => null);
      for (final sound in [true, false]) {
        final files = MemoryDictationFiles();
        final job = PendingDictation(id: '1-0', identityId: 'ido', at: DateTime(2026), seconds: 3, texts: [null], heard: 'חצי משפט', heardTo: 1);
        await files.write('1-0', job.toJson(), pcm: sound ? Uint8List(kDictateRate * 2 * 3) : null);
        final jobs = DictationJobs(files);
        await jobs.recover(c);
        expect(jobs.notices.single.deleted, isTrue);
        expect(files.audio['1-0'], isEmpty);
        expect(jobs.take('ido'), [(text: 'חצי משפט', instead: '')]);
        await pumpEventQueue();
        expect(files.meta, isEmpty);
      }
    });

    test('deleted while its last words are being saved: nothing of it is left on the device', () async {
      final files = _SlowFiles();
      var n = 0;
      final (c, _) = service(() => ++n == 2 ? null : 'חלק $n');
      final job = PendingDictation(id: '1-0', identityId: 'ido', at: DateTime(2026), seconds: 130, texts: [null, null, null]);
      await files.write('1-0', job.toJson(), pcm: Uint8List(kDictateRate * 2 * 130));
      final jobs = DictationJobs(files);
      final words = <String>[];
      jobs.addListener(() => words.addAll([for (final t in jobs.take('ido')) t.text])); // a composer
      await jobs.recover(c);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(words, ['חלק 1']);
      expect(jobs.notices.single.deleted, isTrue);
      expect([...files.meta.keys, ...files.audio.keys, ...jobs.pending], isEmpty);
    });

    test('the text could not be saved: the sound stays on the device', () async {
      final files = _FullDisk();
      final jobs = DictationJobs(files);
      final job = await jobs.add('ido', Uint8List(kDictateRate * 2));
      final (c, _) = service(() {
        files.full = true;
        return 'שלום';
      });
      await jobs.run(job, c);
      expect(files.audio[job.id], hasLength(kDictateRate * 2));
      expect(jobs.take('ido').single.text, 'שלום');
    });

    test('signed out, or no service: tried again each time the app opens or signs in, and not with each conversation', () async {
      for (final why in ['no_dictate_server', 'signed out']) {
        final files = await leftBehind(DateTime.now().subtract(const Duration(hours: 2)));
        var calls = 0, works = false;
        final c = DictateClient.viaHq(() async {
          calls++;
          return why == 'signed out' && !works ? null : const Session('https://app.example', 't');
        }, client: MockClient((_) async => works
            ? http.Response('{"text":"הגיע"}', 200, headers: {'content-type': 'application/json; charset=utf-8'})
            : http.Response('{"code":"$why"}', 503)));
        var jobs = DictationJobs(files);
        await jobs.recover(c, opened: true);
        await jobs.recover(c);
        expect(calls, 1);
        jobs = DictationJobs(files);
        await jobs.recover(c, opened: true);
        expect(calls, 2);
        works = true;
        await jobs.recover(c, opened: true);
        expect(jobs.take('ido').single.text, 'הגיע');
      }
    });

    // The message of a recording that failed, in a chat that can be left (null) and opened again.
    Future<(ValueNotifier<int?>, MemoryDictationFiles, int Function())> failed(WidgetTester tester, {bool newDesign = false}) async {
      final files = MemoryDictationFiles();
      final (c, calls) = service(() => null);
      Dictation.instance = Dictation(recorder: FakeRecorder(), jobs: DictationJobs(files), client: c);
      final shown = ValueNotifier<int?>(0);
      final store = await pumpApp(tester, home: _Host(shown, id: 'ido'));
      if (newDesign) {
        store.data!.automations.add(Automation(key: CompanyData.kNewDesign, team: '', sentence: '', meta: '', enabled: true));
        store.touch();
      }
      await record(tester);
      await settle(tester);
      expect(find.text('לנסות שוב'), findsOneWidget);
      return (shown, files, calls);
    }

    for (final fresh in [false, true]) {
      final design = fresh ? 'the new design' : 'the current design';
      testWidgets('$design: the message goes away after 5 seconds and is not said again, here or in the next run', (tester) async {
        final (shown, files, calls) = await failed(tester, newDesign: fresh);
        await tester.pump(KitPassing.time - const Duration(seconds: 1));
        expect(find.text('לנסות שוב'), findsOneWidget);
        await tester.pump(const Duration(seconds: 1));
        expect(find.text('לנסות שוב'), findsNothing);
        expect(files.audio, isNotEmpty, reason: 'the recording ends by its own rules');
        for (final to in [null, 1]) {
          shown.value = to;
          await settle(tester);
        }
        expect(find.text('לנסות שוב'), findsNothing);
        expect(calls(), 1);

        // The next run: its one try by itself, and then its end, both in silence.
        final (c, again) = service(() => null);
        Dictation.instance = Dictation(recorder: FakeRecorder(), jobs: DictationJobs(files), client: c);
        await tester.pumpWidget(const SizedBox());
        await pumpApp(tester, home: const ChatScreen(key: ValueKey('next'), identityId: 'ido'));
        await settle(tester);
        expect(again(), 1);
        expect(find.textContaining('תומללה'), findsNothing);
        pinClock(kDemoNow.add(DictationJobs.keepFor));
        await Dictation.instance.recover();
        await settle(tester);
        expect([...files.meta.keys, ...files.audio.keys], isEmpty);
        expect(find.textContaining('נמחקה'), findsNothing);
      });

      testWidgets('$design: a swipe takes it away at once; so do a message and a new recording', (tester) async {
        var (_, files, _) = await failed(tester, newDesign: fresh);
        final field = tester.getRect(find.byType(TextField));
        expect(tester.getRect(find.byType(KitPassing)).bottom, lessThanOrEqualTo(field.top), reason: 'the field is not covered');
        await tester.fling(find.byType(KitPassing), const Offset(-300, 0), 1500);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 500));
        await settle(tester);
        expect(find.byType(KitPassing), findsNothing);
        expect(files.audio, isNotEmpty);
        expect(jsonDecode(files.meta.values.single)['told'], isTrue);

        await tester.pumpWidget(const SizedBox());
        await failed(tester, newDesign: fresh);
        await tester.enterText(find.byType(TextField), 'בלי הקלטה');
        await tester.pump(const Duration(seconds: 1));
        await tester.tap(find.bySemanticsLabel('שליחה'));
        await settle(tester);
        expect(find.byType(KitPassing), findsNothing);

        await tester.pumpWidget(const SizedBox());
        await failed(tester, newDesign: fresh);
        await tester.pump(const Duration(seconds: 1));
        await tester.tap(find.bySemanticsLabel('הכתבה'));
        await settle(tester);
        expect(find.byType(KitPassing), findsNothing);
        await tester.pump(const Duration(seconds: 3));
      });
    }

    testWidgets('a second failure that was not on the screen yet is said after the recording he started', (tester) async {
      await failed(tester);
      final d = Dictation.instance;
      final job = await d.jobs.add('ido', Uint8List(kDictateRate * 2));
      await expectLater(d.jobs.run(job, d.client!), throwsA(isA<DictationError>()));
      await tester.pump(const Duration(seconds: 1));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump(const Duration(seconds: 1));
      await tester.pump(const Duration(seconds: 20));
      expect(find.byType(KitPassing), findsNothing);
      expect(job.told, isFalse);
      await tester.tap(find.text('ביטול'));
      await settle(tester);
      expect(find.text('לנסות שוב'), findsOneWidget);
      await tester.pump(KitPassing.time);
      expect(find.text('לנסות שוב'), findsNothing);
    });

    testWidgets('a try that he asked for and that fails is said again', (tester) async {
      final (_, _, calls) = await failed(tester);
      await tester.pump(const Duration(seconds: 2));
      await tester.tap(find.text('לנסות שוב'));
      await settle(tester);
      expect(calls(), 2);
      await tester.pump(const Duration(seconds: 4));
      expect(find.text('לנסות שוב'), findsOneWidget, reason: 'its own 5 seconds');
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('לנסות שוב'), findsNothing);
    });

    testWidgets('under another page the time of the message does not run', (tester) async {
      await failed(tester);
      final context = tester.element(find.byType(ChatScreen));
      unawaited(showModalBottomSheet<void>(context: context, builder: (_) => const SizedBox(height: 100)));
      await tester.pumpAndSettle();
      await tester.pump(const Duration(minutes: 1));
      Navigator.of(context).pop();
      await tester.pumpAndSettle();
      expect(find.text('לנסות שוב'), findsOneWidget);
      await tester.pump(KitPassing.time);
      expect(find.text('לנסות שוב'), findsNothing);
    });

    testWidgets('while the app is in the background the time of the message does not run', (tester) async {
      final (c, _) = service(() => null);
      Dictation.instance = Dictation(recorder: FakeRecorder(), client: c);
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await record(tester);
      await settle(tester);
      for (final s in [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.paused]) {
        tester.binding.handleAppLifecycleStateChanged(s);
      }
      await tester.pump(const Duration(minutes: 5));
      for (final s in [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
        tester.binding.handleAppLifecycleStateChanged(s);
      }
      await tester.pump(const Duration(seconds: 4));
      expect(find.text('לנסות שוב'), findsOneWidget);
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('לנסות שוב'), findsNothing);
    });

    testWidgets('two with no "לנסות שוב": the one not shown yet is said when he comes back', (tester) async {
      final d = Dictation.instance = Dictation(recorder: FakeRecorder(), client: client((_) => http.Response('', 401)));
      final shown = ValueNotifier<int?>(0);
      await pumpApp(tester, size: const Size(342, 1500), home: _Host(shown, id: 'ido'));
      for (var i = 0; i < 2; i++) {
        final job = await d.jobs.add('ido', Uint8List(kDictateRate * 2));
        await expectLater(d.jobs.run(job, d.client!), throwsA(isA<DictationError>()));
      }
      await settle(tester);
      await tester.pump(const Duration(seconds: 1));
      for (final to in [null, 1]) {
        shown.value = to;
        await settle(tester);
      }
      expect(find.text('שירות ההכתבה סירב לבקשה.'), findsOneWidget);
      await tester.pump(KitPassing.time);
      expect(find.text('שירות ההכתבה סירב לבקשה.'), findsNothing);
      for (final to in [null, 2]) {
        shown.value = to;
        await settle(tester);
      }
      expect(find.text('שירות ההכתבה סירב לבקשה.'), findsNothing);
    });

    test('what a crash left with no recording to it is deleted', () async {
      final files = MemoryDictationFiles();
      files.audio['1-0'] = Uint8List(2);
      await files.write('2-0', '{"identity":', pcm: Uint8List(2));
      await files.write('3-0', PendingDictation(id: '3-0', identityId: 'ido', at: DateTime.now(), seconds: 3, texts: [null]).toJson(), pcm: Uint8List(2));
      await DictationJobs(files).load();
      expect([...files.meta.keys, ...files.audio.keys], ['3-0', '3-0']);
    });

    testWidgets('while it goes out: which piece, how much was sent, and for how long', (tester) async {
      final answer = Completer<http.Response>();
      var calls = 0;
      Dictation.instance = Dictation(
          recorder: FakeRecorder(pcm: Uint8List(kDictateRate * 2 * 150)),
          client: client((_) => http.Response('', 500)).withHttp(MockClient((_) {
            calls++;
            return answer.future;
          })));
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      await tester.pump();
      await tester.pump();
      await tester.pump(const Duration(seconds: 2));
      expect(find.text('חלק 1 מתוך 3 · מתמלל'), findsOneWidget);
      expect(find.text('0:02'), findsOneWidget);
      answer.complete(http.Response('{"text":"א"}', 200, headers: {'content-type': 'application/json; charset=utf-8'}));
      await tester.pump();
      await tester.pump();
      expect(calls, 3);
      expect(find.text('א א א'), findsOneWidget);
    });

    testWidgets('no answer: the request is dropped after the timeout and the recording is kept', (tester) async {
      final jobs = DictationJobs(MemoryDictationFiles());
      Dictation.instance = Dictation(recorder: FakeRecorder(), jobs: jobs, client: DictateClient(baseUrl: 'https://d.example', token: 't', client: _Hanging()));
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      await tester.pump();
      await tester.pump();
      expect(find.textContaining('מתמלל'), findsOneWidget);
      await tester.pump(DictateClient.answerTimeout + const Duration(seconds: 1));
      await tester.pump();
      expect(find.text('שירות ההכתבה לא ענה בזמן.'), findsOneWidget);
      expect(find.text('לנסות שוב'), findsOneWidget);
      expect(jobs.of('ido'), hasLength(1));
    });
  });

  group('the text reaches its own chat', () {
    // One answer per request, released by the test.
    (Dictation, List<Completer<http.Response>>) gated({DictationJobs? jobs}) {
      final answers = <Completer<http.Response>>[];
      final d = Dictation(
        recorder: FakeRecorder(),
        jobs: jobs,
        client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) {
          final c = Completer<http.Response>();
          answers.add(c);
          return c.future;
        })),
      );
      return (d, answers);
    }

    http.Response ok(String text) => http.Response('{"text":"$text"}', 200, headers: {'content-type': 'application/json; charset=utf-8'});


    testWidgets('he leaves the chat while it goes out and comes back: the text is in the field, also after typing', (tester) async {
      final (d, answers) = gated();
      Dictation.instance = d;
      final shown = ValueNotifier<int?>(0);
      final store = await pumpApp(tester, size: const Size(342, 1500), home: _Host(shown, id: 'ido'));
      await record(tester);
      expect(answers, hasLength(1));
      shown.value = null; // back to the list
      await tester.pump();
      shown.value = 1; // a new ChatScreen, as the phone opens one
      await tester.pump();
      await tester.pump();
      expect(find.textContaining('מתמלל'), findsOneWidget);
      answers.single.complete(ok('חזרתי לשיחה'));
      await tester.pump();
      await tester.pump();
      expect(find.text('חזרתי לשיחה'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'חזרתי לשיחה ועוד');
      await tester.pump();
      expect(store.data!.chats['ido']!.draft, 'חזרתי לשיחה ועוד');
      expect(d.jobs.pending, isEmpty);
    });

    testWidgets('closed right after stop: it still goes out, and the text waits for the chat', (tester) async {
      final (d, answers) = gated();
      Dictation.instance = d;
      final shown = ValueNotifier<int?>(0);
      await pumpApp(tester, size: const Size(342, 1500), home: _Host(shown, id: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      shown.value = null; // gone before stop() and the save came back
      await tester.pump();
      await tester.pump();
      expect(tester.takeException(), isNull);
      expect(answers, hasLength(1));
      answers.single.complete(ok('לא הלך לאיבוד'));
      await tester.pump();
      await tester.pump();
      expect(d.jobs.of('ido').single.done, isTrue);
      shown.value = 1;
      await tester.pump();
      await tester.pump();
      expect(find.text('לא הלך לאיבוד'), findsOneWidget);
    });

    testWidgets('desktop: he picks another chat while it goes out; the text goes to the chat it was recorded in', (tester) async {
      final (d, answers) = gated();
      Dictation.instance = d;
      final id = ValueNotifier('ido');
      await pumpApp(tester, size: const Size(342, 1500), home: _Desk(id));
      await record(tester);
      id.value = 'dana'; // same ChatScreen and Composer, no key: didUpdateWidget
      await tester.pump();
      expect(find.textContaining('מתמלל'), findsNothing);
      answers.single.complete(ok('לעידו בלבד'));
      await tester.pump();
      await tester.pump();
      expect(find.textContaining('לעידו בלבד'), findsNothing);
      id.value = 'ido';
      await tester.pump();
      await tester.pump();
      expect(tester.widget<TextField>(find.byType(TextField)).controller!.text, endsWith(' לעידו בלבד'));
    });

    testWidgets('a short part that is ready before the long one before it waits: the text stays in order', (tester) async {
      final (d, answers) = gated();
      Dictation.instance = d;
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await tester.tap(find.bySemanticsLabel('הכתבה'));
      await tester.pump();
      await tester.pump(const Duration(seconds: 13 * 60));
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('עצירת ההקלטה'));
      await tester.pump();
      await tester.pump();
      expect(answers, hasLength(2));
      String field() => tester.widget<TextField>(find.byType(TextField)).controller!.text;
      final had = field();
      answers.last.complete(ok('הסוף'));
      await tester.pump();
      await tester.pump();
      expect(field(), had);
      answers.first.complete(ok('ההתחלה'));
      await tester.pump();
      await tester.pump();
      expect(field(), endsWith('ההתחלה הסוף'));
      expect(d.jobs.pending, isEmpty);
    });

    testWidgets('a text that comes while words are selected goes in after them, and deletes nothing', (tester) async {
      final (d, answers) = gated();
      Dictation.instance = d;
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      await record(tester);
      await tester.enterText(find.byType(TextField), 'one two three');
      final c = tester.widget<TextField>(find.byType(TextField)).controller!;
      c.selection = const TextSelection(baseOffset: 4, extentOffset: 7);
      answers.single.complete(ok('NEW'));
      await tester.pump();
      await tester.pump();
      expect(c.text, 'one two NEW three');
    });

    testWidgets('two that failed are said one after the other, and "לנסות שוב" waits while a recording goes out', (tester) async {
      final (d, answers) = gated();
      Dictation.instance = d;
      await pumpApp(tester, size: const Size(342, 1500), home: const ChatScreen(identityId: 'ido'));
      Future<void> run() async => unawaited(d.jobs.run(await d.jobs.add('ido', Uint8List(kDictateRate * 2)), d.client!).then<void>((_) {}, onError: (_) {}));
      for (var i = 0; i < 2; i++) {
        await run();
        await tester.pump();
        answers.last.complete(http.Response('', 500));
        await tester.pump();
        await tester.pump();
      }
      Finder retry() => find.widgetWithText(TextButton, 'לנסות שוב');
      expect(retry(), findsOneWidget);
      await run();
      await tester.pump();
      expect(tester.widget<TextButton>(retry()).onPressed, isNull);
      answers.last.complete(ok('שלישית'));
      await tester.pump();
      await tester.pump();
      expect(find.text('שלישית'), findsOneWidget);
      expect(tester.widget<TextButton>(retry()).onPressed, isNotNull);
      await tester.pump(KitPassing.time);
      expect(retry(), findsOneWidget, reason: 'the second one, after the first');
      await tester.pump(KitPassing.time);
      expect(retry(), findsNothing);
      expect(d.jobs.of('ido'), hasLength(2));
    });
  });

  group('long recordings', () {
    test('splitPcm: pieces of at most a minute, cut where it is quiet, nothing lost', () {
      final pcm = Uint8List(kDictateRate * 2 * 150);
      final b = ByteData.sublistView(pcm);
      for (var i = 0; i < pcm.length; i += 2) {
        b.setInt16(i, 3000, Endian.little);
      }
      // A quiet 200 ms at 55 s: the first cut goes there.
      final q = kDictateRate * 2 * 55;
      for (var i = q; i < q + kDictateRate * 2 ~/ 5; i += 2) {
        b.setInt16(i, 0, Endian.little);
      }
      final parts = splitPcm(pcm);
      expect(parts, hasLength(3));
      expect(parts.fold<int>(0, (n, p) => n + p.length), pcm.length);
      for (final p in parts) {
        expect(p.length, lessThanOrEqualTo(kDictateRate * 2 * 60));
        expect(p.length.isEven, isTrue);
      }
      expect(parts.first.length, inInclusiveRange(q, q + kDictateRate * 2 ~/ 5));
      expect(splitPcm(Uint8List(kDictateRate * 2 * 30)), hasLength(1));
    });

    test('splitPcm: cuts on a sample at any rate, and pieces shorter than the 10 s window', () {
      for (final (rate, secs) in [(22050, 60), (16000, 5), (11025, 3)]) {
        final pcm = Uint8List(rate * 2 * 23 + 2);
        final parts = splitPcm(pcm, seconds: secs, rate: rate);
        expect(parts.fold<int>(0, (n, p) => n + p.length), pcm.length, reason: '$rate/$secs');
        for (final p in parts) {
          expect(p.length.isEven, isTrue, reason: '$rate/$secs');
          expect(p.length, lessThanOrEqualTo(rate * 2 * secs));
          expect(p.length, greaterThan(0));
        }
      }
    });

    testWidgets('no upload progress for 20 s: the request is dropped', (tester) async {
      Object? err;
      unawaited(DictateClient(baseUrl: 'https://d.example', token: 't', client: _Stuck()).transcribe(Uint8List(100)).then((_) {}, onError: (Object e) => err = e));
      await tester.pump(DictateClient.stallTimeout - const Duration(seconds: 1));
      expect(err, isNull);
      await tester.pump(const Duration(seconds: 2));
      expect(err, isA<DictationError>().having((e) => e.message, 'message', contains('אין חיבור')));
    });

    test('a piece that fails keeps what was done; the retry sends only the rest', () async {
      final files = MemoryDictationFiles();
      final jobs = DictationJobs(files);
      final sent = <int>[];
      var fail = true;
      final c = DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((r) async {
        sent.add(r.bodyBytes.length);
        if (sent.length == 2 && fail) return http.Response('openai 500', 502);
        return http.Response('{"text":"חלק${sent.length}"}', 200, headers: {'content-type': 'application/json; charset=utf-8'});
      }));
      final job = await jobs.add('ido', Uint8List(kDictateRate * 2 * 130));
      expect(job.pieces, 3);
      expect(files.audio, contains(job.id));
      await expectLater(jobs.run(job, c), throwsA(isA<DictationError>()));
      expect(job.texts, ['חלק1', null, null]);
      expect(job.reason, DictationReason.service);
      expect(files.meta[job.id], contains('חלק1'));
      fail = false;
      await jobs.run(job, c);
      expect(sent, hasLength(4));
      // All text now, but kept until the composer of its chat takes it.
      expect(files.audio[job.id], isEmpty, reason: 'the sound is not needed any more');
      expect(files.meta, contains(job.id));
      expect(jobs.take('dana'), isEmpty);
      expect(jobs.take('ido').single.text, 'חלק1 חלק3 חלק4');
      await pumpEventQueue();
      expect(jobs.pending, isEmpty);
      expect(files.audio, isEmpty);
    });

    test('a recording that is all silence is dropped with the no-speech notice', () async {
      final jobs = DictationJobs(MemoryDictationFiles());
      final job = await jobs.add('ido', Uint8List(kDictateRate * 2 * 70));
      await expectLater(jobs.run(job, client((_) => http.Response('{"text":""}', 200))), throwsA(kNoSpeech));
      expect(jobs.pending, isEmpty);
    });
  });
}

/// Takes no byte of the upload and never answers, until the request is aborted.
class _Stuck extends http.BaseClient {
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    await (request as http.Abortable).abortTrigger;
    throw http.RequestAbortedException(request.url);
  }
}

/// The phone: leaving a chat disposes its screen, and opening it again builds a new one ([shown]: its key; null: no chat).
class _Host extends StatelessWidget {
  const _Host(this.shown, {required this.id});
  final ValueNotifier<int?> shown;
  final String id;
  @override
  Widget build(BuildContext context) => ValueListenableBuilder(
        valueListenable: shown,
        builder: (_, k, _) => k == null ? const Scaffold() : ChatScreen(key: ValueKey(k), identityId: id),
      );
}

/// Once [full], no text is saved.
class _FullDisk extends MemoryDictationFiles {
  bool full = false;
  @override
  Future<void> write(String id, String meta, {Uint8List? pcm}) async {
    if (full && pcm == null) throw StateError('full');
    await super.write(id, meta, pcm: pcm);
  }
}

/// Like a real disk: each write and delete takes a moment.
class _SlowFiles extends MemoryDictationFiles {
  @override
  Future<void> write(String id, String meta, {Uint8List? pcm}) async {
    await Future<void>.delayed(const Duration(milliseconds: 5));
    await super.write(id, meta, pcm: pcm);
  }

  @override
  Future<void> delete(String id) async {
    await Future<void>.delayed(const Duration(milliseconds: 1));
    await super.delete(id);
  }
}

/// The desktop: one ChatScreen, its chat changed in place (desktop.dart builds it without a key).
class _Desk extends StatelessWidget {
  const _Desk(this.id);
  final ValueNotifier<String> id;
  @override
  Widget build(BuildContext context) => ValueListenableBuilder(
        valueListenable: id,
        builder: (_, v, _) => Scaffold(body: ChatScreen(identityId: v, embedded: true)),
      );
}

/// Takes the whole upload and never answers, until the request is aborted.
class _Hanging extends http.BaseClient {
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    await request.finalize().drain<void>();
    await (request as http.Abortable).abortTrigger;
    throw http.RequestAbortedException(request.url);
  }
}

extension on DictateClient {
  DictateClient withHttp(http.Client c) => DictateClient(baseUrl: baseUrl, token: token, client: c);
}
