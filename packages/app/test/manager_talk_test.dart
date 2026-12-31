// Speaking to the main manager from the floating button: what each gesture does, that only a whole recording goes out by
// itself, and that whatever does not go out waits in the conversation.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/dictation.dart';
import 'package:agent_company/data/dictation_files.dart';
import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/live_dictation.dart';
import 'package:agent_company/data/manager_talk.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/data/upload_files.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/model/task_progress.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/home/wait_item_screen.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:agent_company/ui/nav.dart';
import 'package:agent_company/ui/product/search_screen.dart';
import 'package:agent_company/ui/product/settings.dart';
import 'package:agent_company/ui/product/shell.dart';
import 'package:agent_company/ui/tasks/task_screen.dart';
import 'package:agent_company/ui/tasks/tasks_home.dart';
import 'package:agent_company/ui/workspace/manager_button.dart';
import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'helpers.dart' show kDemoNow;
import 'product_test.dart' show productApp;

class _Mic implements Recorder {
  Completer<void>? permission;
  Object? refuse, breaks;
  int starts = 0, cancels = 0, seconds = 3;
  void Function(Uint8List)? onAudio;
  @override
  Future<void> start({void Function(Uint8List pcm)? onAudio}) async {
    starts++;
    this.onAudio = onAudio;
    await permission?.future;
    if (refuse != null) throw refuse!;
  }

  @override
  Future<Uint8List> stop() async {
    if (breaks != null) throw breaks!;
    return Uint8List(kDictateRate * 2 * seconds);
  }

  @override
  Uint8List take() => Uint8List(0);
  @override
  Future<void> cancel() async => cancels++;
}

class _OneTask extends FakeBackend {
  _OneTask({this.worker}) : super(simulate: false, now: kDemoNow);
  final String? worker;
  @override
  Future<TaskProgress?> taskDetail(int id) async => TaskProgress(id: id, title: 'A task', project: 'lumo', worker: worker, stage: TaskStage.development, state: 'running');
}

