// What stands on the screen after a tap on an answer: on the approval page, in the conversation, on the workspace's
// home. hq answers when the test says so.
import 'dart:async';
import 'dart:io';

import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/decisions/decisions_screen.dart';
import 'package:agent_company/ui/kit/kit.dart';
import 'package:agent_company/ui/product/approval.dart';
import 'package:agent_company/ui/workspace/workspace_home.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart' show findShown, kDemoNow;
import 'product_test.dart' show productApp;

/// Holds every answer until [reply].
class HeldBackend extends FakeBackend {
  HeldBackend() : super(simulate: false, now: kDemoNow);
  Completer<CommandResult> _next = Completer();
  int sent = 0;

  void reply(CommandResult r) {
    final c = _next;
    _next = Completer();
    c.complete(r);
  }

  @override
  Future<CommandResult> go(WaitItem item) {
    sent++;
    return _next.future;
  }

  @override
  Future<CommandResult> answerAsk(String askId, AskOption option, {String? from}) {
    sent++;
    return _next.future;
  }

  @override
  Future<CommandResult> dismiss(WaitItem item) {
    sent++;
    return _next.future;
  }
}

/// Pictures for a before and after, only when asked for: `--dart-define=SHOTS=<dir>`.
const _shots = String.fromEnvironment('SHOTS');
Future<void> _shot(WidgetTester tester, String name) async {
  if (_shots.isEmpty) return;
  await expectLater(find.byType(MaterialApp), matchesGoldenFile(File('$_shots/$name.png').absolute.uri));
}

const _failed = CommandResult.fail('השרת לא קיבל את הפעולה.');
const _notTaken = 'התשובה לא נקלטה בשרת. אפשר ללחוץ שוב.';

Future<(AppStore, HeldBackend)> _open(WidgetTester tester, Widget? home, {double scale = 1}) async {
  final backend = HeldBackend();
  return (await productApp(tester, language: 'he', home: home, backend: backend, scale: scale, size: Size(390, scale > 1 ? 1900 : 844), prepare: (s) => s.data!.automations.add(Automation(key: CompanyData.kNewDesign, team: '', sentence: '', meta: '', enabled: true))), backend);
}

Finder _inSheet(Finder f) => find.descendant(of: find.byType(ApprovalSheet), matching: f);
final _approve = _inSheet(find.byType(FilledButton));

Future<void> _openSheet(WidgetTester tester) async {
  await tester.tap(find.widgetWithText(FilledButton, 'אישור'));
  await tester.pumpAndSettle();
}

