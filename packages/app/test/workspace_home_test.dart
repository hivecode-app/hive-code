// The new design's switch in both states: off is today's app, on is the new way around and the new home. And the
// home itself: what waits for him first, the filter by project, answers in place. Pictures in Hebrew and English,
// light and dark, phone and desktop.
import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/l10n/app_localizations.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/model/task_progress.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/home/wait_item_screen.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:agent_company/ui/nav.dart';
import 'package:agent_company/ui/product/approval.dart';
import 'package:agent_company/ui/product/chats.dart';
import 'package:agent_company/ui/product/settings.dart';
import 'package:agent_company/ui/product/shell.dart';
import 'package:agent_company/ui/product/team.dart';
import 'package:agent_company/ui/projects/project_screen.dart';
import 'package:agent_company/ui/tasks/task_screen.dart';
import 'package:agent_company/ui/tasks/tasks_screen.dart';
import 'package:agent_company/ui/workspace/workspace_home.dart';
import 'package:agent_company/ui/workspace/workspace_nav.dart';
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
  final went = <String>[];
  String t(String he, String en) => language == 'he' ? he : en;

  @override
  Future<CommandResult> answerAsk(String askId, AskOption option, {String? from}) async {
    went.add('$askId:${option.id}');
    data.waiting.firstWhere((w) => w.askId == askId).state = WaitState.answered;
    notifyListeners();
    return const CommandResult.ok();
  }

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
            WaitItem(id: 'go', kind: WaitKind.go, from: 'gal', askId: 'inbox:1', inboxId: 1, action: 'release', time: '13:40', createdAt: _at(13, 40), kicker: '', headline: t('תזכורת שקטה בבוקר', 'A quiet morning reminder'), body: t('עבר סקירה ובדיקה. נשאר רק האישור לשחרור.', 'Reviewed and tested. Only your approval is left.'), options: const [AskOption(id: 'go', label: 'GO', primary: true)]),
            WaitItem(id: 'ask', kind: WaitKind.blockingAsk, from: 'tamar', askId: 'ask-1', inboxId: 2, time: '13:05', createdAt: _at(13, 5), kicker: '', headline: t('לחפש גם ברשומות ישנות?', 'Search old entries too?'), body: t('ההמלצה: כן. **לא תמיד זוכרים** מה נשמר ומתי.', 'Recommended: yes. **It is hard to remember** what was saved and when.'), options: [AskOption(id: 'a', label: t('כן, גם בישנות', 'Yes, old ones too')), AskOption(id: 'b', label: t('רק בחדשות', 'Only new ones'))]),
          ],
    openTasks: [
      OpenTask(id: 1, title: t('ייצוא לקובץ', 'Export to a file'), project: 'orchard', worker: 'w1', state: OpenTaskState.running, since: _at(12, 40)),
      if (!quiet) OpenTask(id: 2, title: t('חיפוש ביומן', 'Search in the log'), project: 'field', worker: 'tamar', state: OpenTaskState.waitingForYou, since: _at(13, 5)),
      OpenTask(id: 3, title: t('כניסה עם מספר טלפון', 'Sign in with a phone number'), project: 'field', worker: 'w2', state: OpenTaskState.running, since: _at(11, 0)),
      OpenTask(id: 4, title: t('טעינה מהירה יותר', 'Faster loading'), project: 'field', worker: 'w3', state: OpenTaskState.running, since: _at(13, 50)),
      OpenTask(id: 5, title: t('מצב כהה', 'Dark mode'), project: 'orchard', state: OpenTaskState.queued, position: 1),
    ],
    tickets: [
      for (final (id, he, en, project, at) in [
        (11, 'התראה כשמשימה נתקעת', 'An alert when a task gets stuck', 'reader', _at(11, 45)),
        (12, 'תיקון שורות כפולות', 'Duplicate rows are fixed', 'orchard', _at(9, 20)),
        (13, 'גיבוי כל לילה', 'A backup every night', 'field', _at(8, 5)),
        (14, 'תאריך בעברית', 'Dates in his language', 'field', _at(7, 30)),
        (15, 'של אתמול', 'From yesterday', 'field', _at(17, 0, day: 19)),
      ])
        Ticket(number: 't$id', title: t(he, en), project: project, projectName: project, group: TicketGroup.working, assignee: '', status: WorkerStatus.done, doneAt: at),
    ],
    conversations: [ConversationSummary(identityId: 'mika', lastLine: t('בוקר טוב', 'Good morning'), time: '09:12', pinned: true, unread: 2)],
    chats: {for (final id in ['mika', 'gal', 'tamar', 'w2']) id: Conversation(identityId: id, items: [])},
    decisions: const [], digest: const [], digestSince: '', activity: const [], ticketDetails: const {}, boardSubtitle: '', orgTeams: const [], orgSubtitle: '', capacity: const [],
    automations: [],
  );

  @override
  CompanyData get data => _company;

  @override
  Future<List<TaskProgress>> taskProgress() async => [
    TaskProgress(id: 1, title: t('ייצוא לקובץ', 'Export to a file'), project: 'orchard', worker: 'w1', stage: TaskStage.review, state: 'running'),
    TaskProgress(id: 9, title: t('תזכורת בבוקר', 'Morning reminder'), project: 'orchard', worker: 'gal', stage: TaskStage.approval, state: 'running', requests: const [TaskRequest(id: 1, kind: 'go', title: '')]),
  ];
}

