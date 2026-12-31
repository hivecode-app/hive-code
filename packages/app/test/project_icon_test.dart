// A project's icon: what its circle shows and where, and choosing it on the project's page and in setup.
import 'dart:async';
import 'dart:convert';

import 'package:agent_company/data/auth_client.dart';
import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/hq_backend.dart' show mapSnapshot;
import 'package:agent_company/data/product_client.dart';
import 'package:agent_company/ui/onboarding/setup.dart';
import 'package:agent_company/ui/product/product_theme.dart';
import 'package:agent_company/ui/project_mark.dart';
import 'package:agent_company/ui/projects/project_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers.dart' show kDemoNow;
import 'product_test.dart' show productApp;

CompanyData _company(Map<String, dynamic> project, {String symbol = ''}) => mapSnapshot(
  board: [
    {'id': 'mika', 'name': 'מיקה', 'team': 'management', 'team_kind': 'management', 'lifecycle': 'permanent'},
    {'id': 'tamar', 'name': 'תמר', 'title': 'מנהלת הפרויקט', 'team': 'field', 'lifecycle': 'lead'},
    {'id': 'field-t1', 'name': 'עומר', 'title': 'מפתח', 'team': 'field-t1', 'team_kind': 'task', 'project': 'field'},
  ],
  projects: [{'id': 'field', 'name': 'יומן שטח', 'team': 'field', 'status': 'active', if (symbol.isNotEmpty) 'symbol': symbol, ...project}],
  manager: 'mika',
  inbox: const [], asks: const [], toggles: const [],
);

class _Backend extends FakeBackend {
  _Backend() : super(simulate: false, now: kDemoNow);
  CompanyData _d = _company({});
  bool fail = false, saves = true, slow = false;
  final saved = <String?>[];
  final asked = <(String, String)>[];

  @override
  CompanyData get data => _d;

  @override
  Future<CommandResult> setProjectIcon(String project, String? icon) async {
    if (!saves) return const CommandResult.fail(null);
    saved.add(icon);
    _d = _company({'icon': icon});
    notifyListeners();
    return const CommandResult.ok();
  }

  @override
  Future<List<String>?> suggestIcons(String key, String text) async {
    asked.add((key, text));
    if (slow) await Completer<void>().future;
    if (fail) return null;
    return key == 'field' ? ['notebook-pen', 'map', 'leaf', 'binoculars', 'tent-tree', 'compass', 'sprout', 'clipboard-list'] : ['dog', 'bone', 'paw-print', 'search', 'footprints', 'house', 'heart', 'map-pin'];
  }
}

String? _glyph(String name) => ProjectIconFont.instance.glyph(name);
Finder _icon(String name) => find.text(_glyph(name)!);

