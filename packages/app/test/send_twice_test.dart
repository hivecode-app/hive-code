// A double tap on send, or Enter twice, is one message (25/12); and his answer on its closed card is cut at its end.
import 'package:agent_company/l10n/ui_copy.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/bidi.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/chat/composer.dart';
import 'package:agent_company/ui/decision.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart';

const kText = 'אולי שילוב של השניים?';

void main() {
  group('the composer', () {
    Future<(AppStore, List<UserMsg> Function())> open(WidgetTester tester) async {
      final store = await pumpApp(tester, size: const Size(900, 900), home: const ChatScreen(identityId: 'noa'));
      final chat = store.data!.chats['noa']!;
      final had = chat.items.toSet();
      await tester.enterText(find.descendant(of: find.byType(Composer), matching: find.byType(TextField)), kText);
      await tester.pump();
      return (store, () => chat.items.whereType<UserMsg>().where((m) => !had.contains(m)).toList());
    }

    testWidgets('two quick taps on send are one message; the same words typed again are another', (tester) async {
      final (_, sent) = await open(tester);
      final at = tester.getCenter(find.bySemanticsLabel('שליחה'));
      await tester.tapAt(at);
      await tester.tapAt(at); // before a frame: the button is still there
      await tester.pump();
      expect(sent().map((m) => m.text), [kText]);
      await tester.enterText(find.descendant(of: find.byType(Composer), matching: find.byType(TextField)), kText);
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('שליחה'));
      await tester.pump();
      expect(sent().map((m) => m.text), [kText, kText]);
    });

    testWidgets('Enter twice is one message', (tester) async {
      final (_, sent) = await open(tester);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(sent().map((m) => m.text), [kText]);
    }, variant: TargetPlatformVariant.only(TargetPlatform.linux));
  });

  group('the answer on its closed card is cut at its end', () {
    const he = 'אולי אפשר כזה שילוב. בין השם של התוכנה לבין חברה שעושה יותר\nשכל בצוותים ובחלוקת אחריות וכל מיני דברים כאלה';
    const en = 'Maybe a mix of both. The name of the product and a company that does more,\nwith teams and areas of responsibility';
    for (final (name, answer) in [('Hebrew', he), ('English', en)]) {
      testWidgets(name, (tester) async {
        final c = AskCard(id: 'ask:a', ts: kDemoNow, askId: 'a', from: 'noa', question: 'q', options: const [])
          ..state = AskState.answered
          ..answer = answer;
        final line = closedLine(c, superseded: false);
        await pumpApp(tester, home: Scaffold(body: Center(child: SizedBox(width: 300, child: DecisionLine(icon: line.icon, text: line.text, subject: 'השמות')))));
        final rt = tester.widgetList<RichText>(find.descendant(of: find.byType(DecisionLine), matching: find.byType(RichText))).last;
        final raw = rt.text.toPlainText(), shown = stripBidi(raw);
        final kept = shown.substring(0, shown.length - 1);
        expect(shown.endsWith('…'), isTrue, reason: shown);
        expect(kept.length, greaterThan(20), reason: shown);
        expect(UiCopy.copy.answered2('', answer.replaceAll('\n', ' ')).startsWith(kept), isTrue, reason: shown);

        // On screen: the start is in view, and the "…" is past the last word in the answer's own direction.
        final box = tester.renderObject<RenderParagraph>(find.byWidget(rt));
        Rect at(int i) => box.getBoxesForSelection(TextSelection(baseOffset: i, extentOffset: i + 1)).first.toRect();
        final first = at(0), dots = at(raw.indexOf('…')), start = at(raw.indexOf(answer.substring(0, 3)));
        expect(first.right, lessThanOrEqualTo(box.size.width + 0.5));
        expect(dots.left, greaterThanOrEqualTo(-0.5));
        expect(name == 'Hebrew' ? dots.left < start.left : dots.left > start.left, isTrue);
      });
    }
  });
}
