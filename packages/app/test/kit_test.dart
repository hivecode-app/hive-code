// The components of the new design (lib/ui/kit) on one page, as pictures: Hebrew and English, light and dark,
// phone and desktop. And what a picture does not show: words, touch sizes, the keyboard, large text.
import 'package:agent_company/l10n/app_localizations.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/native/native_bridge.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart';

typedef _T = String Function(String he, String en);

class _Gallery extends StatelessWidget {
  const _Gallery(this.part);
  final int part;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), k = Kit.of(context);
    final he = l.localeName.startsWith('he');
    String t(String h, String e) => he ? h : e;
    final parts = _parts(context, l, k, t);
    final wide = kitWide(context);
    final columns = wide ? [parts.take(4).toList(), parts.skip(4).toList()] : [part == 0 ? parts.take(4).toList() : parts.skip(4).toList()];
    return Material(
      color: k.bg,
      child: SingleChildScrollView(
        padding: EdgeInsets.all(wide ? 32 : 16),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 32, children: [
          for (final c in columns) Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 24, children: c)),
        ]),
      ),
    );
  }

  List<Widget> _parts(BuildContext context, AppLocalizations l, Kit k, _T t) => [
    Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 10, children: [
      Text(l.companyOverview, style: Kt.h1.copyWith(color: k.text)),
      KitChipBar(children: [
        KitChip(t('הכול', 'All'), on: false, onTap: () {}),
        KitChip('Lumo', on: true, clears: true, onTap: () {}),
        KitChip(t('יומן שטח', 'Field log'), on: false, count: 2, onTap: () {}),
      ]),
      KitSegmented(values: {0: t('לפי שלב', 'By stage'), 1: t('לפי פרויקט', 'By project'), 2: t('הבא בתור', 'Next up')}, value: 0, onChanged: (_) {}),
      KitField(controller: TextEditingController(), hint: t('חיפוש', 'Search'), icon: 'search'),
    ]),
    KitSection(
      title: l.kitState('you', 'm'),
      count: 1,
      child: KitNeedsYou(
        title: t('מיון הרשימה', 'Sort the list'),
        sub: kitLine(['Lumo', t('דנה, מנהלת הפרויקט', 'Dana, project manager'), t('מאז 15:05', 'since 15:05')]),
        question: t('לפי תאריך או לפי שם?', 'By date or by name?'),
        body: t('ההמלצה: לפי תאריך.', 'Recommended: by date.'),
        onOpen: () {},
        actions: [
          KitButton(t('לפי תאריך', 'By date'), kind: KitButtonKind.primary, onTap: () {}),
          KitButton(t('לפי שם', 'By name'), onTap: () {}),
          KitButton(t('תשובה אחרת', 'Another answer'), icon: 'edit', onTap: () {}),
        ],
      ),
    ),
    KitSection(
      title: t('בתהליך', 'In progress'),
      count: 4,
      onOpen: () {},
      child: KitList(children: [
        KitTaskRow(state: KitState.stuck, title: t('כניסה עם Google', 'Sign in with Google'), project: 'Lumo', who: KitStage.development.at(l), since: t('מאז 13:10', 'since 13:10'), why: t('חסר מפתח של השירות.', 'The service key is missing.'), onTap: () {}),
        KitTaskRow(state: KitState.work, title: t('גיבוי כל לילה', 'Nightly backup'), project: 'Lumo', who: t('דנה', 'Dana'), gender: Gender.f, since: t('מאז 14:20', 'since 14:20'), onTap: () {}),
        KitTaskRow(state: KitState.wait, title: t('ייצוא לקובץ', 'Export to a file'), project: 'Lumo', who: KitStage.testing.at(l), since: t('מאז 15:30', 'since 15:30'), onTap: () {}),
        KitTaskRow(state: KitState.done, title: t('תזכורת בבוקר', 'Morning reminder'), project: 'Lumo', since: t('ב-12:05', 'at 12:05'), onTap: () {}),
      ]),
    ),
    KitSection(
      title: t('הדרך', 'The way'),
      child: KitCard(
        child: Column(spacing: 16, children: [
          const KitPips(count: 5, current: 3, state: KitState.work),
          KitPath(steps: [
            KitStep(title: t('דנה', 'Dana'), letter: t('ד', 'D'), when: '10:15', note: t('פתחה את המשימה.', 'Opened the task.')),
            KitStep(title: KitStage.development.label(l), icon: KitStage.development.icon, when: '10:20', onOpen: () {}),
            KitStep(title: KitStage.review.label(l), checks: true, when: '11:40', onOpen: () {}),
            KitStep(title: KitStage.testing.label(l), state: KitState.work, when: t('מאז 11:55', 'since 11:55')),
            KitStep(title: KitStage.release.label(l), icon: KitStage.release.icon, todo: true),
          ]),
        ]),
      ),
    ),
    KitSection(
      title: t('פרויקט', 'Project'),
      child: KitList(children: [
        KitFold(open: true, leading: const KitMark('folder'), title: 'Lumo', sub: t('דנה, 4 משימות', 'Dana, 4 tasks'), children: [
          KitRow(leading: KitAvatar(t('דנה', 'Dana')), title: t('דנה', 'Dana'), sub: t('מנהלת הפרויקט', 'Project manager'), onTap: () {}),
          KitRow(leading: KitAvatar('', icon: KitStage.review.icon), title: KitStage.review.label(l), sub: t('משימה אחת', 'One task'), onTap: () {}),
        ]),
        KitFact(t('גרסה', 'Version'), '1.4.0'),
        Padding(padding: const EdgeInsets.symmetric(vertical: 12), child: KitMeter(name: t('מכסה שבועית', 'Weekly quota'), valueText: '62%', value: .62)),
        KitSwitchRow(title: t('שעות שקט', 'Quiet hours'), sub: t('22:00 עד 7:00', '22:00 to 7:00'), on: true, onChanged: (_) {}),
        KitSwitchRow(title: t('עדכון יומי', 'Daily update'), on: false, onChanged: (_) {}),
        KitChoiceRow(title: t('כמו במכשיר', 'As on the device'), on: true, onTap: () {}),
        KitChoiceRow(title: t('כהה', 'Dark'), on: false, onTap: () {}),
      ]),
    ),
    KitSection(
      title: t('מה המשימה יודעת', 'What the task knows'),
      child: KitCard(
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          KitGoal(t('למצוא הודעה ישנה בלי לגלול', 'Find an old message without scrolling'), note: t('הצעה של דנה', 'Suggested by Dana'), onEdit: () {}),
          const KitGoal(null),
          KitKnows(title: t('הבקשה שלך', 'Your request'), children: [KitQuote(t('שאפשר יהיה לחפש בשיחה', 'Let me search in a chat'), from: t('אמרת לדנה ב-9:40', 'You told Dana at 9:40'), onTap: () {})]),
          const SizedBox(height: 12),
          KitAbout(icon: 'checklist', kind: t('המשימה', 'The task'), name: t('חיפוש בתוך שיחה', 'Search in a chat'), onClear: () {}),
          KitNoteRow(number: 1, text: t('הכפתור גדול מדי', 'The button is too big')),
        ]),
      ),
    ),
    Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 12, children: [
      KitNotice(title: t('שום דבר לא מחכה לך', 'Nothing is waiting for you')),
      KitNotice(state: KitState.stuck, title: t('אין חיבור לשרת', 'No connection to the server'), body: t('מה שרואים כאן הוא מ-14:02.', 'What you see is from 14:02.'), action: KitButton(l.retry, small: true, onTap: () {})),
      const KitList(children: []),
      const KitSkeleton(rows: 1),
      Wrap(spacing: 8, runSpacing: 8, children: [
        KitButton(t('לשחרר', 'Release'), kind: KitButtonKind.ink, icon: 'rocket_launch', onTap: () {}),
        KitButton(t('ביטול', 'Cancel'), kind: KitButtonKind.ghost, onTap: () {}),
        KitButton(t('לא זמין', 'Unavailable'), onTap: null),
      ]),
      KitDock(title: t('לפי תאריך או לפי שם?', 'By date or by name?'), action: KitButton(t('לענות', 'Answer'), kind: KitButtonKind.primary, onTap: () {})),
    ]),
  ];
}

