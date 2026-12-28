// The tasks page of the new design, in both states of its switch: off is today's page, on is the new one. What waits
// for him is first and nothing of it is missing, and no step is shown that hq did not send. Pictures in Hebrew and
// English, light and dark, phone and desktop.
import 'dart:async';

import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/l10n/app_localizations.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/model/task_progress.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:agent_company/ui/nav.dart';
import 'package:agent_company/ui/product/approval.dart';
import 'package:agent_company/ui/product/shell.dart';
import 'package:agent_company/ui/tasks/task_screen.dart';
import 'package:agent_company/ui/tasks/tasks_home.dart';
import 'package:agent_company/ui/tasks/tasks_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart' show findShown, kDemoNow;
import 'product_test.dart' show productApp;

DateTime _at(int h, int m, {int day = 20}) => DateTime(2026, 10, day, h, m);

/// A small made-up company, in either language.
class _Company extends FakeBackend {
  _Company(this.language, {this.quiet = false}) : super(simulate: false, now: kDemoNow);
  final String language;
  final bool quiet;
  final started = <int>[];
  Completer<CommandResult>? reply;
  bool fails = false;
  int reads = 0;
  List<TaskProgress>? tasks;
  String t(String he, String en) => language == 'he' ? he : en;

  @override
  Future<CommandResult> startTask(int id) {
    started.add(id);
    return (reply ??= Completer()).future;
  }

  @override
  Future<List<TaskProgress>> taskProgress() async {
    reads++;
    return fails ? throw StateError('no answer') : tasks ??= _tasks;
  }

  WaitItem _wait(String id, WaitKind kind, String from, int inbox, DateTime at, String title, {String body = '', String? action, String? ref, WaitState state = WaitState.open}) => WaitItem(
    id: id, kind: kind, from: from, askId: kind == WaitKind.go ? 'inbox:$inbox' : id, inboxId: inbox, ref: ref, action: action, time: '', createdAt: at, kicker: '', headline: title, body: body, state: state,
    options: kind == WaitKind.go ? const [AskOption(id: 'go', label: 'GO', primary: true)] : [AskOption(id: 'a', label: t('כן', 'Yes')), AskOption(id: 'b', label: t('לא', 'No'))],
  );