void main() {
  for (final scale in [1.0, 2.0]) {
    testWidgets('the approval page: the choice stands in place of the buttons, and the page goes once hq has it ($scale)', (tester) async {
      final (_, hq) = await _open(tester, const ChatScreen(identityId: 'dana'), scale: scale);
      await tester.ensureVisible(find.widgetWithText(FilledButton, 'אישור'));
      await _openSheet(tester);
      if (scale == 1) await _shot(tester, 'sheet-1-open');
      final at = tester.getCenter(_approve);
      await tester.tapAt(at);
      await tester.pump();
      if (scale == 1) await _shot(tester, 'sheet-2-tapped');
      expect(_approve, findsNothing);
      expect(_inSheet(findShown('אישרת · 14:06')), findsOneWidget);
      expect(_inSheet(find.text('ביטול')), findsOneWidget);
      await tester.tapAt(at); // a double tap: it neither takes it back nor sends twice
      await tester.pump(const Duration(seconds: 5));
      await tester.pump();
      if (scale == 1) await _shot(tester, 'sheet-3-sending');
      expect(hq.sent, 1);
      expect(_approve, findsNothing);
      expect(_inSheet(findShown('אישרת · 14:06')), findsOneWidget);
      expect(_inSheet(find.text('ביטול')), findsNothing);
      hq.reply(const CommandResult.ok());
      await tester.pumpAndSettle();
      expect(find.byType(ApprovalSheet), findsNothing);
      await _shot(tester, 'chat-after-$scale');
      expect(findShown('אישרת ב-14:06'), findsOneWidget, reason: 'the card stays, folded, as a record');
      expect(find.widgetWithText(FilledButton, 'אישור'), findsNothing);
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets('the approval page: not taken is said, and the buttons are back', (tester) async {
    final (_, hq) = await _open(tester, const ChatScreen(identityId: 'dana'));
    await _openSheet(tester);
    await tester.tap(_approve);
    await tester.pump(const Duration(seconds: 5));
    hq.reply(_failed);
    await tester.pumpAndSettle();
    await _shot(tester, 'sheet-4-failed');
    expect(_inSheet(find.text(_notTaken)), findsOneWidget);
    expect(_approve, findsOneWidget);
    await tester.tap(_approve);
    await tester.pump();
    expect(find.text(_notTaken), findsNothing);
    await tester.pump(const Duration(seconds: 5));
    hq.reply(const CommandResult.ok());
    await tester.pumpAndSettle();
    expect(find.byType(ApprovalSheet), findsNothing);
    expect(hq.sent, 2);
  });

  testWidgets('hq is restarting: it says the answer is not in yet, not "אישרת"', (tester) async {
    final (_, hq) = await _open(tester, const ChatScreen(identityId: 'dana'));
    await _openSheet(tester);
    await tester.tap(_approve);
    await tester.pump(const Duration(seconds: 5));
    hq.reply(const CommandResult.fail('x', transient: true));
    await tester.pump();
    await tester.pump();
    await _shot(tester, 'sheet-5-again');
    expect(_inSheet(findShown('עוד לא נקלט. מתבצע ניסיון נוסף')), findsOneWidget);
    expect(findShown('אישרת'), findsNothing);
    expect(_approve, findsNothing);
    await tester.pump(const Duration(seconds: 1));
    expect(hq.sent, 2);
    hq.reply(const CommandResult.ok());
    await tester.pumpAndSettle();
    expect(find.byType(ApprovalSheet), findsNothing);
  });

  testWidgets('a question in the chat: the answer in place of its options, and back when it was not taken', (tester) async {
    final (store, hq) = await _open(tester, const ChatScreen(identityId: 'ido'));
    final card = store.data!.chats['ido']!.items.whereType<AskCard>().last, option = card.options.first;
    await tester.ensureVisible(find.text(option.label));
    await _shot(tester, 'ask-1-open');
    await tester.tap(find.text(option.label));
    await tester.pump(const Duration(seconds: 5));
    await tester.pump();
    await _shot(tester, 'ask-2-sending');
    expect(find.text(card.options.last.label), findsNothing);
    expect(findShown('ענית: '), findsOneWidget);
    hq.reply(_failed);
    await tester.pumpAndSettle();
    await _shot(tester, 'ask-3-failed');
    expect(find.text(card.options.last.label), findsOneWidget);
    expect(find.text(_notTaken), findsOneWidget);
    expect(card.state, AskState.open);
  });

  testWidgets('the workspace home: the card says what he chose, and leaves the list once hq has it', (tester) async {
    final (store, hq) = await _open(tester, null);
    expect(find.byType(WorkspaceHome), findsOneWidget);
    final ask = store.data!.waiting.firstWhere((w) => w.askId != null && (w.kind == WaitKind.blockingAsk || w.kind == WaitKind.softAsk) && w.options.length > 1);
    final button = find.widgetWithText(KitButton, ask.options.first.label);
    await tester.ensureVisible(button);
    await tester.pumpAndSettle();
    await _shot(tester, 'home-1-open');
    await tester.tap(button);
    await tester.pump(const Duration(seconds: 5));
    await tester.pump();
    await _shot(tester, 'home-2-sending');
    expect(button, findsNothing);
    expect(findShown('ענית: '), findsOneWidget);
    expect(find.descendant(of: find.byType(WorkspaceHome), matching: find.text('ביטול')), findsNothing);
    hq.reply(const CommandResult.ok());
    await tester.pumpAndSettle();
    await _shot(tester, 'home-3-after');
    expect(findShown('ענית: '), findsNothing);
    expect(button, findsNothing);
  });

  for (final answer in ['אישור', 'לא']) {
    testWidgets('the pile ($answer): one on its way does not ask again when the pile is opened again, and does when it was not taken', (tester) async {
      final (store, hq) = await _open(tester, null);
      final go = store.data!.waiting.firstWhere((w) => w.kind == WaitKind.go);
      final headline = DecisionText.of(go).headline;
      Future<void> pile() async {
        openDecisions(tester.element(find.byType(WorkspaceHome)), at: go.id);
        await tester.pumpAndSettle();
      }

      final inPile = find.descendant(of: find.byType(DecisionStack), matching: find.text(answer == 'אישור' ? go.options.first.label : answer));
      await pile();
      expect(decisionQueue.current, go.id);
      await tester.tap(inPile.last);
      await tester.pumpAndSettle();
      expect(decisionQueue.done, contains(go.id));
      expect(decisionQueue.canUndo, isTrue);

      // The app went to the background: the answer left, and there is nothing to take back.
      store.sendAnswersNow();
      await tester.pumpAndSettle();
      expect(hq.sent, 1);
      expect(find.descendant(of: find.byType(DecisionStack), matching: find.text('ביטול')), findsNothing);
      decisionQueue.undoLast();
      expect(decisionQueue.done, contains(go.id));

      await tester.pump(const Duration(seconds: 6));
      Navigator.of(tester.element(find.byType(DecisionStack))).pop();
      await tester.pumpAndSettle();
      await pile();
      expect(decisionQueue.order, isNot(contains(go.id)));
      expect(find.descendant(of: find.byType(DecisionStack), matching: findShown(headline)), findsNothing);

      hq.reply(_failed);
      await tester.pumpAndSettle();
      expect(decisionQueue.order, contains(go.id));
      expect(store.notTaken(go.askId, go.id), isTrue);
      expect(hq.sent, 1);
      Navigator.of(tester.element(find.byType(DecisionStack))).pop();
      await tester.pumpAndSettle();
    });
  }
}
