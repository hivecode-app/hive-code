// What waits for him in a conversation, in a row over the message field (01/01/2027): a tap goes to the next one, an answer
// takes it off the count, and with nothing left the row is gone. It covers nothing, and what he reads does not move for it.
import 'package:agent_company/model/models.dart';
import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/chat/composer.dart';
import 'package:agent_company/ui/chat/decisions_row.dart';
import 'package:agent_company/ui/chat/items.dart';
import 'package:agent_company/ui/product/approval.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'decisions_test.dart' show pumpScreen;
import 'helpers.dart';

DateTime _at(int h, int m) => DateTime(2026, 10, 20, h, m);
const _options = [AskOption(id: 'y', label: 'כן'), AskOption(id: 'n', label: 'לא')];

/// Dana's chat with a question at 9:00, 10:00 and 11:00 (the second is a GO with [go]), and talk around each.
void _three(AppStore store, {bool go = false, int count = 3, int talk = 15}) {
  final d = store.data!;
  d.waiting.removeWhere((w) => w.from == 'dana');
  d.chats['dana'] = Conversation(identityId: 'dana', items: [
    for (var i = 0; i < count; i++) ...[
      for (var j = 0; j < talk; j++) TextMsg(id: 't$i-$j', ts: _at(8 + i, 30 + j), text: 'שורה $i.$j'),
      if (go && i == 1)
        GoCard(id: 'q$i', ts: _at(9 + i, 0), askId: 'ask-$i', from: 'dana', headline: 'החלטה מספר $i', details: 'פרטים')
      else
        AskCard(id: 'q$i', ts: _at(9 + i, 0), askId: 'ask-$i', from: 'dana', headline: 'החלטה מספר $i', question: 'לשלוח?', options: _options),
    ],
    for (var j = 0; j < talk; j++) TextMsg(id: 'end-$j', ts: _at(13, j), text: 'סוף $j'),
  ]);
  d.waiting.addAll([
    for (var i = 0; i < count; i++)
      WaitItem(id: 'w$i', kind: go && i == 1 ? WaitKind.go : WaitKind.softAsk, from: 'dana', time: '', kicker: '', body: 'q', askId: 'ask-$i', inboxId: 70 + i, createdAt: _at(9 + i, 0)),
  ]);
}

final _row = find.byType(DecisionsRow);
Rect _list(WidgetTester tester) => tester.getRect(find.descendant(of: find.byType(CustomScrollView), matching: find.byType(Scrollable)).first);

/// The row of a card in the conversation.
Finder _card(int i) => find.byKey(ValueKey('q$i'));

void _inView(WidgetTester tester, int card) {
  final list = _list(tester), top = tester.getTopLeft(_card(card)).dy;
  expect(top, inInclusiveRange(list.top, list.top + list.height * .5), reason: 'card $card is in view');
}

Future<void> _tap(WidgetTester tester) async {
  await tester.tap(_row);
  await tester.pump();
  await tester.pump();
}

Future<void> _rest(WidgetTester tester) => tester.pump(const Duration(seconds: 7));