  late final CompanyData _company = CompanyData(
    ownerLanguage: language,
    managerId: 'mika',
    teams: {
      'management': Team(id: 'management', name: t('הנהלה', 'Management'), symbol: 'explore', leadId: 'mika'),
      'orchard': const Team(id: 'orchard', name: 'Orchard', symbol: 'local_shipping', leadId: 'gal'),
      'field': Team(id: 'field', name: t('יומן שטח', 'Field log'), symbol: 'smart_toy', leadId: 'tamar'),
      'reader': Team(id: 'reader', name: t('קורא', 'Reader'), symbol: '', leadId: 'oren'),
    },
    identities: {
      'mika': Identity(id: 'mika', name: t('מיקה', 'Mika'), title: t('המנהלת הראשית', 'Main manager'), teamId: 'management', gender: Gender.f),
      'gal': Identity(id: 'gal', name: t('גל', 'Gal'), title: t('מנהל הפרויקט', 'Project manager'), teamId: 'orchard', project: 'orchard'),
      'tamar': Identity(id: 'tamar', name: t('תמר', 'Tamar'), title: t('מנהלת הפרויקט', 'Project manager'), teamId: 'field', project: 'field', gender: Gender.f),
      'oren': Identity(id: 'oren', name: t('אורן', 'Oren'), title: t('מנהל הפרויקט', 'Project manager'), teamId: 'reader', project: 'reader'),
      'w1': Identity(id: 'w1', name: t('נטע', 'Neta'), title: t('מפתחת', 'Developer'), teamId: 'w1', project: 'orchard', temp: true, gender: Gender.f),
      'w2': Identity(id: 'w2', name: t('עומר', 'Omer'), title: t('מפתח', 'Developer'), teamId: 'w2', project: 'field', temp: true),
      'w3': Identity(id: 'w3', name: t('שקד', 'Shaked'), title: t('מפתחת', 'Developer'), teamId: 'w3', project: 'field', temp: true, gender: Gender.f),
    },
    presence: {
      'w1': const Presence(status: WorkerStatus.working),
      'w2': Presence(status: quiet ? WorkerStatus.working : WorkerStatus.stuck, stuckSince: _at(13, 10)),
      'w3': const Presence(status: WorkerStatus.working),
    },
    projects: [
      const ProjectInfo(id: 'orchard', name: 'Orchard', active: true),
      ProjectInfo(id: 'field', name: t('יומן שטח', 'Field log'), active: true),
      ProjectInfo(id: 'reader', name: t('קורא', 'Reader'), active: true),
    ],
    waiting: quiet
        ? []
        : [
            _wait('go', WaitKind.go, 'gal', 1, _at(13, 40), t('תזכורת שקטה בבוקר', 'A quiet morning reminder'), action: 'release'),
            _wait('ask', WaitKind.blockingAsk, 'tamar', 2, _at(13, 5), t('לחפש גם ברשומות ישנות?', 'Search old entries too?')),
            _wait('later', WaitKind.softAsk, 'oren', 3, _at(10, 15), t('איזה גופן לקריאה בלילה?', 'Which font for reading at night?'), state: WaitState.notNow),
          ],
    openTasks: [
      OpenTask(id: 1, title: t('ייצוא לקובץ', 'Export to a file'), project: 'orchard', worker: 'w1', state: OpenTaskState.running, since: _at(12, 40)),
      if (!quiet) OpenTask(id: 2, title: t('חיפוש ביומן', 'Search in the log'), project: 'field', worker: 'tamar', state: OpenTaskState.waitingForYou, since: _at(13, 5)),
      OpenTask(id: 3, title: t('כניסה עם מספר טלפון', 'Sign in with a phone number'), project: 'field', worker: 'w2', state: OpenTaskState.running, since: _at(11, 0)),
      OpenTask(id: 4, title: t('טעינה מהירה יותר', 'Faster loading'), project: 'field', worker: 'w3', state: OpenTaskState.running, since: _at(13, 50)),
      OpenTask(id: 5, title: t('מצב כהה', 'Dark mode'), project: 'orchard', state: OpenTaskState.queued, position: 1),
      if (!quiet) OpenTask(id: 6, title: t('סנכרון בין מכשירים', 'Sync between devices'), project: 'reader', state: OpenTaskState.blocked, since: _at(9, 0)),
    ],
    tickets: [
      for (final (id, he, en, project, at) in [
        (12, 'תיקון שורות כפולות', 'Duplicate rows are fixed', 'orchard', _at(9, 20)),
        (13, 'גיבוי כל לילה', 'A backup every night', 'field', _at(8, 5)),
        (15, 'תאריך בעברית', 'Dates in his language', 'field', _at(17, 0, day: 19)),
      ])
        Ticket(number: 't$id', title: t(he, en), project: project, projectName: project, group: TicketGroup.working, assignee: '', status: WorkerStatus.done, doneAt: at),
    ],
    conversations: [ConversationSummary(identityId: 'mika', lastLine: '', time: '09:12', pinned: true, unread: 2)],
    chats: {for (final id in ['mika', 'gal', 'tamar', 'oren', 'w2']) id: Conversation(identityId: id, items: [])},
    decisions: const [], digest: const [], digestSince: '', activity: const [], ticketDetails: const {}, boardSubtitle: '', orgTeams: const [], orgSubtitle: '', capacity: const [],
    automations: [],
  );

  @override
  CompanyData get data => _company;