void main() {
  test('what the circle shows: his icon, his letter over the symbol, the symbol until anything is saved', () {
    ProjectMark mark(CompanyData d) => ProjectMark.of(d, 'field');
    expect(mark(_company({'icon': 'dog'}, symbol: 'build')).icon, 'dog');
    final letter = mark(_company({'icon': null}, symbol: 'build'));
    expect((letter.icon, letter.symbol, letter.name), (null, null, 'יומן שטח'));
    expect(mark(_company({}, symbol: 'build')).symbol, 'build');
    expect(mark(_company({}, symbol: 'no_such_icon')).symbol, isNull);
    expect(mark(_company({})).symbol, isNull, reason: 'the letter is the default');
  });

  test('the face of who leads a project is the project; a worker and the main manager keep theirs', () {
    final d = _company({'icon': 'dog'});
    expect(ProjectMonogram.person(d, 'tamar').mark?.icon, 'dog');
    expect(ProjectMonogram.person(d, 'field-t1').mark, isNull);
    expect(ProjectMonogram.person(d, 'mika').mark, isNull);
  });

  testWidgets('a name this app does not have shows the letter', (tester) async {
    await productApp(tester, language: 'he', home: const Scaffold(body: ProjectMark(name: 'יומן שטח', icon: 'from-a-newer-lucide')));
    expect(find.text('י'), findsOneWidget);
  });

  testWidgets('the project page: suggestions by name, then by a description, then back to the letter', (tester) async {
    final b = _Backend();
    await productApp(tester, language: 'he', backend: b, home: const ProjectScreen(projectId: 'field'));
    await tester.tap(find.byKey(const Key('project-icon')));
    await tester.pumpAndSettle();
    expect(b.asked, [('field', 'יומן שטח')]);
    await tester.tap(find.byKey(const ValueKey('icon:notebook-pen')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('icon-text')), findsNothing, reason: 'saved: the sheet closes');
    expect(_icon('notebook-pen'), findsWidgets);

    await tester.tap(find.byKey(const Key('project-icon')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('icon-text')), 'כלב שמחפש עצם');
    await tester.pump();
    await tester.tap(find.text('חיפוש'));
    await tester.pumpAndSettle();
    expect(b.asked.last, ('text', 'כלב שמחפש עצם'));
    await tester.tap(find.byKey(const ValueKey('icon:dog')));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('project-icon')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('icon:letter')));
    await tester.pumpAndSettle();
    expect(b.saved, ['notebook-pen', 'dog', null]);
    expect(find.text('י'), findsWidgets);
  });

  testWidgets('no suggestions: it says so and asks again; a choice that was not saved stays open', (tester) async {
    final b = _Backend()..fail = true..saves = false;
    await productApp(tester, language: 'he', backend: b, home: const ProjectScreen(projectId: 'field'));
    await tester.tap(find.byKey(const Key('project-icon')));
    await tester.pumpAndSettle();
    expect(find.textContaining('לא הגיעו אייקונים'), findsOneWidget);
    b.fail = false;
    await tester.tap(find.text('ניסיון נוסף'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('icon:map')));
    await tester.pumpAndSettle();
    expect(find.textContaining('הבחירה לא נשמרה'), findsOneWidget);
    expect(b.saved, isEmpty);
  });

  for (final size in [const Size(390, 844), const Size(320, 844)]) {
    testWidgets('looking, found and failed keep every circle where it is: ${size.width}', (tester) async {
      final places = <Offset>[];
      for (final (name, slow, fail) in [('looking', true, false), ('found', false, false), ('failed', false, true)]) {
        await productApp(tester, language: 'he', size: size, backend: _Backend().._d = _company({'icon': 'notebook-pen'})..slow = slow..fail = fail, home: ProjectScreen(key: ValueKey(name), projectId: 'field'));
        await tester.tap(find.byKey(const Key('project-icon')));
        await tester.pumpAndSettle();
        places.add(tester.getTopLeft(find.byKey(const ValueKey('icon:notebook-pen'))));
        if (size.width == 390 && name != 'found') await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/project_icon/picker_$name.png'));
        await tester.pumpWidget(const SizedBox());
      }
      expect(places.toSet(), hasLength(1));
    });
  }

  for (final (name, language, dark, scale, size) in [
    ('phone_he', 'he', false, 1.0, const Size(390, 844)),
    ('phone_he_dark', 'he', true, 1.0, const Size(390, 844)),
    ('narrow_large_he', 'he', false, 2.0, const Size(320, 844)),
    ('desktop_en', 'en', false, 1.0, const Size(1200, 800)),
  ]) {
    testWidgets('pictures: $name', (tester) async {
      await productApp(tester, language: language, dark: dark, scale: scale, size: size, backend: _Backend().._d = _company({'icon': 'notebook-pen'}), home: const ProjectScreen(projectId: 'field'));
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/project_icon/page_$name.png'));
      await tester.tap(find.byKey(const Key('project-icon')));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/project_icon/picker_$name.png'));
    });
  }

  for (final (name, dark, scale, size) in [('phone', false, 1.0, const Size(390, 844)), ('narrow_large_dark', true, 2.0, const Size(320, 844))]) {
    testWidgets('setup: a suggested icon beside each project he marks, his choice wins, both are sent: $name', (tester) async {
      Map<String, dynamic>? sent;
      final asked = <Map<String, dynamic>>[];
      final client = ProductClient(const Session('https://company.example/hq', 'device'), httpClient: MockClient((r) async {
        final path = r.url.path.replaceFirst('/hq', '');
        Object value = {};
        if (path == '/api/setup/check') value = {'connected': true};
        if (path == '/api/setup/repos') value = {'repos': [{'name': 'owner/field-log', 'description': 'Notes'}, {'name': 'owner/kennel', 'description': 'Dogs'}, {'name': 'owner/site', 'description': ''}], 'more': false};
        if (path == '/api/icons/suggest') {
          final items = (jsonDecode(r.body) as Map)['items'] as Map<String, dynamic>;
          asked.add(items);
          value = {'icons': {for (final k in items.keys) k: ['notebook-pen', 'dog', 'bone']}};
        }
        if (path == '/api/setup/projects') sent = jsonDecode(r.body) as Map<String, dynamic>;
        return http.Response(jsonEncode(value), 200);
      }));
      addTearDown(client.close);
      await productApp(tester, language: 'he', dark: dark, scale: scale, size: size, home: SetupScreen(client: client, initial: const {'pending': true, 'consent': true, 'version': '1', 'manager': 'yoav', 'selected': <String>[]}, onDone: () {}));
      await tester.tap(find.byType(FilledButton).last);
      await tester.pumpAndSettle();
      for (final repo in ['field-log', 'kennel']) {
        final row = find.text('owner/$repo');
        await tester.ensureVisible(row);
        await tester.tap(row);
        await tester.pump();
      }
      await tester.pump(const Duration(seconds: 1));
      await tester.pumpAndSettle();
      expect(asked, [{'owner/field-log': 'field-log: Notes', 'owner/kennel': 'kennel: Dogs'}], reason: 'one question for both');
      expect(tester.takeException(), isNull);
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/project_icon/setup_$name.png'));

      await tester.ensureVisible(find.byKey(const ValueKey('repo-icon:owner/kennel')));
      await tester.tap(find.byKey(const ValueKey('repo-icon:owner/kennel')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('icon:bone')));
      await tester.pumpAndSettle();
      final draft = jsonDecode((await SharedPreferences.getInstance()).getString('setup-draft:https://company.example/hq')!) as Map;
      expect(draft['icons'], {'owner/field-log': 'notebook-pen', 'owner/kennel': 'bone'});
      await tester.tap(find.byKey(const Key('setup-start')));
      await tester.pumpAndSettle();
      expect(sent, {'selected': ['owner/field-log', 'owner/kennel'], 'icons': {'owner/field-log': 'notebook-pen', 'owner/kennel': 'bone'}});
    });
  }
}