void main() {
  late _Mic mic;
  late StreamController<dynamic> hq;
  late http.Response answer;
  late DictationJobs jobs;
  final talk = ManagerTalk.instance;

  setUp(() {
    mic = _Mic();
    hq = StreamController<dynamic>.broadcast();
    answer = http.Response('{"text":"from the recording"}', 200);
    jobs = DictationJobs(MemoryDictationFiles());
    Dictation.instance = Dictation(
      recorder: mic,
      jobs: jobs,
      client: DictateClient(baseUrl: 'https://d.example', token: 't', client: MockClient((_) async => answer)),
      live: () => LiveDictation(() async => LiveLink(events: hq.stream, send: (_) {}, close: () {})),
    );
  });

  void hears(String settled, [String interim = '']) => hq.add(jsonEncode({'type': 'text', 'settled': settled, 'interim': interim}));
  void done(String text) => hq.add(jsonEncode({'type': 'done', 'text': text}));

  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 10; i++) {
      await tester.pump(const Duration(milliseconds: 20));
    }
  }

  Future<AppStore> open(WidgetTester tester, {String language = 'en', Size size = const Size(390, 844), FakeBackend? backend}) async {
    final store = await productApp(tester, language: language, size: size, backend: backend);
    store.data!.automations.add(Automation(key: CompanyData.kNewDesign, team: '', sentence: '', meta: '', enabled: true));
    store.touch();
    await tester.pumpAndSettle();
    return store;
  }

  List<UserMsg> mine(AppStore s) => [...s.data!.chats[s.data!.managerId]!.items.whereType<UserMsg>()];
  Future<TestGesture> hold(WidgetTester tester) async {
    final g = await tester.startGesture(tester.getCenter(find.byType(ManagerButton)));
    await settle(tester);
    return g;
  }

  Future<void> letGo(WidgetTester tester, TestGesture g) async {
    await g.up(timeStamp: const Duration(seconds: 3));
    await settle(tester);
  }

  void ours(String name, Future<void> Function(WidgetTester tester) body) => testWidgets(name, (tester) async {
    await body(tester);
    talk
      ..cancel()
      ..hide();
  });

  ours('hold, speak, let go: the words show as they come, and it is sent once', (tester) async {
    final store = await open(tester);
    final before = mine(store).length;
    final g = await hold(tester);
    hears('Check the', 'back');
    await settle(tester);
    expect(find.text('Check the back', findRichText: true), findsOneWidget);
    await letGo(tester, g);
    expect(mine(store).length, before, reason: 'the last words are not in yet');
    done('Check the backups.');
    await settle(tester);
    expect(mine(store).length, before + 1);
    expect(mine(store).last.text, 'Check the backups.');
    expect(mine(store).last.dictated, isTrue);
    expect(find.text('Sent'), findsOneWidget);
    expect(jobs.pending, isEmpty);
    await tester.pump(ManagerTalk.shown);
    await settle(tester);
    expect(find.text('Sent'), findsNothing);
  });

  for (final (language, inward) in [('en', -1.0), ('he', 1.0)]) {
    ours('aside cancels, towards the page: $language', (tester) async {
      final store = await open(tester, language: language);
      final before = mine(store).length;
      final g = await hold(tester);
      hears('nothing');
      await g.moveBy(Offset(-120 * inward, 0));
      expect(talk.phase, TalkPhase.held);
      await g.moveBy(Offset(240 * inward, 0));
      await letGo(tester, g);
      expect(talk.phase, TalkPhase.off);
      expect(mic.cancels, 1);
      expect(mine(store).length, before);
      expect(jobs.pending, isEmpty);
    });
  }

  ours('up locks: it goes on without the finger, on another page too, until X or send', (tester) async {
    final store = await open(tester);
    final before = mine(store).length;
    var g = await hold(tester);
    await g.moveBy(const Offset(0, -100));
    await letGo(tester, g);
    expect(talk.phase, TalkPhase.locked);
    NavScope.read(tester.element(find.byType(ManagerButton))).go(AppTab.tasks);
    await settle(tester);
    expect(find.byType(TasksHome), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('Cancel the recording'));
    await settle(tester);
    expect(talk.phase, TalkPhase.off);
    expect(mine(store).length, before);

    g = await hold(tester);
    await g.moveBy(const Offset(0, -100));
    await letGo(tester, g);
    await tester.tap(find.bySemanticsLabel('Send'));
    await settle(tester);
    done('Second try.');
    await settle(tester);
    expect(mine(store).last.text, 'Second try.');
  });

  ours('a short tap starts a locked one', (tester) async {
    await open(tester);
    await tester.tap(find.byType(ManagerButton));
    await settle(tester);
    expect(talk.phase, TalkPhase.locked);
  });

  ours('the finger went to a permission prompt: nothing is recorded behind his back', (tester) async {
    await open(tester);
    mic.permission = Completer();
    final g = await hold(tester);
    await letGo(tester, g);
    expect(talk.phase, TalkPhase.off);
    mic.permission!.complete();
    await settle(tester);
    expect(mic.cancels, 1);
    expect(talk.phase, TalkPhase.off);
  });

  ours('no microphone: said, and the button is ready again', (tester) async {
    await open(tester);
    mic.refuse = DictationError('No microphone', fault: false);
    final g = await hold(tester);
    expect(find.text('No microphone'), findsOneWidget);
    await letGo(tester, g);
    expect(talk.phase, TalkPhase.failed);
    mic.refuse = null;
    await tester.tap(find.byType(ManagerButton));
    await settle(tester);
    expect(talk.phase, TalkPhase.locked);
  });

  ours('a failure: read out, with a way to close it, and a swipe takes it away', (tester) async {
    await open(tester);
    mic.refuse = DictationError('No microphone', fault: false);
    for (final how in ['reader', 'swipe', 'time']) {
      await letGo(tester, await hold(tester));
      final said = find.bySemanticsLabel('No microphone');
      expect(tester.getSemantics(said), isSemantics(isLiveRegion: true, hasDismissAction: true));
      switch (how) {
        case 'reader':
          tester.semantics.performAction(find.semantics.byLabel('No microphone'), SemanticsAction.dismiss);
        case 'swipe':
          await tester.fling(find.byType(KitToast), const Offset(-300, 0), 1500);
          await tester.pump(const Duration(milliseconds: 500));
        default:
          await tester.pump(KitPassing.time);
      }
      await settle(tester);
      expect(find.byType(KitToast), findsNothing, reason: how);
      expect(talk.phase, TalkPhase.off, reason: how);
    }
  });

  ours('a failure goes away when he sends a message in a chat', (tester) async {
    final store = await open(tester);
    mic.refuse = DictationError('No microphone', fault: false);
    await letGo(tester, await hold(tester));
    expect(talk.phase, TalkPhase.failed);
    unawaited(tester.state<NavigatorState>(find.byType(Navigator).first).push(MaterialPageRoute<void>(builder: (_) => ChatScreen(identityId: store.data!.managerId))));
    await settle(tester);
    await settle(tester);
    await tester.enterText(find.byType(EditableText).last, 'typed instead');
    await settle(tester);
    expect(talk.phase, TalkPhase.failed);
    await tester.tap(find.bySemanticsLabel('Send'));
    await settle(tester);
    expect(mine(store).last.text, 'typed instead');
    expect(talk.phase, TalkPhase.off);
  });

  ours('what was not sent leads to the conversation where it waits', (tester) async {
    final store = await open(tester);
    answer = http.Response('no', 502);
    final g = await hold(tester);
    await letGo(tester, g);
    await hq.close();
    await settle(tester);
    expect(find.textContaining('Not sent'), findsOneWidget);
    await tester.tap(find.text('Open chat'));
    await settle(tester);
    await settle(tester);
    expect(talk.phase, TalkPhase.off);
    expect(tester.widget<ChatScreen>(find.byType(ChatScreen)).identityId, store.data!.managerId);
    await tester.pump(KitPassing.time);
  });

  ours('the live text fell: the recording brings it, and it is sent', (tester) async {
    final store = await open(tester);
    final g = await hold(tester);
    hears('from');
    await settle(tester);
    await letGo(tester, g);
    await hq.close();
    await settle(tester);
    expect(mine(store).last.text, 'from the recording');
  });

  ours('it cannot be transcribed: not sent, and it waits in the conversation', (tester) async {
    final store = await open(tester);
    final before = mine(store).length;
    answer = http.Response('no', 502);
    final g = await hold(tester);
    hears('half a sen');
    await settle(tester);
    await letGo(tester, g);
    expect(jobs.take(store.data!.managerId), isEmpty, reason: 'on its way as a message, no field takes it');
    await hq.close();
    await settle(tester);
    expect(find.textContaining('Not sent'), findsOneWidget);
    expect(mine(store).length, before);
    expect(jobs.take(store.data!.managerId).single.text, 'half a sen');
  });

  ours('no words for a minute: the microphone goes off, and what he said is not sent by itself', (tester) async {
    final store = await open(tester);
    final before = mine(store).length;
    await tester.tap(find.byType(ManagerButton));
    await settle(tester);
    hears('and then');
    await settle(tester);
    mic.onAudio!(Uint8List(kDictateRate * 2 * 70));
    for (var i = 0; i < 35; i++) {
      hq.add(jsonEncode({'type': 'received'}));
    }
    await tester.pump(const Duration(seconds: 1));
    await settle(tester);
    done('and then');
    await settle(tester);
    expect(talk.phase, TalkPhase.kept);
    expect(mine(store).length, before);
    expect(jobs.take(store.data!.managerId).single.text, 'and then');
  });

  ours('signed out while it records: the microphone goes off', (tester) async {
    final store = AppStore(FakeBackend(simulate: false), uploadFiles: MemoryUploadFiles());
    unawaited(talk.start(store, 'yoav', locked: true));
    await settle(tester);
    expect(talk.ready, isTrue);
    store.dispose();
    await tester.pump(const Duration(seconds: 1));
    expect(talk.phase, TalkPhase.off);
    expect(mic.cancels, 1);
  });

  ours('the system takes the touch away: what he said stays, locked', (tester) async {
    await open(tester);
    final g = await hold(tester);
    hears('do not lose');
    await settle(tester);
    await g.cancel();
    await settle(tester);
    expect(talk.phase, TalkPhase.locked);
    expect(mic.cancels, 0);
    expect(find.text('do not lose', findRichText: true), findsOneWidget);
  });

  ours('the touch is taken before the microphone is on: nothing is recorded', (tester) async {
    await open(tester);
    mic.permission = Completer();
    final g = await hold(tester);
    await g.cancel();
    mic.permission!.complete();
    await settle(tester);
    expect(talk.phase, TalkPhase.off);
    expect(mic.cancels, 1);
  });

  for (final (how, gesture) in [('taken by the prompt', (TestGesture g) => g.cancel()), ('lifted for the prompt', (TestGesture g) => g.up(timeStamp: const Duration(seconds: 3)))]) {
    ours('the first permission prompt is refused, the touch $how: it says why', (tester) async {
      await open(tester);
      mic.permission = Completer();
      mic.refuse = DictationError('No microphone', fault: false);
      final g = await hold(tester);
      await gesture(g);
      await settle(tester);
      expect(talk.phase, TalkPhase.off);
      mic.permission!.complete();
      await settle(tester);
      expect(talk.phase, TalkPhase.failed);
      expect(find.text('No microphone'), findsOneWidget);
      await tester.pump(KitPassing.time);
      await settle(tester);
      expect(find.text('No microphone'), findsNothing);
      mic
        ..permission = null
        ..refuse = null;
      await tester.tap(find.byType(ManagerButton));
      await settle(tester);
      expect(talk.phase, TalkPhase.locked);
    });
  }

  for (final (composer, task) in [(true, 'with a composer'), (false, 'without one')]) {
    ours('on a task $task the button stands right above what is under it, and the end of the page is clear of it', (tester) async {
      await open(tester, backend: _OneTask(worker: composer ? 'ido' : null));
      tester.view.padding = const FakeViewPadding(bottom: 48);
      tester.view.viewPadding = const FakeViewPadding(bottom: 48);
      unawaited(tester.state<NavigatorState>(find.byType(Navigator).first).push(MaterialPageRoute<void>(builder: (_) => const ProductTaskScreen(id: 7))));
      await tester.pumpAndSettle();
      final button = find.byType(ManagerButton).hitTestable(), field = find.byKey(const Key('task-message'));
      expect(field, composer ? findsOneWidget : findsNothing);
      final under = composer ? tester.getTopLeft(find.byType(ComposerSpace)).dy : 844.0 - 48;
      expect(tester.getBottomLeft(button).dy, under - 16);
      final page = find.byKey(const PageStorageKey('task-detail-7'));
      final end = tester.getBottomLeft(page).dy - (tester.widget<SingleChildScrollView>(page).padding! as EdgeInsets).bottom;
      expect(end, lessThanOrEqualTo(tester.getTopLeft(button).dy));
      await tester.tap(button);
      await settle(tester);
      expect(talk.phase, TalkPhase.locked);
      final gap = under - tester.getBottomLeft(find.bySemanticsLabel('Cancel the recording')).dy;
      expect(gap, inInclusiveRange(10, 40), reason: 'the bubble stands right above it too');
    });
  }

  for (final size in const [Size(390, 844), Size(1280, 800)]) {
    ours('locked, the bubble leaves the composer of a conversation free, also with the keyboard: ${size.width.toInt()}', (tester) async {
      final store = await open(tester, size: size);
      await tester.tap(find.byType(ManagerButton));
      await settle(tester);
      hears('one two three');
      await settle(tester);
      Nav.chat(tester.element(find.byType(ManagerButton)), store.data!.managerId);
      await settle(tester);
      await settle(tester);
      final bubble = find.bySemanticsLabel('Cancel the recording'), field = find.descendant(of: find.byType(ComposerSpace), matching: find.byType(EditableText));
      double gap() => tester.getTopLeft(find.byType(ComposerSpace)).dy - tester.getBottomLeft(bubble).dy;
      expect(gap(), greaterThan(0));
      await tester.enterText(field, 'a line\nand another\nand a third');
      await settle(tester);
      expect(gap(), greaterThan(0), reason: 'it grew');
      tester.view.viewInsets = const FakeViewPadding(bottom: 300);
      await settle(tester);
      expect(gap(), greaterThan(0), reason: 'the keyboard is open');
      expect(field.hitTestable(), findsOneWidget);
      expect(talk.phase, TalkPhase.locked);
      tester.view.viewInsets = FakeViewPadding.zero;
      await tester.tap(bubble);
      await settle(tester);
      expect(talk.phase, TalkPhase.off);
    });
  }

  ours('a dictation in a chat under this page is not erased, and the button works once it ends', (tester) async {
    final store = await open(tester);
    final nav = tester.state<NavigatorState>(find.byType(Navigator).first);
    unawaited(nav.push(MaterialPageRoute<void>(builder: (_) => ChatScreen(identityId: store.data!.managerId))));
    await tester.pumpAndSettle();
    await tester.tap(find.bySemanticsLabel('Dictation'));
    await settle(tester);
    expect(mic.starts, 1);
    unawaited(nav.push(MaterialPageRoute<void>(builder: (_) => ProductTaskScreen(id: store.data!.openTasks.first.id))));
    await settle(tester);
    await settle(tester);
    final g = await hold(tester);
    await letGo(tester, g);
    expect(mic.starts, 1);
    expect(mic.cancels, 0);
    expect(find.textContaining('Another recording is still on'), findsOneWidget);
    nav.popUntil((r) => r.isFirst);
    await tester.pumpAndSettle();
    expect(mic.cancels, 1);
    await tester.pump(ManagerTalk.shown);
    await settle(tester);
    await tester.tap(find.byType(ManagerButton));
    await settle(tester);
    expect(talk.phase, TalkPhase.locked);
  });

  ours('while it is on, a chat does not start another', (tester) async {
    final store = await open(tester);
    await tester.tap(find.byType(ManagerButton));
    await settle(tester);
    // Another chat: the bubble covers part of the page, so its microphone is called and not tapped.
    unawaited(tester.state<NavigatorState>(find.byType(Navigator).first).push(MaterialPageRoute<void>(builder: (_) => ChatScreen(identityId: store.data!.managerId))));
    await settle(tester);
    await settle(tester);
    tester.semantics.tap(find.semantics.byLabel('Dictation'));
    await settle(tester);
    expect(mic.starts, 1);
    expect(talk.phase, TalkPhase.locked);
  });

  ours('the microphone broke at the end: the words are for the field of the conversation', (tester) async {
    final store = await open(tester);
    mic.breaks = DictationError('Broken', fault: false);
    final g = await hold(tester);
    hears('still here');
    await settle(tester);
    await letGo(tester, g);
    expect(talk.phase, TalkPhase.kept);
    expect(jobs.take(store.data!.managerId).single.text, 'still here');
  });

  ours('13 minutes without live text: not sent by itself, it waits in the conversation', (tester) async {
    final store = await open(tester);
    final before = mine(store).length;
    Dictation.instance = Dictation(recorder: mic, jobs: jobs, client: Dictation.instance.client);
    await tester.tap(find.byType(ManagerButton));
    await settle(tester);
    talk.seconds = ManagerTalk.maxSeconds - 1;
    await tester.pump(const Duration(seconds: 1));
    await settle(tester);
    expect(mine(store).length, before);
    expect(jobs.take(store.data!.managerId).single.text, 'from the recording');
  });

  for (final size in const [Size(390, 844), Size(1280, 800)]) {
    ours('the button is on the pages over the main one: ${size.width.toInt()}', (tester) async {
      await open(tester, size: size);
      final nav = tester.state<NavigatorState>(find.byType(Navigator).first);
      BuildContext at() => tester.element(find.byType(ManagerButton).hitTestable());
      Future<void> has(Type page) async {
        await tester.pumpAndSettle();
        expect(find.byType(page), findsOneWidget);
        expect(find.byType(ManagerButton).hitTestable(), findsOneWidget, reason: '$page');
        nav.pop();
        await tester.pumpAndSettle();
      }

      Nav.settings(at());
      await has(ProductSettings);
      Nav.projects(at());
      await has(ProductDirectory);
      Nav.waitItem(at(), StoreScope.read(at()).data!.waiting.first);
      await has(WaitItemScreen);
      if (size.width < 840) {
        unawaited(openProductSearch(at()));
        await has(ProductSearch);
      }
    });
  }
}
