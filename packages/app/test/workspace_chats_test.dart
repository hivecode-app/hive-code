// The conversations of the new design: managers first, then who works now, then the rest; the shared filter; and today's
// list when the switch is off. Pictures in Hebrew and English, light and dark, phone and desktop.
import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/model/task_progress.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/common.dart' show Ic;
import 'package:agent_company/ui/kit/kit.dart';
import 'package:agent_company/ui/nav.dart';
import 'package:agent_company/ui/product/chats.dart';
import 'package:agent_company/ui/workspace/manager_button.dart';
import 'package:agent_company/ui/workspace/workspace_chats.dart';
import 'package:agent_company/ui/workspace/workspace_nav.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart' show findShown, kDemoNow;
import 'product_test.dart' show productApp;

DateTime _at(int h, int m, {int day = 20}) => DateTime(2026, 10, day, h, m);

/// A small made-up company, in either language.
class _Company extends FakeBackend {
  _Company(this.language) : super(simulate: false, now: kDemoNow);
  final String language;
  String t(String he, String en) => language == 'he' ? he : en;

  ConversationSummary _said(String id, String he, String en, DateTime? at, {int unread = 0, bool muted = false}) =>
      ConversationSummary(identityId: id, lastLine: t(he, en), time: '', at: at, unread: unread, muted: muted, pinned: id == 'mika');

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
      for (final (id, he, en, titleHe, titleEn, team, gender) in [
        ('oren', 'אורן', 'Oren', 'מנהל הפרויקט', 'Project manager', 'reader', Gender.m),
        ('gal', 'גל', 'Gal', 'מנהל הפרויקט', 'Project manager', 'orchard', Gender.m),
        ('tamar', 'תמר', 'Tamar', 'מנהלת הפרויקט', 'Project manager', 'field', Gender.f),
        ('mika', 'מיקה', 'Mika', 'המנהלת הראשית', 'Main manager', 'management', Gender.f),
      ])
        id: Identity(id: id, name: t(he, en), title: t(titleHe, titleEn), teamId: team, project: team == 'management' ? null : team, gender: gender),
      for (final (id, he, en, project, gender) in [
        ('w1', 'נטע', 'Neta', 'orchard', Gender.f),
        ('w2', 'עומר', 'Omer', 'field', Gender.m),
        ('w3', 'שקד', 'Shaked', 'field', Gender.f),
        ('w4', 'ליאור', 'Lior', 'orchard', Gender.m),
        ('w5', 'דניאל', 'Daniel', 'reader', Gender.m),
        ('w6', 'רוני', 'Roni', 'field', Gender.f),
        ('w7', 'עדי', 'Adi', 'field', Gender.f),
        ('w8', 'יעל', 'Yael', 'field', Gender.f),
        ('w9', 'נועם', 'Noam', 'field', Gender.m),
      ])
        id: Identity(id: id, name: t(he, en), title: gender == Gender.f ? t('מפתחת', 'Developer') : t('מפתח', 'Developer'), teamId: id, project: project, temp: true, gender: gender),
    },
    presence: {
      'w1': const Presence(status: WorkerStatus.working),
      'w2': Presence(status: WorkerStatus.stuck, stuckSince: _at(13, 10)),
      'w3': const Presence(status: WorkerStatus.working),
      for (final id in ['w4', 'w5', 'w6', 'w7', 'w8', 'w9']) id: const Presence(status: WorkerStatus.done),
    },
    projects: [
      const ProjectInfo(id: 'orchard', name: 'Orchard', active: true),
      ProjectInfo(id: 'field', name: t('יומן שטח', 'Field log'), active: true),
      ProjectInfo(id: 'reader', name: t('קורא', 'Reader'), active: true),
    ],
    waiting: [
      WaitItem(id: 'ask', kind: WaitKind.blockingAsk, from: 'tamar', askId: 'ask-1', inboxId: 2, time: '13:05', createdAt: _at(13, 5), kicker: '', headline: t('לחפש גם ברשומות ישנות?', 'Search old entries too?'), body: '', options: [AskOption(id: 'a', label: t('כן', 'Yes'))]),
    ],
    openTasks: [
      OpenTask(id: 1, title: t('ייצוא לקובץ', 'Export to a file'), project: 'orchard', worker: 'w1', state: OpenTaskState.running, since: _at(12, 40)),
      OpenTask(id: 3, title: t('כניסה עם מספר טלפון', 'Sign in with a phone number'), project: 'field', worker: 'w2', state: OpenTaskState.running, since: _at(11, 0)),
      OpenTask(id: 4, title: t('טעינה מהירה יותר', 'Faster loading'), project: 'field', worker: 'w3', state: OpenTaskState.running, since: _at(13, 50)),
    ],
    tickets: [],
    conversations: [
      _said('w3', 'התחלתי', 'Started', _at(13, 50)),
      _said('gal', '**מוכן** לשחרור', '**Ready** to release', _at(13, 40)),
      _said('tamar', 'לחפש גם ברשומות ישנות?', 'Search old entries too?', _at(13, 5)),
      _said('w1', 'עברתי לסקירה', 'In review now', _at(12, 40)),
      _said('w4', 'השורות הכפולות תוקנו', 'The duplicate rows are fixed', _at(11, 20)),
      _said('mika', 'בוקר טוב, שני דברים מחכים לך', 'Good morning, two things wait for you', _at(9, 12), unread: 2),
      _said('w5', 'הגיבוי עובד', 'The backup works', _at(18, 0, day: 19), muted: true),
      _said('w6', 'סיימתי', 'Finished', _at(17, 0, day: 19)),
      _said('w9', 'עוד עדכון', 'Another update', _at(16, 30, day: 18), unread: 4, muted: true),
      _said('w7', 'יש עוד שאלה אחת', 'One more question', _at(16, 0, day: 18), unread: 1),
      _said('oren', '', '', null),
      _said('w2', 'כניסה עם מספר טלפון', 'Sign in with a phone number', null),
      _said('w8', 'משימה שלא דיברו עליה', 'Never talked about', null),
    ],
    chats: {for (final id in ['mika', 'gal', 'tamar', 'w1', 'w4']) id: Conversation(identityId: id, items: [])},
    decisions: const [], digest: const [], digestSince: '', activity: const [], ticketDetails: const {}, boardSubtitle: '', orgTeams: const [], orgSubtitle: '', capacity: const [],
    automations: [],
  );

  @override
  CompanyData get data => _company;

  @override
  Future<List<TaskProgress>> taskProgress() async => [
    TaskProgress(id: 1, title: t('ייצוא לקובץ', 'Export to a file'), project: 'orchard', worker: 'w1', stage: TaskStage.review, state: 'running'),
    TaskProgress(id: 4, title: t('טעינה מהירה יותר', 'Faster loading'), project: 'field', worker: 'w3', stage: TaskStage.development, state: 'running'),
  ];
}