  late final List<TaskProgress> _tasks = [
    TaskProgress(id: 1, title: t('ייצוא לקובץ', 'Export to a file'), project: 'orchard', worker: 'w1', stage: TaskStage.review, state: 'running', prs: const [TaskPr(url: 'https://example.com/o/r/pull/84', review: 'approved', ci: 'pending')]),
    TaskProgress(id: 3, title: t('כניסה עם מספר טלפון', 'Sign in with a phone number'), project: 'field', worker: 'w2', stage: TaskStage.development, state: 'running'),
    TaskProgress(id: 4, title: t('טעינה מהירה יותר', 'Faster loading'), project: 'field', worker: 'w3', stage: TaskStage.development, state: 'running'),
    if (!quiet) ...[
      TaskProgress(id: 20, title: t('תמונות ביומן', 'Photos in the log'), project: 'field', stage: TaskStage.approval, state: 'done', outcome: 'completed', awaiting: 'check', awaitingAt: _at(12, 0)),
      TaskProgress(id: 21, title: t('הדפסת רשימה', 'Print a list'), project: 'orchard', stage: TaskStage.approval, state: 'done', outcome: 'completed', awaiting: 'deploy', awaitingAt: _at(9, 0, day: 10), releaseStuck: true),
      TaskProgress(id: 22, title: t('סינון לפי תאריך', 'Filter by date'), project: 'orchard', stage: TaskStage.approval, state: 'done', outcome: 'completed', awaiting: 'deploy', awaitingAt: _at(10, 0)),
      TaskProgress(id: 23, title: t('בוטלה', 'Cancelled one'), project: 'orchard', stage: TaskStage.approval, state: 'closed', outcome: 'cancelled', awaiting: 'deploy', awaitingAt: _at(10, 0)),
      TaskProgress(id: 30, title: t('שיתוף רשימה', 'Share a list'), project: 'orchard', openedBy: 'gal', stage: TaskStage.proposal, state: 'proposal'),
    ],
  ];
}

void _switch(CompanyData d, String key, {bool on = true}) {
  d.automations.removeWhere((a) => a.key == key);
  d.automations.add(Automation(key: key, team: '', sentence: key, meta: '', enabled: on));
}

const _phone = Size(390, 844), _desktop = Size(1440, 1000);

Future<(AppStore, _Company)> _open(WidgetTester tester, {String language = 'he', bool dark = false, Size size = _phone, double scale = 1, bool quiet = false, List<String> also = const [], void Function(_Company)? prepare}) async {
  final backend = _Company(language, quiet: quiet);
  for (final key in [CompanyData.kNewDesign, ...also]) {
    _switch(backend.data, key);
  }
  prepare?.call(backend);
  final store = await productApp(tester, language: language, dark: dark, size: size, scale: scale, backend: backend);
  NavScope.read(tester.element(find.byType(ProductShell))).go(AppTab.tasks);
  await tester.pumpAndSettle();
  return (store, backend);
}

AppLocalizations _l(WidgetTester tester) => AppLocalizations.of(tester.element(find.byType(ProductShell)));
Finder _in(Finder f) => find.descendant(of: find.byType(TasksHome), matching: f);
Finder _section(String title) => _in(find.byWidgetPredicate((w) => w is KitSection && w.title == title));
Finder _inSection(String title, String text) => find.descendant(of: _section(title), matching: findShown(text));
Finder _task(int id) => _in(find.byKey(ValueKey('task-$id')));
String _lines(WidgetTester tester, Finder f) => tester.widgetList<RichText>(find.descendant(of: f, matching: find.byType(RichText))).map((r) => r.text.toPlainText()).join('\n').replaceAll(RegExp('[\u2066-\u2069]'), '');

