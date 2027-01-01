// A question he answered stays where it was asked, with what he chose (31/12: he tapped an answer, and the card was gone
// from the screen before he saw what he had tapped).
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/decision.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:flutter_test/flutter_test.dart';

import 'decisions_test.dart' show pumpScreen;
import 'helpers.dart';

DateTime _at(int h, int m) => DateTime(2026, 10, 20, h, m);

void main() {
  testWidgets('a long question answered from its buttons, its top above the screen, is still on screen', (tester) async {
    final store = await pumpApp(tester, home: const SizedBox());
    final d = store.data!;
    d.chats['dana'] = Conversation(identityId: 'dana', items: [
      for (var i = 0; i < 20; i++) TextMsg(id: 'b$i', ts: _at(12, i), text: 'לפני $i'),
      AskCard(
        id: 'ask:long',
        ts: _at(13, 0),
        askId: 'long',
        from: 'dana',
        headline: 'איך דואגים שהכללים יישמרו?',
        question: [for (var i = 0; i < 40; i++) 'פרט מספר $i'].join('\n\n'),
        options: const [AskOption(id: 'a', label: 'בודק אחד'), AskOption(id: 'b', label: 'בודק נפרד')],
      ),
      for (var i = 0; i < 30; i++) TextMsg(id: 'a$i', ts: _at(13, 1 + i), text: 'אחרי $i'),
    ]);
    d.waiting.add(WaitItem(id: 'w-long', kind: WaitKind.softAsk, from: 'dana', time: '13:00', kicker: '', body: '', askId: 'long', createdAt: _at(13, 0)));
    await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'));
    final list = find.byType(CustomScrollView).first;
    await tester.tap(find.text('החלטה אחת מחכה לך'));
    await tester.pumpAndSettle(const Duration(milliseconds: 100));
    await tester.pump(const Duration(seconds: 2));
    // It opened whole: down to its buttons, and its headline is above the screen.
    for (var i = 0; i < 60 && find.text('בודק נפרד').hitTestable().evaluate().isEmpty; i++) {
      await tester.drag(list, const Offset(0, -150));
      await tester.pumpAndSettle();
    }
    final view = tester.getRect(find.byType(ChatScreen));
    expect(tester.getTopLeft(findShown('איך דואגים שהכללים יישמרו?')).dy, lessThan(view.top));

    await tester.tap(find.text('בודק נפרד'));
    await tester.pumpAndSettle();
    expect(findShown('ענית: בודק נפרד').hitTestable(), findsOneWidget, reason: 'what he chose is in front of him');
    expect(findShown('איך דואגים שהכללים יישמרו?').hitTestable(), findsOneWidget);
    await tester.pump(const Duration(seconds: 6));
    await tester.pumpAndSettle();
    expect(findShown('ענית ב-14:06: בודק נפרד').hitTestable(), findsOneWidget);
  });

  testWidgets('answered: the question and the choice show; a tap opens the details and every option', (tester) async {
    final store = await pumpApp(tester, home: const SizedBox());
    store.data!.chats['dana'] = Conversation(identityId: 'dana', items: [
      AskCard(
        id: 'ask:1',
        ts: _at(13, 0),
        askId: '1',
        from: 'dana',
        headline: 'מי בודק את העיצוב?',
        question: 'הפרטים המלאים של השאלה',
        options: const [AskOption(id: 'a', label: 'בודק אחד'), AskOption(id: 'b', label: 'בודק נפרד')],
        state: AskState.answered,
        answer: 'בודק נפרד',
      )..answeredAt = _at(13, 5),
    ]);
    await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'));
    expect(findShown('מי בודק את העיצוב?'), findsOneWidget);
    expect(findShown('ענית ב-13:05: בודק נפרד'), findsOneWidget);
    expect(findShown('הפרטים המלאים של השאלה'), findsNothing);
    expect(find.byType(DecisionButton), findsNothing, reason: 'it does not ask any more');

    await tester.tap(findShown('מי בודק את העיצוב?'));
    await tester.pumpAndSettle();
    expect(findShown('הפרטים המלאים של השאלה'), findsOneWidget);
    expect(find.text('בודק אחד'), findsOneWidget);
    final chosen = tester.widgetList<ChoiceLine>(find.byType(ChoiceLine)).map((c) => (c.label, c.chosen));
    expect(chosen, [('בודק אחד', false), ('בודק נפרד', true)]);
    expect(find.byType(DecisionButton), findsNothing);
  });

  testWidgets('a narrow screen with large text: what he tapped shows whole beside "ביטול"', (tester) async {
    final store = await pumpApp(tester, textScale: 2, size: const Size(320, 800), home: const SizedBox());
    const label = 'בודק נפרד, אבל רק כשמשהו משתנה על המסך ולא בכל שינוי';
    store.data!.chats['dana'] = Conversation(identityId: 'dana', items: [
      AskCard(id: 'ask:1', ts: _at(13, 0), askId: '1', from: 'dana', question: 'מי בודק?', options: const [AskOption(id: 'a', label: label)]),
    ]);
    await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'));
    store.answerCard(store.data!.chats['dana']!.items.single as AskCard, const AskOption(id: 'a', label: label));
    await tester.pumpAndSettle();
    expect(find.text('ביטול'), findsOneWidget);
    expect(tester.takeException(), isNull);
    final head = find.byType(DecidedHead);
    final line = tester.renderObjectList<RenderParagraph>(find.descendant(of: head, matching: find.byType(RichText))).firstWhere((r) => r.text.toPlainText().contains('ענית'));
    expect(line.didExceedMaxLines, isFalse);
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/decisions/answered-undo-narrow-text2.png'));
    await tester.pump(const Duration(seconds: 6));
  });

  for (final (look, width, scale, dark) in [('phone', null, 1.0, false), ('dark', null, 1.0, true), ('narrow-text2', 320.0, 2.0, false)]) {
    testWidgets('what he answered, folded and open ($look)', (tester) async {
      final store = await pumpApp(tester, dark: dark, textScale: scale, home: const SizedBox());
      if (width != null) tester.view.physicalSize = Size(width, 800) * tester.view.devicePixelRatio;
      const options = [AskOption(id: 'a', label: 'בודק אחד'), AskOption(id: 'b', label: 'בודק נפרד רק למסכים')];
      store.data!.chats['dana'] = Conversation(identityId: 'dana', items: [
        AskCard(id: 'ask:2', ts: _at(12, 50), askId: '2', from: 'dana', headline: 'איזה גופן נוח לך?', question: 'שני גופנים', options: options, state: AskState.answered, answer: 'את מה שיותר קל לקרוא, ואם אין הבדל אז את הראשון')
          ..answeredAt = _at(12, 55),
        GoCard(id: 'go:3', ts: _at(12, 58), askId: 'inbox:3', from: 'dana', headline: 'לשחרר את העדכון לטלפון?', details: 'גרסה 1.1.20', state: AskState.answered, answer: 'GO')..answeredAt = _at(12, 59),
        AskCard(id: 'ask:1', ts: _at(13, 0), askId: '1', from: 'dana', headline: 'מי בודק את העיצוב של המסכים החדשים?', question: 'אלה שתי עבודות שונות. בודק קוד קורא קוד, ובודק עיצוב מסתכל על המסך.', options: options, state: AskState.answered, answer: options.last.label)
          ..answeredAt = _at(13, 5),
      ]);
      await pumpScreen(tester, store, const ChatScreen(identityId: 'dana'), dark: dark);
      await tester.tap(find.byWidgetPredicate((w) => w is DecidedHead && w.question?.startsWith('מי בודק') == true));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/decisions/answered-$look.png'));
    });
  }
}