const _phone = Size(390, 844), _desktop = Size(1280, 860);

Future<AppStore> _open(WidgetTester tester, {String language = 'he', bool dark = false, Size size = _phone, double scale = 1, bool on = true, List<String> also = const []}) async {
  final backend = _Company(language);
  for (final key in [if (on) CompanyData.kNewDesign, ...also]) {
    backend.data.automations.add(Automation(key: key, team: '', sentence: key, meta: '', enabled: true));
  }
  final store = await productApp(tester, language: language, dark: dark, size: size, scale: scale, backend: backend);
  NavScope.read(tester.element(find.byType(ManagerButton).evaluate().isEmpty ? find.byType(ProductChats) : find.byType(ManagerButton))).go(AppTab.chats);
  await tester.pumpAndSettle();
  return store;
}

Finder _row(String id) => find.byKey(ValueKey('chat:$id'), skipOffstage: false);
Finder _in(String id, String text) => find.descendant(of: _row(id), matching: findShown(text));
List<String> _order(WidgetTester tester) => [
  for (final e in find.byWidgetPredicate((w) => w.key is ValueKey<String> && (w.key! as ValueKey<String>).value.startsWith('chat:'), skipOffstage: false).evaluate()) (e.widget.key! as ValueKey<String>).value.substring(5),
];