void main() {
  testWidgets('each tap goes to the next, from the oldest, and after the newest to the oldest again', (tester) async {
    final store = await pumpApp(tester, home: const SizedBox());
    _three(store, go: true);
    await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'));
    final list = _list(tester), row = tester.getRect(_row);
    expect(list.bottom, lessThanOrEqualTo(row.top), reason: 'a row of its own, under the messages');
    expect(row.bottom, lessThanOrEqualTo(tester.getRect(find.byType(TextField)).top));
    expect(find.text('3 החלטות מחכות לך'), findsOneWidget);
    expect(find.textContaining('מתוך'), findsNothing, reason: 'he was not brought to one yet');
    for (final i in [0, 1, 2, 0]) {
      await _tap(tester);
      _inView(tester, i);
      expect(find.text('${i + 1} מתוך 3'), findsOneWidget);
      expect(tester.widgetList<AskCardView>(find.byType(AskCardView)).where((c) => c.flash).single.card.id, 'q$i');
      final lit = tester.widget<AnimatedContainer>(find.descendant(of: _card(i), matching: find.byType(AnimatedContainer)).first).decoration! as BoxDecoration;
      expect(lit.color, isNot(Colors.transparent), reason: 'a question and a release request are lit the same');
      expect(find.byType(ApprovalSheet), findsNothing);
    }
    await _rest(tester);
  });

  testWidgets('an answer takes it off the count, the next tap goes on from it, and with none left the row is gone', (tester) async {
    final store = await pumpApp(tester, home: const SizedBox());
    _three(store);
    await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'));
    await _tap(tester);
    await _tap(tester);
    Future<void> answer(int card) async {
      final list = _list(tester), y = tester.getTopLeft(_card(card)).dy;
      await tester.tap(find.descendant(of: _card(card), matching: find.text('כן')));
      await tester.pump();
      expect(tester.getTopLeft(_card(card)).dy, moreOrLessEquals(y, epsilon: 1), reason: 'the card stays under his eyes');
      expect(_list(tester).top, list.top);
    }

    await answer(1);
    expect(find.text('2 החלטות מחכות לך'), findsOneWidget);
    expect(find.textContaining('מתוך'), findsNothing);
    await _tap(tester);
    _inView(tester, 2);
    expect(find.text('2 מתוך 2'), findsOneWidget);
    await answer(2);
    expect(find.text('החלטה אחת מחכה לך'), findsOneWidget);
    await _tap(tester);
    _inView(tester, 0);
    await answer(0);
    expect(_row, findsNothing);
    await _rest(tester);
  });

  testWidgets('a question that arrives while he reads further up moves nothing, and what he writes is kept', (tester) async {
    final store = await pumpApp(tester, home: const SizedBox());
    _three(store, count: 1, talk: 40);
    final asked = store.data!.waiting.removeLast();
    await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'));
    expect(_row, findsNothing);
    await tester.enterText(find.byType(TextField), 'באמצע');
    await tester.drag(find.byType(CustomScrollView), const Offset(0, 500));
    await tester.pumpAndSettle();
    final composer = tester.state(find.byType(Composer));
    final line = find.textContaining('סוף', findRichText: true).hitTestable().first;
    final key = tester.widget<RichText>(line).text.toPlainText(), y = tester.getTopLeft(line).dy;
    store.data!.waiting.add(asked);
    store.touch();
    await tester.pump();
    expect(_row, findsOneWidget);
    expect(tester.getTopLeft(find.text(key, findRichText: true).first).dy, moreOrLessEquals(y, epsilon: 1));
    expect(tester.state(find.byType(Composer)), same(composer));
    expect(find.text('באמצע'), findsOneWidget);
  });

  testWidgets('the arrow shows where the next one is', (tester) async {
    final store = await pumpApp(tester, home: const SizedBox());
    _three(store);
    await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'));
    bool below() => tester.widget<DecisionsRow>(_row).below;
    await tester.pump();
    expect(below(), isFalse, reason: 'at the end, all of them are above');
    await _tap(tester);
    await tester.pump();
    expect(below(), isTrue);
    await _rest(tester);
  });

  testWidgets('a screen reader hears how many, where he is and what a tap does', (tester) async {
    final handle = tester.ensureSemantics();
    final store = await pumpApp(tester, home: const SizedBox());
    _three(store);
    await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'));
    await _tap(tester);
    expect(tester.getSemantics(_row), isSemantics(label: '3 החלטות מחכות לך, 1 מתוך 3', hint: 'מעבר להחלטה הבאה', isButton: true, hasTapAction: true));
    await _rest(tester);
    handle.dispose();
  });

  testWidgets('it stands over the button that is there when he talks only with managers', (tester) async {
    final store = await pumpApp(tester, home: const SizedBox());
    store.data!.automations.add(Automation(key: CompanyData.kTalkManagersOnly, team: '', sentence: '', meta: '', enabled: true));
    await pumpScreen(tester, store, const ChatScreen(identityId: 'ido'));
    final row = tester.getRect(_row);
    expect(row.top, greaterThanOrEqualTo(_list(tester).bottom));
    expect(row.bottom, lessThanOrEqualTo(tester.getRect(find.byKey(const Key('talk-through'))).top));
  });

  testWidgets('a card that is all on the screen is never pointed down to', (tester) async {
    final store = await pumpApp(tester, home: const SizedBox());
    _three(store, count: 1, talk: 1);
    await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'));
    await tester.pump();
    expect(tester.widget<DecisionsRow>(_row).below, isFalse);
  });

  // The keyboard takes 300 of a small phone; the arrow to the end of the chat stays over the messages.
  for (final (name, size, scale, dark, keyboard) in [
    ('phone', kPhone, 1.0, false, false),
    ('phone-dark', kPhone, 1.0, true, false),
    ('keyboard', kPhone, 1.0, false, true),
    ('narrow-text2', const Size(320, 716), 2.0, false, false),
    ('narrow-text2-keyboard', const Size(320, 716), 2.0, false, true),
    ('desktop', const Size(1000, 760), 1.0, false, false),
  ]) {
    testWidgets('looks: $name', (tester) async {
      final store = await pumpApp(tester, home: const SizedBox(), size: size, textScale: scale, dark: dark);
      _three(store);
      store.preferences.setLanguage('he');
      await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'), dark: dark);
      await _tap(tester);
      await _tap(tester);
      if (keyboard) {
        await tester.showKeyboard(find.byType(TextField));
        tester.view.viewInsets = const FakeViewPadding(bottom: 600);
        await tester.pump();
      }
      await _rest(tester);
      await tester.pump();
      expect(tester.takeException(), isNull);
      final row = tester.getRect(_row);
      expect(row.height, greaterThanOrEqualTo(48));
      if (scale > 1) expect(row.height, lessThan(64), reason: 'one line in large text, so the chat keeps its place');
      expect(row.top, greaterThanOrEqualTo(_list(tester).bottom));
      expect(row.bottom, lessThanOrEqualTo(size.height - (keyboard ? 300 : 0)));
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/decisions_row/$name.png'));
    });
  }
}