Future<void> _pump(WidgetTester tester, Widget home, {String language = 'he', bool dark = false, Size size = const Size(390, 1560), double scale = 1}) async {
  await loadFonts();
  tester.view.physicalSize = size * 2;
  tester.view.devicePixelRatio = 2;
  tester.platformDispatcher.textScaleFactorTestValue = scale;
  addTearDown(tester.view.reset);
  addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(brightness: dark ? Brightness.dark : Brightness.light),
    locale: Locale(language, 'XW'),
    supportedLocales: AppLocalizations.supportedLocales,
    localizationsDelegates: const [AppLocalizations.delegate, GlobalMaterialLocalizations.delegate, GlobalWidgetsLocalizations.delegate, GlobalCupertinoLocalizations.delegate],
    home: home,
  ));
  await tester.pumpAndSettle();
}

void main() {
  for (final (language, dark) in [('he', false), ('he', true), ('en', false), ('en', true)]) {
    final name = '$language${dark ? '_dark' : ''}';
    testWidgets('the components on a phone: $name', (tester) async {
      for (final part in [0, 1]) {
        await _pump(tester, _Gallery(part), language: language, dark: dark);
        await expectLater(find.byType(_Gallery), matchesGoldenFile('goldens/kit_phone_${part + 1}_$name.png'));
      }
    });
    testWidgets('the components on a desktop: $name', (tester) async {
      await _pump(tester, const _Gallery(0), language: language, dark: dark, size: const Size(1280, 1540));
      await expectLater(find.byType(_Gallery), matchesGoldenFile('goldens/kit_desktop_$name.png'));
    });
  }

  testWidgets('a sheet: from the bottom on a phone, in the middle on a desktop', (tester) async {
    for (final (size, name) in [(const Size(390, 700), 'phone'), (const Size(1000, 700), 'desktop')]) {
      await _pump(tester, Scaffold(body: Builder(builder: (context) => TextButton(onPressed: () => showKitSheet<void>(context, title: 'מראה', children: [
        KitChoiceRow(title: 'בהיר', on: true, onTap: () => Navigator.pop(context)),
        KitChoiceRow(title: 'כהה', on: false, onTap: () => Navigator.pop(context)),
      ]), child: const Text('x')))), size: size);
      await tester.tap(find.text('x'));
      await tester.pumpAndSettle();
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/kit_sheet_$name.png'));
      await tester.tap(find.text('כהה'));
      await tester.pumpAndSettle();
      expect(find.text('מראה'), findsNothing);
    }
  });

  testWidgets('text at twice the size fits a narrow phone', (tester) async {
    for (final language in ['he', 'en']) {
      for (final part in [0, 1]) {
        await _pump(tester, _Gallery(part), language: language, size: const Size(342, 3600), scale: 2);
        expect(tester.takeException(), isNull);
      }
    }
  });

  testWidgets('everything he taps is at least 48 high and wide', (tester) async {
    for (final part in [0, 1]) {
      await _pump(tester, _Gallery(part));
      await expectLater(tester, meetsGuideline(androidTapTargetGuideline));
      await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
    }
  });

  testWidgets('a state is a word, not only a colour, and a switch says whether it is on', (tester) async {
    final semantics = tester.ensureSemantics();
    var on = false;
    await _pump(tester, StatefulBuilder(builder: (context, set) => Material(child: Column(children: [
      const KitTaskRow(state: KitState.stuck, title: 'משימה', who: 'דנה', gender: Gender.f),
      KitSwitchRow(title: 'שעות שקט', on: on, onChanged: (v) => set(() => on = v)),
    ]))));
    expect(findShown('תקועה'), findsOneWidget);
    expect(tester.getSemantics(find.text('שעות שקט')), isSemantics(hasToggledState: true, isToggled: false, hasTapAction: true));
    await tester.tap(find.text('שעות שקט'));
    await tester.pump();
    expect(tester.getSemantics(find.text('שעות שקט')), isSemantics(hasToggledState: true, isToggled: true));
    semantics.dispose();
  });

  group('a word that goes away by itself', () {
    late int gone;
    Future<void> show(WidgetTester tester, {bool reader = false}) {
      gone = 0;
      return _pump(tester, MediaQuery(data: MediaQueryData(size: tester.view.physicalSize / tester.view.devicePixelRatio, accessibleNavigation: reader), child: Material(child: Align(alignment: Alignment.topCenter, heightFactor: 1,
        child: KitPassing(onGone: () => gone++, child: KitToast(icon: 'mic_off', text: 'לא תומלל', action: 'לנסות שוב', onAction: () {}, onClose: () => gone++))))));
    }

    testWidgets('a finger on it holds the time', (tester) async {
      await show(tester);
      await tester.pump(const Duration(seconds: 3));
      final finger = await tester.startGesture(tester.getCenter(find.text('לא תומלל')));
      await tester.pump(const Duration(minutes: 1));
      expect(gone, 0);
      await finger.up();
      await tester.pump(const Duration(milliseconds: 1500));
      expect(gone, 0);
      await tester.pump(const Duration(milliseconds: 750));
      expect(gone, 1);
    });

    testWidgets('the time to act that is set in the system, and a longer one with a screen reader where none is', (tester) async {
      await show(tester, reader: true);
      await tester.pump(KitPassing.timeForReader - const Duration(seconds: 1));
      expect(gone, 0);
      await tester.pump(const Duration(seconds: 1));
      expect(gone, 1);
      await tester.pumpWidget(const SizedBox());

      NativeBridge.debugSupportedOverride = true;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(NativeBridge.channel, (call) async => call.method == 'timeToAct' ? (call.arguments['ms'] as int) * 2 : null);
      addTearDown(() {
        NativeBridge.debugSupportedOverride = null;
        tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(NativeBridge.channel, null);
      });
      for (final reader in [false, true]) {
        await show(tester, reader: reader);
        await tester.pump(const Duration(seconds: 9));
        expect(gone, 0);
        await tester.pump(const Duration(seconds: 1));
        expect(gone, 1);
        await tester.pumpWidget(const SizedBox());
      }
    });
  });

  testWidgets('the keyboard reaches a row, shows where it is, and opens it', (tester) async {
    var opened = 0;
    FocusManager.instance.highlightStrategy = FocusHighlightStrategy.alwaysTraditional;
    addTearDown(() => FocusManager.instance.highlightStrategy = FocusHighlightStrategy.automatic);
    await _pump(tester, Material(child: KitRow(title: 'שורה', onTap: () => opened++)));
    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await tester.pump();
    final outline = tester.widgetList<DecoratedBox>(find.descendant(of: find.byType(KitTap), matching: find.byType(DecoratedBox))).map((b) => b.decoration).whereType<BoxDecoration>().where((d) => d.border != null);
    expect(outline, hasLength(1));
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    expect(opened, 1);
  });
}