void _switch(CompanyData d, String key, {bool on = true}) {
  d.automations.removeWhere((a) => a.key == key);
  d.automations.add(Automation(key: key, team: '', sentence: key, meta: '', enabled: on));
}

const _phone = Size(390, 844), _desktop = Size(1280, 960);

Future<(AppStore, _Company)> _open(WidgetTester tester, {String language = 'he', bool dark = false, Size size = _phone, double scale = 1, bool quiet = false, bool home = true, List<String> also = const []}) async {
  final backend = _Company(language, quiet: quiet);
  for (final key in [CompanyData.kNewDesign, ...also]) {
    _switch(backend.data, key);
  }
  final store = await productApp(tester, language: language, dark: dark, size: size, scale: scale, backend: backend);
  if (home) {
    NavScope.read(tester.element(find.byType(ProductChats))).go(AppTab.status);
    await tester.pumpAndSettle();
  }
  return (store, backend);
}

AppLocalizations _l(WidgetTester tester) => AppLocalizations.of(tester.element(find.byType(ProductShell)));
Finder _inHome(Finder f) => find.descendant(of: find.byType(WorkspaceHome), matching: f);
Finder _card(String text) => find.ancestor(of: findShown(text), matching: find.byType(KitNeedsYou));

void main() {
  group('the switch', () {
    test('is off in an hq without it, and once turned off', () {
      final d = _Company('he').data;
      expect(d.switchOn(CompanyData.kNewDesign), isFalse);
      _switch(d, CompanyData.kNewDesign, on: false);
      expect(d.switchOn(CompanyData.kNewDesign), isFalse);
    });

    for (final (size, name) in [(_phone, 'phone'), (_desktop, 'desktop')]) {
      testWidgets('off is today\'s app, on is the new one, and off again brings today\'s back: $name', (tester) async {
        final backend = FakeBackend(simulate: false, now: kDemoNow);
        final store = await productApp(tester, language: 'he', size: size, backend: backend);
        final nav = NavScope.read(tester.element(find.byType(ProductChats)));
        void old() {
          expect(find.byType(WorkspaceBar), findsNothing);
          expect(find.byType(WorkspaceRail), findsNothing);
          expect(find.byType(WorkspaceHome), findsNothing);
          expect(find.byType(NavigationBar), size == _phone ? findsOneWidget : findsNothing);
          expect(find.byType(ProductTeam), findsOneWidget);
        }

        nav.go(AppTab.status);
        await tester.pumpAndSettle();
        old();
        _switch(store.data!, CompanyData.kNewDesign);
        store.touch();
        await tester.pumpAndSettle();
        expect(find.byType(NavigationBar), findsNothing);
        expect(find.byType(size == _phone ? WorkspaceBar : WorkspaceRail), findsOneWidget);
        expect(find.byType(WorkspaceHome), findsOneWidget);
        expect(find.byType(ProductTeam), findsNothing);
        _switch(store.data!, CompanyData.kNewDesign, on: false);
        store.touch();
        await tester.pumpAndSettle();
        old();
        expect(tester.takeException(), isNull);
      });
    }

    testWidgets('on, the screens not built yet open as they are today', (tester) async {
      await _open(tester);
      final l = _l(tester), bar = find.byType(WorkspaceBar);
      await tester.tap(find.descendant(of: bar, matching: find.text(l.tasks)));
      await tester.pumpAndSettle();
      expect(find.byType(ProductTasks), findsOneWidget);
      await tester.tap(find.descendant(of: bar, matching: find.text(l.navChats)));
      await tester.pumpAndSettle();
      expect(find.byType(ProductChats), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey(AppTab.status)));
      await tester.pumpAndSettle();
      await tester.tap(find.bySemanticsLabel(l.settings));
      await tester.pumpAndSettle();
      expect(find.byType(ProductSettings), findsOneWidget);
      Navigator.of(tester.element(find.byType(ProductSettings))).pop();
      await tester.pumpAndSettle();
      await tester.ensureVisible(_inHome(find.text(l.team)));
      await tester.tap(_inHome(find.text(l.team)));
      await tester.pumpAndSettle();
      expect(find.byType(ProductTeam), findsOneWidget);
    });
  });

  group('the way around', () {
    testWidgets('three places and the manager; what waits for him is counted on the home', (tester) async {
      await _open(tester);
      final bar = find.byType(WorkspaceBar);
      expect(find.descendant(of: bar, matching: find.text('שיחות')), findsOneWidget);
      expect(find.descendant(of: bar, matching: find.text('משימות')), findsOneWidget);
      expect(find.descendant(of: bar, matching: find.text('החברה')), findsOneWidget);
      expect(tester.widget<KitCount>(find.descendant(of: find.byKey(const ValueKey(AppTab.status)), matching: find.byType(KitCount))).count, 2);
      expect(find.bySemanticsLabel(RegExp('2 הודעות שלא נקראו')), findsOneWidget);
      await tester.tap(find.descendant(of: bar, matching: find.text('למיקה')));
      await tester.pumpAndSettle();
      expect(tester.widget<ChatScreen>(find.byType(ChatScreen)).identityId, 'mika');
    });

    testWidgets('the home goes by the word the workspace switch chose', (tester) async {
      await _open(tester, also: [CompanyData.kWorkspaceTerm]);
      expect(find.text('מרחב העבודה'), findsNWidgets(2));
      expect(find.text('החברה'), findsNothing);
    });

    testWidgets('filtered by a project, he talks to its manager; back goes to the chats', (tester) async {
      await _open(tester);
      await tester.tap(find.byKey(const ValueKey('filter:field')));
      await tester.pumpAndSettle();
      expect(find.descendant(of: find.byType(WorkspaceBar), matching: find.text('לתמר')), findsOneWidget);
      expect(await tester.binding.handlePopRoute(), isTrue);
      await tester.pumpAndSettle();
      expect(find.byType(ProductChats), findsOneWidget);
    });

    for (final size in [_phone, _desktop]) {
      testWidgets('filtered on the tasks screen, the talk button follows at once: ${size.width.round()}', (tester) async {
        await _open(tester, size: size);
        final nav = find.byType(size == _phone ? WorkspaceBar : WorkspaceRail);
        await tester.tap(find.byKey(const ValueKey(AppTab.tasks)));
        await tester.pumpAndSettle();
        expect(find.descendant(of: nav, matching: find.text('למיקה')), findsOneWidget);
        await tester.tap(find.byKey(const Key('task-project')).first);
        await tester.pumpAndSettle();
        await tester.tap(find.widgetWithText(PopupMenuItem<String>, 'יומן שטח'));
        await tester.pumpAndSettle();
        expect(find.descendant(of: nav, matching: find.text('לתמר')), findsOneWidget);
      });
    }

    testWidgets('on a desktop the talk button opens the chat beside the list', (tester) async {
      await _open(tester, size: _desktop);
      await tester.tap(find.descendant(of: find.byType(WorkspaceRail), matching: find.text('למיקה')));
      await tester.pumpAndSettle();
      expect(tester.widget<ChatScreen>(find.byType(ChatScreen)).embedded, isTrue);
      expect(find.byType(WorkspaceRail), findsOneWidget);
    });
  });

  group('the home', () {
    testWidgets('what waits for him is first, with one yellow button; then stuck, then the projects', (tester) async {
      await _open(tester);
      final l = _l(tester);
      double y(String s) => tester.getTopLeft(_inHome(findShown(s)).first).dy;
      expect(y(l.needsYou), lessThan(y('${l.stuck}  1')));
      expect(y('${l.stuck}  1'), lessThan(y('${l.projects}  3')));
      expect(tester.widgetList<KitButton>(find.byType(KitButton)).where((b) => b.kind == KitButtonKind.primary).map((b) => b.label), [l.homeCheckRelease]);
      // The task's name is the title and the request is under it, as plain words.
      expect(find.descendant(of: _card('חיפוש ביומן'), matching: findShown('לחפש גם ברשומות ישנות?')), findsOneWidget);
      expect(findShown('לא תמיד זוכרים מה נשמר ומתי.'), findsOneWidget);
      expect(findShown('3 משימות בתהליך'), findsNothing);
      expect(findShown('4 משימות בתהליך ב-2 פרויקטים'), findsOneWidget);
    });

    testWidgets('the filter keeps one project, says what waits in another, and is shared with the tasks', (tester) async {
      final (store, _) = await _open(tester);
      await tester.tap(find.byKey(const ValueKey('filter:orchard')));
      await tester.pumpAndSettle();
      expect(store.taskProject, 'orchard');
      expect(find.byType(KitNeedsYou), findsOneWidget);
      expect(_inHome(findShown('כניסה עם מספר טלפון')), findsNothing);
      expect(_inHome(findShown('ייצוא לקובץ')), findsOneWidget);
      expect(findShown('מחכה לך גם בפרויקט יומן שטח: חיפוש ביומן'), findsOneWidget);
      await tester.tap(find.byKey(const Key('home-elsewhere')));
      await tester.pumpAndSettle();
      expect(store.taskProject, 'field');
      expect(_card('חיפוש ביומן'), findsOneWidget);
      await tester.tap(find.byKey(const Key('home-tasks')));
      await tester.pumpAndSettle();
      expect(find.byType(ProductTasks), findsOneWidget);
      expect(store.taskProject, 'field');
      await tester.tap(find.byKey(const ValueKey(AppTab.status)));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('filter:field')));
      await tester.pumpAndSettle();
      expect(store.taskProject, isNull);
      expect(find.byType(KitNeedsYou), findsNWidgets(2));
    });

    testWidgets('a project with nothing to do says so', (tester) async {
      await _open(tester);
      await tester.tap(find.byKey(const ValueKey('filter:reader')));
      await tester.pumpAndSettle();
      expect(findShown('שום דבר לא מחכה לך בפרויקט קורא'), findsOneWidget);
      expect(findShown('אין משימות בתהליך'), findsOneWidget);
    });

    testWidgets('an answer goes to whoever asked after a few seconds, and can be taken back', (tester) async {
      final (_, backend) = await _open(tester);
      final answer = find.widgetWithText(KitButton, 'רק בחדשות');
      await tester.ensureVisible(answer);
      await tester.tap(answer);
      await tester.pump();
      expect(answer, findsNothing);
      expect(findShown('ענית: רק בחדשות'), findsOneWidget);
      await tester.tap(find.widgetWithText(KitButton, 'ביטול'));
      await tester.pump();
      expect(answer, findsOneWidget);
      await tester.pump(const Duration(seconds: 6));
      expect(backend.went, isEmpty);
      await tester.tap(answer);
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(seconds: 1));
      }
      await tester.pumpAndSettle();
      expect(backend.went, ['ask-1:b']);
      expect(find.byType(KitNeedsYou), findsOneWidget);
    });

    testWidgets('a release is checked before it is approved; a card opens its page', (tester) async {
      final (_, backend) = await _open(tester);
      await tester.tap(find.widgetWithText(KitButton, 'לבדוק ולשחרר'));
      await tester.pumpAndSettle();
      expect(find.byType(ApprovalSheet), findsOneWidget);
      expect(backend.data.waitingCount, 2);
      Navigator.of(tester.element(find.byType(ApprovalSheet))).pop();
      await tester.pumpAndSettle();
      await tester.tap(findShown('תזכורת שקטה בבוקר').first);
      await tester.pumpAndSettle();
      expect(find.byType(WaitItemScreen), findsOneWidget);
    });

    testWidgets('once the first card is out of sight, its next step floats', (tester) async {
      await _open(tester);
      expect(find.byType(KitDock), findsNothing);
      await tester.drag(_inHome(find.byType(SingleChildScrollView)).last, const Offset(0, -600));
      await tester.pumpAndSettle();
      expect(find.byType(KitDock), findsOneWidget);
      await tester.tap(find.descendant(of: find.byType(KitDock), matching: find.byType(KitButton)));
      await tester.pumpAndSettle();
      expect(find.byType(ApprovalSheet), findsOneWidget);
    });

    testWidgets('a project opens in place: its tasks, and the way to its page', (tester) async {
      await _open(tester);
      final row = find.byKey(const ValueKey('project:orchard'));
      expect(find.descendant(of: row, matching: findShown('גל · משימה אחת, דבר אחד מחכה לך, 1 בתור')), findsOneWidget);
      await tester.ensureVisible(row);
      await tester.tap(find.descendant(of: row, matching: findShown('Orchard')).first);
      await tester.pumpAndSettle();
      expect(find.descendant(of: row, matching: findShown('נטע · עובדת מאז 12:40')), findsOneWidget);
      final page = find.descendant(of: row, matching: findShown('לעמוד של Orchard'));
      await tester.ensureVisible(page);
      await tester.tap(page);
      await tester.pumpAndSettle();
      expect(find.byType(ProjectScreen), findsOneWidget);
    });

    testWidgets('while he was away and what finished today come from what is known', (tester) async {
      final (store, _) = await _open(tester);
      store.markStatusSeen(_at(13, 0));
      store.touch();
      await tester.pumpAndSettle();
      expect(findShown('3 דברים מאז 13:00'), findsOneWidget);
      await tester.ensureVisible(findShown('3 דברים מאז 13:00'));
      await tester.tap(findShown('3 דברים מאז 13:00'));
      await tester.pumpAndSettle();
      expect(find.descendant(of: find.byType(BottomSheet), matching: find.byType(KitRow)), findsNWidgets(3));
      Navigator.of(tester.element(find.byType(BottomSheet))).pop();
      await tester.pumpAndSettle();
      expect(findShown('של אתמול'), findsNothing);
      expect(findShown('הסתיים היום  4'), findsOneWidget);
      await tester.ensureVisible(findShown('התראה כשמשימה נתקעת'));
      await tester.tap(findShown('התראה כשמשימה נתקעת'));
      await tester.pumpAndSettle();
      expect(find.byType(ProductTaskScreen), findsOneWidget);
    });

    testWidgets('a task no one is on is not in progress, and one of a project that is not active says whose it is', (tester) async {
      final (store, backend) = await _open(tester);
      backend.data.projects.add(const ProjectInfo(id: 'old', name: 'Old site', active: false));
      backend.data.openTasks = [
        ...backend.data.openTasks,
        OpenTask(id: 6, title: 'בצד', project: 'orchard', state: OpenTaskState.blocked, since: _at(9, 0)),
        OpenTask(id: 7, title: 'כתובת חדשה', project: 'old', worker: 'w1', state: OpenTaskState.running, since: _at(9, 0)),
      ];
      store.touch();
      await tester.pumpAndSettle();
      expect(findShown('5 משימות בתהליך ב-2 פרויקטים'), findsOneWidget);
      expect(findShown('גל · משימה אחת, דבר אחד מחכה לך, 1 בתור, אחת מחכה להחלטה'), findsOneWidget);
      await tester.ensureVisible(findShown('משימות אחרות'));
      await tester.tap(findShown('משימות אחרות'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Old site', findRichText: true), findsOneWidget);
    });

    testWidgets('a question of no project still shows under a filter, and leads back to all', (tester) async {
      final (store, backend) = await _open(tester);
      backend.data.waiting
        ..clear()
        ..add(WaitItem(id: 'm', kind: WaitKind.blockingAsk, from: 'mika', askId: 'ask-2', time: '13:00', createdAt: _at(13, 0), kicker: '', headline: 'לאיזה פרויקט קודם?', body: '', options: const [AskOption(id: 'a', label: 'Orchard')]));
      store.taskProject = 'reader';
      await tester.pumpAndSettle();
      expect(findShown('מחכה לך גם: לאיזה פרויקט קודם?'), findsOneWidget);
      await tester.tap(find.byKey(const Key('home-elsewhere')));
      await tester.pumpAndSettle();
      expect(store.taskProject, isNull);
      expect(find.byType(KitNeedsYou), findsOneWidget);
    });

    testWidgets('before the first project it says so', (tester) async {
      final (store, backend) = await _open(tester, quiet: true);
      backend.data.projects.clear();
      backend.data.openTasks = [];
      store.touch();
      await tester.pumpAndSettle();
      expect(findShown('עוד אין פרויקטים'), findsOneWidget);
      expect(findShown('שום דבר לא מחכה לך'), findsNothing);
    });

    testWidgets('names only for managers holds here too', (tester) async {
      await _open(tester, also: [CompanyData.kNamesManagersOnly]);
      expect(findShown('עומר'), findsNothing);
      expect(findShown('גל, מנהל הפרויקט'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('filter:orchard')));
      await tester.pumpAndSettle();
      expect(findShown('בסקירה · עובדת'), findsOneWidget);
    });

    testWidgets('someone stuck with no open task is still on it', (tester) async {
      final (store, backend) = await _open(tester);
      backend.data.openTasks = [];
      store.touch();
      await tester.pumpAndSettle();
      expect(_inHome(findShown('עומר')), findsOneWidget);
      expect(_inHome(findShown('תקוע מאז 13:10')), findsOneWidget);
    });

    testWidgets('fits a narrow phone with text twice the size, and everything he taps is 48', (tester) async {
      for (final language in ['he', 'en']) {
        await _open(tester, language: language, size: const Size(342, 5200), scale: 2);
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox.shrink());
      }
      await _open(tester, size: const Size(390, 2400));
      await expectLater(tester, meetsGuideline(androidTapTargetGuideline));
      await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
    });
  });

  group('as in the design', () {
    for (final (language, dark) in [('he', false), ('he', true), ('en', false), ('en', true)]) {
      final name = '$language${dark ? '_dark' : ''}';
      testWidgets('phone and desktop: $name', (tester) async {
        for (final (size, form) in [(_phone, 'phone'), (_desktop, 'desktop')]) {
          await _open(tester, language: language, dark: dark, size: size, also: [CompanyData.kWorkspaceTerm]);
          await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/workspace/home_${form}_$name.png'));
          await tester.pumpWidget(const SizedBox.shrink());
        }
      });
    }

    testWidgets('the whole page, filtered, and with nothing that waits', (tester) async {
      await _open(tester, size: const Size(390, 1700), also: [CompanyData.kWorkspaceTerm]);
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/workspace/home_phone_whole.png'));
      await tester.tap(find.byKey(const ValueKey('filter:orchard')));
      await tester.pumpAndSettle();
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/workspace/home_phone_filtered.png'));
      await tester.pumpWidget(const SizedBox.shrink());
      await _open(tester, quiet: true, also: [CompanyData.kWorkspaceTerm]);
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/workspace/home_phone_quiet.png'));
    });
  });
}