void main() {
  for (final (size, name) in [(_phone, 'phone'), (_desktop, 'desktop')]) {
    testWidgets('the switch: off is today\'s page, and off again brings it back: $name', (tester) async {
      final (store, _) = await _open(tester, size: size);
      expect(find.byType(TasksHome), findsOneWidget);
      expect(find.byType(ProductTasks), findsNothing);
      _switch(store.data!, CompanyData.kNewDesign, on: false);
      store.touch();
      await tester.pumpAndSettle();
      expect(find.byType(TasksHome), findsNothing);
      expect(find.byType(ProductTasks), findsOneWidget);
      expect(store.taskBoard, isFalse, reason: 'the new page\'s view is its own');
      expect(tester.takeException(), isNull);
    });
  }

  group('the list', () {
    testWidgets('what waits for him is first, then what he put off, what is stuck, and the rest', (tester) async {
      await _open(tester, size: const Size(390, 2400));
      final l = _l(tester);
      final order = [l.needsYou, l.tasksPutOff, l.stuck, l.homeInProgressTitle, l.progressDetailQueued, l.tasksUndecided, l.progressReleasing, l.progressProposals, l.homeFinishedToday];
      expect(tester.widgetList<KitSection>(_in(find.byType(KitSection))).map((s) => s.title), order);
      final tops = [for (final s in order) tester.getTopLeft(_section(s)).dy];
      expect(tops, [...tops]..sort());
    });

    testWidgets('all that waits is there: a release, a question, a finished task to check, one he put off, and a stuck release', (tester) async {
      await _open(tester, size: const Size(390, 2400));
      final l = _l(tester);
      expect(tester.widget<KitSection>(_section(l.needsYou)).count, 3);
      expect(_inSection(l.needsYou, 'תזכורת שקטה בבוקר'), findsOneWidget);
      expect(_inSection(l.needsYou, 'חיפוש ביומן'), findsOneWidget);
      expect(_inSection(l.needsYou, 'לחפש גם ברשומות ישנות?'), findsOneWidget);
      expect(_inSection(l.needsYou, 'תמונות ביומן'), findsOneWidget);
      expect(_inSection(l.tasksPutOff, 'איזה גופן לקריאה בלילה?'), findsOneWidget);
      expect(_inSection(l.stuck, 'הדפסת רשימה'), findsOneWidget);
      expect(_inSection(l.stuck, 'נכנסה לקוד, ומחכה לשחרור יותר משבוע'), findsOneWidget);
      expect(_inSection(l.progressReleasing, 'סינון לפי תאריך'), findsOneWidget);
      expect(findShown('בוטלה'), findsNothing);
    });

    testWidgets('a task in line or waiting for a decision is not in progress, and nothing is said twice', (tester) async {
      await _open(tester, size: const Size(390, 2400));
      final l = _l(tester);
      expect(tester.widget<KitSection>(_section(l.homeInProgressTitle)).count, 2);
      expect(_lines(tester, _task(1)), contains('Orchard · נטע · בסקירה · PR #84'));
      expect(_lines(tester, _task(1)), contains('הבדיקות רצות'));
      expect(_lines(tester, _task(5)), contains('Orchard · ראשונה בתור'));
      expect(_inSection(l.tasksUndecided, 'סנכרון בין מכשירים'), findsOneWidget);
      for (final title in ['תזכורת שקטה בבוקר', 'חיפוש ביומן', 'כניסה עם מספר טלפון', 'הדפסת רשימה']) {
        expect(_in(findShown(title)), findsOneWidget, reason: title);
      }
    });

    testWidgets('a step hq did not send is not made up', (tester) async {
      await _open(tester, size: const Size(390, 2400), prepare: (b) => b.tasks = []);
      final l = _l(tester);
      expect(_lines(tester, _task(1)), endsWith('\nייצוא לקובץ\nOrchard · נטע · מאז 12:40'));
      expect(_in(find.textContaining(l.progressReview, findRichText: true)), findsNothing);
    });

    testWidgets('hq\'s own card about a finished task and the task are one row', (tester) async {
      await _open(tester, size: const Size(390, 2400), prepare: (b) => b.data.waiting.add(b._wait('check', WaitKind.awaiting, 'w3', 9, _at(12, 0), 'תמונות ביומן', ref: 'task-20')));
      expect(tester.widget<KitSection>(_section(_l(tester).needsYou)).count, 3);
      expect(_in(findShown('תמונות ביומן')), findsOneWidget);
    });

    for (final state in [WaitState.open, WaitState.notNow]) {
      testWidgets('a request hides the task it is about, not the others of who asked: ${state.name}', (tester) async {
        await _open(tester, size: const Size(390, 2400), prepare: (b) {
          b.data.waiting
            ..removeWhere((w) => w.from == 'tamar')
            ..add(b._wait('ask', WaitKind.blockingAsk, 'tamar', 2, _at(13, 5), 'לחפש גם ברשומות ישנות?', state: state));
          b.data.openTasks.add(OpenTask(id: 7, title: 'גיבוי תמונות', project: 'field', worker: 'tamar', state: OpenTaskState.waitingForYou, since: _at(13, 5)));
        });
        expect(_task(7), findsOneWidget);
        expect(_task(2), findsNothing);
        expect(_in(findShown('חיפוש ביומן')), findsOneWidget);
      });
    }

    testWidgets('a request that names a finished task leaves the next task of the same worker on the page', (tester) async {
      await _open(tester, size: const Size(390, 2400), prepare: (b) {
        b.data.waiting.add(b._wait('check', WaitKind.awaiting, 'w3', 9, _at(12, 0), 'תמונות ביומן', ref: 'task-20'));
        final i = b.data.openTasks.indexWhere((t) => t.id == 4);
        b.data.openTasks[i] = OpenTask(id: 4, title: 'טעינה מהירה יותר', project: 'field', worker: 'w3', state: OpenTaskState.waitingForYou, since: _at(13, 50));
      });
      expect(_task(4), findsOneWidget);
    });

    testWidgets('a task in line, waiting for a decision or suggested is not said again under its request', (tester) async {
      await _open(tester, size: const Size(390, 2400), prepare: (b) {
        b._tasks.add(TaskProgress(id: 6, title: 'סנכרון בין מכשירים', project: 'reader', state: 'parked'));
        for (final (i, id) in [5, 6, 30].indexed) {
          b.data.waiting.add(b._wait('about$id', WaitKind.softAsk, 'gal', 40 + i, _at(11, i), 'שאלה $id', ref: 'task-$id'));
        }
        b._tasks.add(TaskProgress(id: 5, title: 'מצב כהה', project: 'orchard', state: 'open'));
      });
      for (final id in [5, 6, 30]) {
        expect(_task(id), findsNothing, reason: '$id');
        expect(_in(find.byKey(ValueKey('wait-about$id'))), findsOneWidget);
      }
    });

    testWidgets('coming back from a page, and an answered request, read the tasks again at once', (tester) async {
      final (store, backend) = await _open(tester, size: const Size(390, 2400));
      await tester.tap(_task(20));
      await tester.pumpAndSettle();
      backend.tasks = [for (final t in backend._tasks) if (t.id != 20) t];
      Navigator.of(tester.element(find.byType(ProductTaskScreen))).pop();
      await tester.pumpAndSettle();
      expect(_task(20), findsNothing);

      backend.tasks = [for (final t in backend._tasks) if (t.id != 20 && t.id != 22) t];
      store.data!.waiting.removeWhere((w) => w.id == 'ask');
      store.touch();
      await tester.pumpAndSettle();
      expect(_task(22), findsNothing);
    });

    testWidgets('in the background nothing is read, and coming back reads at once', (tester) async {
      final (_, backend) = await _open(tester);
      addTearDown(() => tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed));
      for (final s in [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.paused]) {
        tester.binding.handleAppLifecycleStateChanged(s);
      }
      final before = backend.reads;
      await tester.pump(const Duration(minutes: 5));
      expect(backend.reads, before);
      for (final s in [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
        tester.binding.handleAppLifecycleStateChanged(s);
      }
      await tester.pump();
      expect(backend.reads, before + 1);
      await tester.pump(const Duration(seconds: 31));
      expect(backend.reads, before + 2);
    });

    testWidgets('a release opens its approval, a question its conversation, a task its page', (tester) async {
      final (store, _) = await _open(tester, size: const Size(390, 2400));
      await tester.tap(_in(find.byKey(const ValueKey('wait-go'))));
      await tester.pumpAndSettle();
      expect(find.byType(ApprovalSheet), findsOneWidget);
      Navigator.of(tester.element(find.byType(ApprovalSheet))).pop();
      await tester.pumpAndSettle();
      await tester.tap(_task(22));
      await tester.pumpAndSettle();
      expect(find.byType(ProductTaskScreen), findsOneWidget);
      expect(store.selectedTask, 22);
      Navigator.of(tester.element(find.byType(ProductTaskScreen))).pop();
      await tester.pumpAndSettle();
      await tester.tap(_in(find.byKey(const ValueKey('wait-later'))));
      await tester.pumpAndSettle();
      expect(tester.widget<ChatScreen>(find.byType(ChatScreen)).identityId, 'oren');
    });

    testWidgets('a proposal starts once, however many times it is pressed', (tester) async {
      final (_, backend) = await _open(tester, size: const Size(390, 2400));
      final start = find.byKey(const Key('start-30'));
      await tester.tap(start);
      await tester.pump();
      await tester.tap(start, warnIfMissed: false);
      await tester.pump();
      expect(backend.started, [30]);
      backend.reply!.complete(const CommandResult.fail('no'));
      await tester.pumpAndSettle();
      expect(find.text(_l(tester).progressStartFailed), findsOneWidget);
      expect(tester.widget<KitButton>(start).onTap, isNotNull);
    });

    testWidgets('a long group shows a few and opens the rest in place', (tester) async {
      await _open(tester, size: const Size(390, 3200), prepare: (b) => b.data.openTasks = [for (var i = 0; i < 12; i++) OpenTask(id: 50 + i, title: 'Queued $i', project: 'orchard', state: OpenTaskState.queued, position: i + 1)]);
      expect(_task(54), findsOneWidget);
      expect(_task(55), findsNothing);
      await tester.tap(find.text(_l(tester).progressMore(7)));
      await tester.pumpAndSettle();
      expect(_task(61), findsOneWidget);
    });

    testWidgets('nothing waits: it says so, and only once the tasks were read', (tester) async {
      final (_, backend) = await _open(tester, quiet: true);
      final l = _l(tester);
      expect(findShown(l.homeCalm), findsOneWidget);
      expect(_section(l.needsYou), findsNothing);
      backend.fails = true;
      await tester.pump(const Duration(seconds: 31));
      await tester.pumpAndSettle();
      expect(findShown(l.progressLoadFailed), findsOneWidget);
      expect(findShown(l.homeCalm), findsNothing);
      backend.fails = false;
      await tester.tap(find.text(l.progressRefresh));
      await tester.pumpAndSettle();
      expect(findShown(l.homeCalm), findsOneWidget);
    });

    testWidgets('a new task is a message to the project\'s lead', (tester) async {
      final (store, _) = await _open(tester);
      final l = _l(tester);
      await tester.tap(find.bySemanticsLabel(l.progressNewTask));
      await tester.pumpAndSettle();
      await tester.tap(find.descendant(of: find.byType(BottomSheet), matching: findShown('קורא')));
      await tester.pumpAndSettle();
      expect(tester.widget<ChatScreen>(find.byType(ChatScreen)).identityId, 'oren');
      expect(store.data!.chats['oren']!.draft, l.progressDraft);
    });

    testWidgets('what finished this week opens from today\'s', (tester) async {
      await _open(tester, size: const Size(390, 2400));
      final l = _l(tester);
      expect(_inSection(l.homeFinishedToday, 'תאריך בעברית'), findsNothing);
      await tester.tap(_inSection(l.homeFinishedToday, '${l.homeFinishedToday}  2'));
      await tester.pumpAndSettle();
      expect(findShown('תאריך בעברית'), findsOneWidget);
    });
  });

  group('the filter', () {
    testWidgets('is the home\'s, and keeps one project in every group', (tester) async {
      final (store, _) = await _open(tester, size: const Size(390, 2400));
      final l = _l(tester);
      await tester.tap(find.byKey(const ValueKey('filter:orchard')));
      await tester.pumpAndSettle();
      expect(store.taskProject, 'orchard');
      expect(tester.widget<KitSection>(_section(l.needsYou)).count, 1);
      expect(_section(l.tasksPutOff), findsNothing);
      expect(_section(l.tasksUndecided), findsNothing);
      expect(_task(3), findsNothing);
      expect(_lines(tester, _task(5)), isNot(contains('Orchard')), reason: 'the filter already says it');
      expect(findShown('מחכה לך גם בפרויקט יומן שטח: חיפוש ביומן'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey(AppTab.status)));
      await tester.pumpAndSettle();
      expect(tester.widget<KitChip>(find.byKey(const ValueKey('filter:orchard'))).on, isTrue);
    });
  });

  group('the board', () {
    testWidgets('four columns from what hq knows, what waits above them, and the list a tap away', (tester) async {
      final (store, _) = await _open(tester, size: _desktop);
      final l = _l(tester);
      final columns = [l.progressDetailQueued, KitStage.development.label(l), KitStage.review.label(l), l.progressReleasing];
      final at = [for (final c in columns) tester.getTopRight(_section(c))];
      expect({for (final p in at) p.dy}, hasLength(1));
      expect([for (final p in at) p.dx], [for (final p in at) p.dx]..sort((a, b) => b.compareTo(a)));
      expect(tester.getTopLeft(_section(l.needsYou)).dy, lessThan(at.first.dy));
      expect(_inSection(columns[1], 'כניסה עם מספר טלפון'), findsOneWidget);
      expect(_inSection(columns[2], 'ייצוא לקובץ'), findsOneWidget);
      expect(_inSection(columns[3], 'הדפסת רשימה'), findsOneWidget);
      expect(_inSection(l.tasksPutOff, 'איזה גופן לקריאה בלילה?'), findsOneWidget);
      expect(tester.widgetList<KitButton>(_in(find.byType(KitButton))).where((b) => b.kind == KitButtonKind.primary).map((b) => b.label), [l.homeCheckRelease]);
      await tester.tap(find.bySemanticsLabel(l.tasksShowList));
      await tester.pumpAndSettle();
      expect(store.tasksAsList, isTrue);
      expect(_section(columns[1]), findsNothing);
      expect(_section(l.homeInProgressTitle), findsOneWidget);
      await tester.tap(find.bySemanticsLabel(l.tasksShowBoard));
      await tester.pumpAndSettle();
      expect(_section(columns[1]), findsOneWidget);
    });
  });

  testWidgets('names only for managers holds here too', (tester) async {
    await _open(tester, size: const Size(390, 2400), also: [CompanyData.kNamesManagersOnly]);
    expect(_in(find.textContaining('נטע', findRichText: true)), findsNothing);
    expect(_lines(tester, _task(1)), contains('Orchard · בסקירה · PR #84'));
  });

  testWidgets('fits a narrow phone with text twice the size, and everything he taps is 48', (tester) async {
    for (final language in ['he', 'en']) {
      await _open(tester, language: language, size: const Size(342, 6000), scale: 2);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    }
    for (final size in [const Size(390, 2400), const Size(1440, 1400), const Size(900, 1600)]) {
      await _open(tester, size: size);
      expect(tester.takeException(), isNull);
      await expectLater(tester, meetsGuideline(androidTapTargetGuideline));
      await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
      await tester.pumpWidget(const SizedBox.shrink());
    }
  });

  group('as in the design', () {
    for (final (language, dark) in [('he', false), ('he', true), ('en', false), ('en', true)]) {
      final name = '$language${dark ? '_dark' : ''}';
      testWidgets('phone and desktop: $name', (tester) async {
        for (final (size, form) in [(_phone, 'phone'), (_desktop, 'board')]) {
          await _open(tester, language: language, dark: dark, size: size, also: [CompanyData.kWorkspaceTerm]);
          await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/workspace/tasks_${form}_$name.png'));
          await tester.pumpWidget(const SizedBox.shrink());
        }
      });
    }

    testWidgets('the whole page, the list on a desktop, filtered, and with nothing that waits', (tester) async {
      Future<void> shot(String name) => expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/workspace/tasks_$name.png'));
      await _open(tester, size: const Size(390, 2000), also: [CompanyData.kWorkspaceTerm]);
      await shot('phone_whole');
      await tester.tap(find.byKey(const ValueKey('filter:orchard')));
      await tester.pumpAndSettle();
      await shot('phone_filtered');
      await tester.pumpWidget(const SizedBox.shrink());
      await _open(tester, quiet: true, also: [CompanyData.kWorkspaceTerm]);
      await shot('phone_quiet');
      await tester.pumpWidget(const SizedBox.shrink());
      final (store, _) = await _open(tester, size: _desktop, also: [CompanyData.kWorkspaceTerm]);
      store.tasksAsList = true;
      store.touch();
      await tester.pumpAndSettle();
      await shot('desktop_list');
    });
  });
}
