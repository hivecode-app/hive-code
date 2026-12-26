// The three switches of the new design, each in both states: the word set, names, and who he talks to.
import 'dart:convert';
import 'dart:io';

import 'package:agent_company/data/app_preferences.dart';
import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/data/search.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/l10n/app_localizations.dart';
import 'package:agent_company/l10n/ui_copy.dart';
import 'package:agent_company/main.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/model/task_progress.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/chat/composer.dart';
import 'package:agent_company/ui/company_map/map_screen.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:agent_company/ui/media/cards.dart';
import 'package:agent_company/ui/media/share_review.dart';
import 'package:agent_company/ui/nav.dart';
import 'package:agent_company/native/native_bridge.dart';
import 'package:agent_company/native/native_glue.dart';
import 'package:agent_company/model/map_day.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers.dart';

Map<String, dynamic> _arb(String name) => jsonDecode(File('lib/l10n/app_$name.arb').readAsStringSync()) as Map<String, dynamic>;

void _set(CompanyData d, String key, {bool on = true}) {
  d.automations.removeWhere((a) => a.key == key);
  d.automations.add(Automation(key: key, team: '', sentence: key, meta: '', enabled: on));
}

Map<String, dynamic> _row(String id, String name, String team, String lifecycle, String title, {String? project}) => {
  'id': id, 'name': name, 'title': title, 'symbol': '', 'team': team, 'team_kind': lifecycle == 'ephemeral' ? 'task' : 'project',
  'project': project, 'lifecycle': lifecycle, 'status': 'working', 'shift': null, 'reports_to': null, 'tone': null,
};

CompanyData _company({Set<String> on = const {}, String manager = 'avi'}) => mapSnapshot(
  board: [
    _row('avi', 'אבי', 'management', 'resident', 'מנהל החברה'),
    _row('dana', 'דנה', 'lumo', 'lead', 'מנהלת הפרויקט', project: 'lumo'),
    _row('lumo-t1', 'טל', 'lumo-t1', 'ephemeral', 'מפתחת', project: 'lumo'),
    _row('errand', 'גיל', 'errand', 'ephemeral', ''),
  ],
  inbox: const [],
  asks: const [],
  toggles: [
    for (final key in [CompanyData.kWorkspaceTerm, CompanyData.kNamesManagersOnly, CompanyData.kTalkManagersOnly])
      {'key': key, 'enabled': on.contains(key), 'manual': false, 'description': key, 'updated_at': 0},
  ],
  tasks: const [],
  projects: const [{'id': 'lumo', 'name': 'לומו', 'status': 'active', 'team': 'lumo'}],
  manager: manager,
  ownerLanguage: 'he',
);