void main() {
  for (final size in [_phone, _desktop]) {
    testWidgets('the switch: off is today\'s list, on is the new one, and off again brings it back: ${size.width.toInt()}', (tester) async {
      final store = await _open(tester, size: size, on: false);
      void old() {
        expect(find.byType(WorkspaceChats), findsNothing);
        expect(find.byType(ProductChats), findsOneWidget);
        expect(tester.widget<ProductChats>(find.byType(ProductChats)).compact, size == _desktop);
        expect(tester.widget<Scaffold>(find.byType(Scaffold).first).backgroundColor, isNot(Kit.light.bg));
      }

      old();
      final at = [for (final e in find.byType(ProductChatRow).evaluate()) tester.getRect(find.byWidget(e.widget))];
      store.data!.automations.add(Automation(key: CompanyData.kNewDesign, team: '', sentence: '', meta: '', enabled: true));
      store.touch();
      await tester.pumpAndSettle();
      expect(find.byType(WorkspaceChats), findsOneWidget);
      expect(find.byType(ProductChats), findsNothing);
      store.data!.automations.clear();
      store.touch();
      await tester.pumpAndSettle();
      old();
      expect([for (final e in find.byType(ProductChatRow).evaluate()) tester.getRect(find.byWidget(e.widget))], at);
    });
  }

  testWidgets('managers first, the main one above them; then who works; then the rest, who calls him first', (tester) async {
    await _open(tester);
    expect(_order(tester), ['mika', 'gal', 'tamar', 'oren', 'w3', 'w1', 'w2', 'w7', 'w4', 'w5']);
    expect(findShown('מנהלים  4'), findsOneWidget);
    expect(findShown('עובדים עכשיו  3'), findsOneWidget);
    expect(findShown('שיחות אחרות  5'), findsOneWidget);
    final signs = [for (final e in find.descendant(of: find.byType(WorkspaceChats), matching: find.byType(Ic)).evaluate()) (e.widget as Ic).name];
    expect(signs.where((n) => n == 'hive'), hasLength(1));
    expect(find.descendant(of: _row('mika'), matching: find.byWidgetPredicate((w) => w is Ic && w.name == 'hive')), findsOneWidget);
    // More opens in place; whoever never said a thing is only under "new conversation".
    await tester.ensureVisible(findShown('עוד 2'));
    await tester.tap(findShown('עוד 2'));
    await tester.pumpAndSettle();
    expect(_order(tester).skip(10), ['w6', 'w9'], reason: 'a muted one calls nobody');
    expect(_row('w8'), findsNothing);
  });

  testWidgets('a row says what is known: the last words, or the task and its step, and what is wrong first', (tester) async {
    await _open(tester);
    expect(_in('mika', 'בוקר טוב, שני דברים מחכים לך'), findsOneWidget);
    expect(find.descendant(of: _row('mika'), matching: find.byType(UnreadCount)), findsOneWidget);
    expect(_in('mika', '09:12'), findsOneWidget);
    expect(_in('gal', 'מוכן לשחרור'), findsOneWidget);
    expect(_in('gal', 'Orchard'), findsOneWidget);
    expect(_in('tamar', 'מחכה לך · לחפש גם'), findsOneWidget);
    expect(_in('oren', 'מנהל הפרויקט'), findsOneWidget);
    expect(_in('w1', 'ייצוא לקובץ · בסקירה'), findsOneWidget);
    expect(_in('w3', 'טעינה מהירה יותר · בפיתוח'), findsOneWidget);
    expect(_in('w2', 'תקוע · כניסה עם מספר טלפון'), findsOneWidget);
  });

  testWidgets('the filter is the one of the other screens, and shows at once', (tester) async {
    final store = await _open(tester);
    await tester.tap(find.byKey(const ValueKey('filter:orchard')));
    await tester.pumpAndSettle();
    expect(store.taskProject, 'orchard');
    expect(_order(tester), ['gal', 'w1', 'w4']);
    expect(_in('gal', 'Orchard'), findsNothing);
    NavScope.read(tester.element(find.byType(ManagerButton))).go(AppTab.status);
    await tester.pumpAndSettle();
    expect(tester.widget<KitChip>(find.byKey(const ValueKey('filter:orchard'))).on, isTrue);
    await tester.tap(find.byKey(const ValueKey('filter:reader')));
    NavScope.read(tester.element(find.byType(ManagerButton))).go(AppTab.chats);
    await tester.pumpAndSettle();
    expect(_order(tester), ['oren', 'w5']);
    await tester.tap(find.byKey(const ValueKey('filter:reader')));
    await tester.pumpAndSettle();
    expect(store.taskProject, isNull);
    expect(_order(tester).first, 'mika');
  });

  testWidgets('a tap opens the conversation, holding it mutes, and a new one can be opened', (tester) async {
    await _open(tester);
    await tester.longPress(_row('gal'));
    await tester.pumpAndSettle();
    expect(find.byType(BottomSheet), findsOneWidget);
    Navigator.of(tester.element(find.byType(BottomSheet))).pop();
    await tester.pumpAndSettle();
    await tester.ensureVisible(findShown('שיחה חדשה'));
    await tester.tap(findShown('שיחה חדשה'));
    await tester.pumpAndSettle();
    expect(find.byType(BottomSheet), findsOneWidget);
    Navigator.of(tester.element(find.byType(BottomSheet))).pop();
    await tester.pumpAndSettle();
    await tester.ensureVisible(_row('gal'));
    await tester.tap(_row('gal'));
    await tester.pumpAndSettle();
    expect(tester.widget<ChatScreen>(find.byType(ChatScreen)).identityId, 'gal');
  });

  testWidgets('on a desktop the conversation opens beside the list, and its row is marked', (tester) async {
    await _open(tester, size: _desktop);
    await tester.tap(_row('gal'));
    await tester.pumpAndSettle();
    expect(find.byType(WorkspaceChats), findsOneWidget);
    expect(tester.widget<ChatScreen>(find.byType(ChatScreen)).identityId, 'gal');
    expect([for (final id in _order(tester)) if (tester.widget<KitTap>(find.descendant(of: _row(id), matching: find.byType(KitTap))).selected == true) id], ['gal']);
  });

  testWidgets('names only for managers holds here too', (tester) async {
    await _open(tester, also: [CompanyData.kNamesManagersOnly]);
    expect(_in('gal', 'גל'), findsOneWidget);
    expect(findShown('נטע'), findsNothing);
    expect(_in('w1', 'מפתחת'), findsOneWidget);
  });

  testWidgets('fits a narrow phone with text twice the size, and everything he taps is 48 and has a name', (tester) async {
    for (final language in ['he', 'en']) {
      await _open(tester, language: language, size: const Size(342, 4200), scale: 2);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    }
    await _open(tester, size: const Size(390, 1500));
    await expectLater(tester, meetsGuideline(androidTapTargetGuideline));
    await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
    await expectLater(tester, meetsGuideline(textContrastGuideline));
  });

  testWidgets('the end of the list scrolls clear of the button', (tester) async {
    await _open(tester);
    await tester.drag(find.byType(SingleChildScrollView).last, const Offset(0, -3000));
    await tester.pumpAndSettle();
    expect(tester.getBottomLeft(findShown('שיחה חדשה')).dy, lessThan(tester.getTopLeft(find.byType(ManagerButton)).dy));
  });

  for (final (language, dark) in [('he', false), ('he', true), ('en', false), ('en', true)]) {
    final name = '$language${dark ? '_dark' : ''}';
    testWidgets('as in the design: $name', (tester) async {
      for (final (size, form) in [(_phone, 'phone'), (_desktop, 'desktop')]) {
        await _open(tester, language: language, dark: dark, size: size, also: [CompanyData.kWorkspaceTerm]);
        if (size == _desktop) {
          await tester.tap(_row('gal'));
          await tester.pumpAndSettle();
        }
        await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/workspace/chats_${form}_$name.png'));
        await tester.pumpWidget(const SizedBox.shrink());
      }
    });
  }
}