void main() {
  setUp(() => UiCopy.configure(const Locale('he')));

  group('the word set', () {
    test('replaces every text with the word, and only those', () {
      for (final (language, word) in [('he', RegExp('חברה|חברת')), ('en', RegExp('compan', caseSensitive: false))]) {
        final base = _arb(language), set = _arb('${language}_XW');
        bool text(String k) => !k.startsWith('@') && base[k] is String;
        expect(set.keys.where((k) => !k.startsWith('@')).toSet(), {for (final k in base.keys) if (text(k) && word.hasMatch(base[k] as String)) k}, reason: language);
        expect(set.entries.where((e) => word.hasMatch('${e.value}')), isEmpty);
        final args = RegExp(r'\{(\w+)\}');
        for (final k in set.keys.where(text)) {
          expect(args.allMatches(set[k] as String).map((m) => m[1]).toSet(), args.allMatches(base[k] as String).map((m) => m[1]).toSet(), reason: k);
        }
      }
    });

    test('off is today\'s text, on is the other, and the product keeps its name', () {
      AppLocalizations l(String language, bool on) => lookupAppLocalizations(wordLocale(language, workspace: on));
      expect(l('he', false).company2, 'החברה');
      expect(l('he', true).company2, 'מרחב העבודה');
      expect(l('en', false).company2, 'Company');
      expect(l('en', true).company2, 'Workspace');
      for (final language in ['he', 'en']) {
        expect(l(language, true).productName, 'Hive Code');
        expect(l(language, true).chats, l(language, false).chats);
      }
    });

    test('follows the server, is kept for the next first frame, and goes back', () async {
      SharedPreferences.setMockInitialValues({'language': 'he'});
      final prefs = await SharedPreferences.getInstance();
      final store = AppStore(FakeBackend(simulate: false, now: kDemoNow));
      await store.start();
      expect(store.preferences.locale, const Locale('he'));
      _set(store.data!, CompanyData.kWorkspaceTerm);
      store.backend.notifyListeners(); // ignore: invalid_use_of_visible_for_testing_member, invalid_use_of_protected_member
      expect(store.preferences.locale, const Locale('he', 'XW'));
      expect(UiCopy.copy.wholeCompany, 'כל מרחב העבודה');
      expect(startLocale(prefs), const Locale('he', 'XW'));
      await store.toggleAutomation(store.data!.automations.firstWhere((a) => a.key == CompanyData.kWorkspaceTerm));
      expect(store.preferences.locale, const Locale('he'));
      expect(UiCopy.copy.wholeCompany, 'כל החברה');
      expect(startLocale(prefs), const Locale('he'));
      store.dispose();
    });

    testWidgets('the running app changes its words at once', (tester) async {
      final store = await pumpApp(tester, home: Builder(builder: (context) => Text(AppLocalizations.of(context).company2)));
      expect(find.text('החברה'), findsOneWidget);
      store.preferences.setWorkspace(true);
      await tester.pumpAndSettle();
      expect(find.text('מרחב העבודה'), findsOneWidget);
      store.preferences.setWorkspace(false);
      await tester.pumpAndSettle();
      expect(find.text('החברה'), findsOneWidget);
    });
  });

  group('names', () {
    test('off: everyone by name', () {
      final d = _company();
      expect([for (final p in d.people) p.name], ['אבי', 'דנה', 'טל', 'גיל']);
      expect(searchLocal(d, 'טל').where((h) => h.kind == 'person'), hasLength(1));
      expect(kitWho(UiCopy.copy, d, 'lumo-t1', stage: KitStage.development), 'טל');
    });

    test('on: managers by name, the others by role or by stage', () {
      final d = _company(on: {CompanyData.kNamesManagersOnly});
      expect([for (final p in d.people) p.name], ['אבי', 'דנה', 'מפתחת', UiCopy.copy.teamMember]);
      expect(d.roleLine('lumo-t1'), isNot(contains('מפתחת')), reason: 'the role is not said twice');
      expect(searchLocal(d, 'טל').where((h) => h.kind == 'person'), isEmpty);
      expect(kitWho(UiCopy.copy, d, 'lumo-t1', stage: KitStage.development), 'בפיתוח');
      expect(kitWho(UiCopy.copy, d, 'dana', stage: KitStage.development), 'דנה');
      expect(d.shown(const OrgPerson(id: 'lumo-t1', name: 'טל', title: 'מפתחת')).name, 'מפתחת');
      expect(d.shown(const OrgPerson(id: 'errand', name: 'גיל', title: '')).name, UiCopy.copy.teamMember);
      expect(d.shown(const OrgPerson(id: 'dana', name: 'דנה', title: 'מנהלת')).name, 'דנה');
      expect(d.identities['lumo-t1']!.name, 'טל', reason: 'nothing is converted');
      expect(d.talksThrough('lumo-t1'), isNull, reason: 'the switches are separate');
    });

    for (final on in [false, true]) {
      testWidgets('the company map, ${on ? 'on' : 'off'}', (tester) async {
        final store = await pumpApp(tester, home: const SizedBox());
        _set(store.data!, CompanyData.kNamesManagersOnly, on: on);
        await tester.pumpWidget(CompanyApp(key: UniqueKey(), store: store, home: const CompanyMapPage()));
        await tester.pumpAndSettle();
        final day = tester.widget<CompanyMapScreen>(find.byType(CompanyMapScreen)).load;
        final shown = (await day('2026-10-21'))!.people, real = (await store.backend.companyDay('2026-10-21'))!.people;
        final workers = real.values.where((x) => x.satellite);
        expect(workers, isNotEmpty);
        for (final x in real.values) {
          final hidden = on && x.satellite;
          expect(shown[x.id]!.name, hidden ? store.data!.who(x.id).name : x.name);
          expect(shown[x.id]!.mono, hidden ? isNot(x.mono) : x.mono);
        }
        expect(shown.values.where((x) => x.role == MapRole.lead).map((x) => x.name), real.values.where((x) => x.role == MapRole.lead).map((x) => x.name));
      });
    }
  });

  group('talk', () {
    test('off: with everyone', () {
      final d = _company();
      expect(d.identities.keys.map(d.talksThrough), everyElement(isNull));
    });

    test('on: a worker through the lead of its project, else through the company\'s manager', () {
      final d = _company(on: {CompanyData.kTalkManagersOnly});
      expect(d.talksThrough('lumo-t1')?.id, 'dana');
      expect(d.talksThrough('errand')?.id, 'avi');
      expect(d.talksThrough('dana'), isNull);
      expect(d.talksThrough('avi'), isNull);
      expect(d.who('lumo-t1').name, 'טל', reason: 'the switches are separate');
    });

    test('on, with no manager to name: he is not locked out', () {
      expect(_company(on: {CompanyData.kTalkManagersOnly}, manager: '').talksThrough('errand'), isNull);
    });

    test('what Android gets for a reply from a notification: the same managers, in both states', () {
      const managers = {'avi': 'avi', 'dana': 'dana', 'lumo-t1': 'dana', 'errand': 'avi', '': 'avi'};
      expect(_company(on: {CompanyData.kTalkManagersOnly}).replyManagers, managers);
      expect(_company().replyManagers, managers, reason: 'he may turn the switch on from another device');
      expect(_company(manager: '').replyManagers, {'avi': 'avi', 'dana': 'dana', 'lumo-t1': 'dana', 'errand': 'errand'});
    });

    testWidgets('Android is told when the switch or the managers change, and only then', (tester) async {
      final sent = <Map>[];
      NativeBridge.debugSupportedOverride = true;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(NativeBridge.channel, (call) async {
        if (call.method == 'setReplyManagers') sent.add(call.arguments as Map);
        return null;
      });
      addTearDown(() {
        NativeBridge.debugSupportedOverride = null;
        tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(NativeBridge.channel, null);
      });
      final backend = _Given();
      final store = AppStore(backend);
      addTearDown(store.dispose);
      final glue = NativeGlue(store, GlobalKey<NavigatorState>());
      Future<void> given(CompanyData d) async {
        backend.given = d;
        glue.syncReplies();
        await tester.pump();
      }

      await given(_company()..automations.clear());
      expect(sent, isEmpty, reason: 'an hq without the switch');
      await given(_company());
      await given(_company());
      expect(sent.map((s) => s['on']), [false]);
      await given(_company(on: {CompanyData.kTalkManagersOnly}));
      expect(sent.map((s) => s['on']), [false, true]);
      expect((sent.last['managers'] as Map)['errand'], 'avi');
      await given(_company(on: {CompanyData.kTalkManagersOnly}, manager: ''));
      expect(sent.length, 3);
      expect((sent.last['managers'] as Map)['errand'], 'errand');
    });

    testWidgets('a worker\'s conversation: the composer when off, the manager when on, and back', (tester) async {
      final store = await pumpApp(tester, home: const ChatScreen(identityId: 'ido'));
      expect(find.byType(Composer), findsOneWidget);
      _set(store.data!, CompanyData.kTalkManagersOnly);
      store.touch();
      await tester.pump();
      expect(find.byType(Composer), findsNothing);
      expect(findShown('לדבר עם דנה'), findsOneWidget);
      await tester.tap(find.byKey(const Key('talk-through')));
      await tester.pumpAndSettle();
      expect(tester.widget<ChatScreen>(find.byType(ChatScreen)).identityId, 'dana');
      expect(find.byType(Composer), findsOneWidget);
      Navigator.of(tester.element(find.byType(ChatScreen))).pop();
      _set(store.data!, CompanyData.kTalkManagersOnly, on: false);
      store.touch();
      await tester.pumpAndSettle();
      expect(tester.widget<ChatScreen>(find.byType(ChatScreen)).identityId, 'ido');
      expect(find.byType(Composer), findsOneWidget);
    });

    testWidgets('on: the answer to a question still goes to whoever asked', (tester) async {
      ChatScreen.pendingQuote['ido'] = const Quote(author: 'עידו', text: 'שאלה', askId: 'a-1');
      final store = await pumpApp(tester, home: const SizedBox());
      _set(store.data!, CompanyData.kTalkManagersOnly);
      await tester.pumpWidget(CompanyApp(key: UniqueKey(), store: store, home: const ChatScreen(identityId: 'ido')));
      await tester.pump();
      expect(find.byType(Composer), findsOneWidget);
    });

    testWidgets('sharing and forwarding offer whoever he writes to', (tester) async {
      final store = await pumpApp(tester, home: const Scaffold(body: SizedBox()));
      final d = store.data!;
      expect(d.writable, contains('ido'));
      Future<List<String?>> offered() async {
        await tester.pumpWidget(CompanyApp(key: UniqueKey(), store: store, home: Scaffold(body: ShareReview(store: store, payload: const SharedPayload(identityId: 'ido', text: 'טקסט')))));
        await tester.pumpAndSettle();
        final field = tester.widget<DropdownButton<String>>(find.byType(DropdownButton<String>));
        return [field.value, for (final i in field.items!) i.value];
      }

      expect((await offered()).first, 'ido');
      _set(d, CompanyData.kTalkManagersOnly);
      final on = await offered();
      expect(on.first, 'dana');
      expect(on.map((id) => d.talksThrough(id!)), everyElement(isNull));

      await tester.pumpWidget(CompanyApp(key: UniqueKey(), store: store, home: const Scaffold(body: SizedBox(key: Key('here')))));
      runFileAction(tester.element(find.byKey(const Key('here'))), Attachment(name: 'a.pdf', bytes: 1, mime: 'application/pdf'), 'forward');
      await tester.pumpAndSettle();
      expect(find.widgetWithText(ListTile, 'דנה'), findsOneWidget);
      expect(find.widgetWithText(ListTile, 'עידו'), findsNothing);
    });

    testWidgets('on: "message" opens the manager, reading opens the worker', (tester) async {
      final store = await pumpApp(tester, home: const SizedBox(key: Key('here')));
      _set(store.data!, CompanyData.kTalkManagersOnly);
      Future<String> opened({required bool focus}) async {
        Nav.chat(tester.element(find.byKey(const Key('here'), skipOffstage: false)), 'ido', focus: focus);
        await tester.pumpAndSettle();
        final id = tester.widget<ChatScreen>(find.byType(ChatScreen)).identityId;
        Navigator.of(tester.element(find.byType(ChatScreen))).pop();
        await tester.pumpAndSettle();
        return id;
      }

      expect(await opened(focus: true), 'dana');
      expect(await opened(focus: false), 'ido');
    });
  });

  test('a switch the server refused goes back, also when the list was read again meanwhile', () async {
    SharedPreferences.setMockInitialValues({'language': 'he'});
    final backend = _Refusing();
    final store = AppStore(backend);
    await store.start();
    _set(store.data!, CompanyData.kWorkspaceTerm, on: false);
    await store.toggleAutomation(store.data!.automations.firstWhere((a) => a.key == CompanyData.kWorkspaceTerm));
    expect(store.data!.switchOn(CompanyData.kWorkspaceTerm), isFalse);
    expect(store.preferences.locale, const Locale('he'));
    store.dispose();
  });
}

class _Refusing extends FakeBackend {
  _Refusing() : super(simulate: false, now: kDemoNow);

  @override
  Future<CommandResult> setAutomation(String key, bool enabled) async {
    _set(data!, key, on: enabled);
    notifyListeners();
    return const CommandResult.fail('refused');
  }
}

class _Given extends FakeBackend {
  _Given() : super(simulate: false, now: kDemoNow);
  CompanyData? given;

  @override
  CompanyData? get data => given ?? super.data;
}
