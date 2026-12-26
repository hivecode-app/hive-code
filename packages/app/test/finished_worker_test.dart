// A conversation with a task worker that finished (task 44): the conversation says so, the field says who gets the
// message before it is sent, and a message that was passed on says to whom, with the way to the answer. Red only
// when nobody has it.
import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/l10n/ui_copy.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/model/task_progress.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:agent_company/ui/common.dart';
import 'package:agent_company/ui/product/chats.dart';
import 'package:agent_company/ui/tasks/task_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart';
import 'product_test.dart' show productApp;

final _at = kDemoNow.subtract(const Duration(hours: 1));

FinishedWork _work({String? to = 'dana', String? why, String? lead, ({int tokens, DateTime until})? cache}) =>
    FinishedWork(task: 3698, title: 'בדיקת מסך התשלום', summary: 'מסך התשלום עובד גם בטלפונים ישנים', at: _at, messagesTo: to, why: why, lead: lead, cache: cache);

void _finish(AppStore store, {String? to = 'dana', String? why, String? lead, ({int tokens, DateTime until})? cache, List<ChatItem> sent = const []}) {
  final d = store.data!;
  d.presence['shira'] = Presence(status: WorkerStatus.done, activity: 'בדיקת מסך התשלום', finished: _work(to: to, why: why, lead: lead, cache: cache));
  d.waiting.removeWhere((w) => w.from == 'shira');
  d.chats['shira'] = Conversation(identityId: 'shira', items: [
    TextMsg(id: 's1', ts: _at, text: 'סיימתי. מסך התשלום עובד גם בטלפונים ישנים.'),
    ...sent,
  ]);
  store.notifyListeners(); // ignore: invalid_use_of_protected_member, invalid_use_of_visible_for_testing_member
}

UserMsg _sent(Delivery delivery, {ForwardedTo? forwarded, ServerBusy? busy}) =>
    UserMsg(id: 'm1', ts: kDemoNow, text: 'אפשר לבדוק גם באייפד?', delivery: delivery, priority: Priority.now, forwarded: forwarded, serverBusy: busy);

class _TaskBackend extends FakeBackend {
  _TaskBackend({this.outcome}) : super(simulate: false, now: kDemoNow);
  final String? outcome;
  @override
  Future<TaskProgress?> taskDetail(int id) async => TaskProgress(id: id, title: 'בדיקת מסך התשלום', worker: 'shira', outcome: outcome);
}

Finder _icon(String name) => find.byWidgetPredicate((w) => w is Ic && w.name == name);

void main() {
  testWidgets('the conversation says it finished, when and what, and opens the task', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    expect(find.byKey(const Key('chat-finished')), findsNothing);
    _finish(store);
    await tester.pump();
    final bar = find.byKey(const Key('chat-finished'));
    expect(find.descendant(of: bar, matching: findShown('סיימה · 13:06')), findsOneWidget);
    expect(find.descendant(of: bar, matching: findShown('מסך התשלום עובד גם בטלפונים ישנים')), findsOneWidget);
    expect(find.descendant(of: bar, matching: _icon('check_circle')), findsOneWidget);
    await tester.tap(bar);
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    expect(tester.widget<ProductTaskScreen>(find.byType(ProductTaskScreen)).id, 3698);
  });

  testWidgets('the list says "סיימה" with check_circle', (tester) async {
    final store = await pumpApp(tester, size: const Size(342, 1600), home: const Scaffold(body: ProductChats(compact: true)));
    _finish(store);
    if (store.data!.conversation('shira') == null) {
      store.data!.conversations.add(const ConversationSummary(identityId: 'shira', lastLine: 'סיימתי', time: '13:06'));
    }
    store.touch();
    await tester.pump();
    final row = find.ancestor(of: find.text('שירה'), matching: find.byType(InkWell)).first;
    expect(find.descendant(of: row, matching: find.textContaining('סיימה')), findsOneWidget);
    expect(find.descendant(of: row, matching: _icon('check_circle')), findsOneWidget);
  });

  testWidgets('the task page says it by the name of who did it', (tester) async {
    final page = await productApp(tester, language: 'he', backend: _TaskBackend(), home: const ProductTaskScreen(id: 3698));
    _finish(page);
    await tester.pump();
    expect(findShown('סיימה · 13:06'), findsOneWidget);
  });

  testWidgets('a cancelled task has no "סיימה" on its page', (tester) async {
    final page = await productApp(tester, language: 'he', backend: _TaskBackend(outcome: 'cancelled'), home: const ProductTaskScreen(id: 3698));
    _finish(page);
    await tester.pump();
    expect(findShown('סיימה · 13:06'), findsNothing);
  });

  testWidgets('before sending: the field says who gets it; a worker that gets its own messages has no such line', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    _finish(store);
    await tester.pump();
    expect(findShown('שירה סיימה. ההודעה תגיע לדנה'), findsOneWidget);
    expect(find.text('הודעה לדנה'), findsOneWidget);
    for (final to in ['shira', null]) {
      _finish(store, to: to);
      await tester.pump();
      expect(findShown('ההודעה תגיע'), findsNothing);
      expect(find.text('הודעה לשירה'), findsOneWidget);
      expect(find.byKey(const Key('chat-finished')), findsOneWidget);
    }
  });

  testWidgets('before sending: why it cannot answer itself, whatever the load', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    for (final (why, said) in [
      ('codex', 'שירה סיימה. השיחה התנהלה ב-Codex ואי אפשר להמשיך אותה. ההודעה תגיע לדנה'),
      ('codex_only', 'שירה סיימה. כרגע עובדים רק עם Codex. ההודעה תגיע לדנה'),
      ('other_machine', 'שירה סיימה. השיחה התנהלה על מחשב אחר ואי אפשר להמשיך אותה. ההודעה תגיע לדנה'),
      ('never_ran', 'שירה סיימה. המשימה נסגרה לפני שהתחילה בה עבודה. ההודעה תגיע לדנה'),
      ('something-new', 'שירה סיימה. ההודעה תגיע לדנה'),
    ]) {
      _finish(store, why: why);
      await tester.pump();
      expect(findShown(said), findsOneWidget, reason: why);
    }
  });

  testWidgets('the server is busy: he chooses to wait, and can still send it to the lead', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    _finish(store, to: 'shira', lead: 'dana', sent: [_sent(Delivery.queued, busy: (state: BusyState.choose, lead: 'dana'))]);
    await tester.pump();
    expect(findShown('השרת עמוס כרגע'), findsOneWidget);
    expect(find.text('שליחה לדנה'), findsOneWidget);
    await tester.tap(find.text('המתנה לשירה'));
    await tester.pumpAndSettle();
    expect(findShown('השרת עמוס. ההודעה מחכה לשירה'), findsOneWidget);
    expect(find.byKey(const Key('busy-wait')), findsNothing);
    await tester.tap(find.text('שליחה לדנה'));
    await tester.pumpAndSettle();
    expect(findShown('הועברה לדנה'), findsOneWidget);
    expect(find.byKey(const Key('busy-lead')), findsNothing);
  });

  testWidgets('the server is busy and nobody else can take it: it waits, with no choice', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    _finish(store, to: 'shira', sent: [_sent(Delivery.queued, busy: (state: BusyState.choose, lead: null))]);
    await tester.pump();
    expect(findShown('השרת עמוס. ההודעה מחכה לשירה'), findsOneWidget);
    expect(find.byType(OutlinedButton), findsNothing);
  });

  testWidgets('the worker did not come up: another try, or the lead when there is one', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    for (final lead in ['dana', null]) {
      _finish(store, to: 'shira', lead: lead, sent: [_sent(Delivery.queued, busy: (state: BusyState.failed, lead: lead))]);
      await tester.pump();
      expect(findShown('לא הצלחנו להפעיל את שירה'), findsOneWidget);
      expect(find.byKey(const Key('busy-lead')), lead == null ? findsNothing : findsOneWidget);
    }
    await tester.tap(find.byKey(const Key('busy-wait')));
    await tester.pumpAndSettle();
    expect(findShown('השרת עמוס. ההודעה מחכה לשירה'), findsOneWidget);
  });

  test('server busy: from hq, only while the message waits', () {
    const w = {'busy': 'choose', 'lead': 'dana'};
    expect(serverBusyOf({'state': 'queued', 'waiting_on': w}), (state: BusyState.choose, lead: 'dana'));
    expect(serverBusyOf({'state': 'queued', 'waiting_on': {'busy': 'wait', 'lead': null}}), (state: BusyState.wait, lead: null));
    expect(serverBusyOf({'state': 'failed', 'waiting_on': w}), isNull);
    expect(serverBusyOf({'state': 'queued', 'waiting_on': {'tool': 'Bash', 'since': 'x'}}), isNull);
    expect(serverBusyOf({'state': 'queued', 'waiting_on': {'busy': 'failed', 'lead': null}}), (state: BusyState.failed, lead: null));
    expect(serverBusyOf({'state': 'queued', 'waiting_on': {'busy': 'starting', 'lead': 'dana'}}), isNull);
    expect(serverBusyOf({'state': 'queued'}), isNull);
    expect(WaitingOn.parse(w), isNull);
  });

  testWidgets('it answers itself: until when it has the whole conversation, and then the choice, on time and by itself', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    _finish(store, to: 'shira', lead: 'dana', cache: (tokens: 83400, until: CompanyTime.now().add(const Duration(minutes: 10))));
    await tester.pump();
    expect(findShown('זוכרת את כל השיחה עד ${hm(CompanyTime.now().add(const Duration(minutes: 10)))}'), findsOneWidget);
    expect(find.byKey(const Key('send-to-lead')), findsNothing);
    expect(find.text('הודעה לשירה'), findsOneWidget);
    _finish(store, to: 'shira', lead: 'dana');
    await tester.pump();
    expect(findShown('זוכרת את כל השיחה'), findsNothing);
    expect(find.byKey(const Key('send-to-lead')), findsOneWidget);
    // It answers: no choice in the middle. An hq that offers no lead: none at all.
    store.data!.chats['shira']!.live = const LiveState(phase: LivePhase.thinking);
    store.touch();
    await tester.pump();
    expect(find.byKey(const Key('send-to-lead')), findsNothing);
    _finish(store, to: 'shira');
    await tester.pump();
    expect(find.byKey(const Key('send-to-lead')), findsNothing);
  });

  testWidgets('one tap sends it to the lead, another back; the default is the worker', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    _finish(store, to: 'shira', lead: 'dana');
    await tester.pump();
    Future<UserMsg> say(String text) async {
      await tester.enterText(find.byType(EditableText).last, text);
      await tester.pump();
      await tester.tap(_icon('send'));
      await tester.pump();
      return store.data!.chats['shira']!.items.whereType<UserMsg>().last;
    }

    expect(findShown('לשירה · מהסיכום'), findsOneWidget);
    expect((await say('למה?')).passOn, isFalse);
    await tester.tap(find.byKey(const Key('send-to-lead')));
    await tester.pump();
    expect(find.text('הודעה לדנה'), findsOneWidget);
    expect((await say('תוסיפו גם אייפד')).passOn, isTrue);
    await tester.tap(find.byKey(const Key('send-to-worker')));
    await tester.pump();
    expect(find.text('הודעה לשירה'), findsOneWidget);
    expect((await say('ועוד שאלה')).passOn, isFalse);
  });

  testWidgets('its answer says when the conversation was loaded again, why and how much; a warm one says nothing', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    _finish(store, to: 'shira', sent: [TextMsg(id: 't:a', ts: kDemoNow, text: 'כן, גם באייפד.')]);
    await tester.pump();
    expect(findShown('נטענה מחדש'), findsNothing);
    store.data!.chats['shira']!.items.whereType<TextMsg>().last.cacheMiss = (reason: 'idle', tokens: 83700);
    store.touch();
    await tester.pump();
    expect(findShown('השיחה נטענה מחדש, כ-84 אלף טוקנים: עברה יותר משעה'), findsOneWidget);
    expect(UiCopy.copy.answerReloaded(84, 'something-new'), contains('הסיבה לא ידועה'));
  });

  test('cache: from hq, and nothing when it is missing', () {
    final f = {'task': 1, 'title': 'x', 'at': 5, 'messages_to': 'w1'};
    expect(FinishedWork.parse(f)!.cache, isNull);
    expect(FinishedWork.parse(f)!.lead, isNull);
    expect(FinishedWork.parse({...f, 'lead': 'yael'})!.lead, 'yael');
    expect(FinishedWork.parse({...f, 'cache': {'tokens': 80000, 'until': 7}})!.cache, (tokens: 80000, until: DateTime.fromMillisecondsSinceEpoch(7)));
    expect(cacheMissOf({'cache_miss': {'reason': 'idle', 'tokens': 5}}), (reason: 'idle', tokens: 5));
    expect(cacheMissOf({'cache_miss': null}), isNull);
  });

  testWidgets('after sending: who has it, neutral, then the way to the answer in that conversation', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    _finish(store, sent: [_sent(Delivery.forwarded, forwarded: (to: 'dana', id: 'm1-fwd', reply: null))]);
    await tester.pump();
    expect(findShown('הועברה לדנה'), findsOneWidget);
    expect(find.text('להודעה'), findsOneWidget);
    expect(find.text(UiCopy.copy.tryAgain2), findsNothing);
    expect(_icon('error'), findsNothing);

    // The answer came: the same row changes.
    store.data!.chats['shira']!.items.whereType<UserMsg>().single.forwarded = (to: 'dana', id: 'm1-fwd', reply: 'a1');
    store.touch();
    await tester.pump();
    await tester.tap(find.text('לתשובה'));
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    expect(tester.widgetList<ChatScreen>(find.byType(ChatScreen)).last.identityId, 'dana');
  });

  testWidgets('"לתשובה" reaches a reply that streamed in as several bubbles: its last one', (tester) async {
    ChatScreen.pendingTarget['dana'] = 'a1';
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'dana'));
    store.data!.chats['dana'] = Conversation(identityId: 'dana', items: [
      TextMsg(id: 't:b1', ts: _at, text: 'בודקת.'),
      TextMsg(id: 't:b2', ts: _at, text: 'עובד גם באייפד.'),
      for (var i = 0; i < 30; i++) TextMsg(id: 'later$i', ts: kDemoNow, text: 'עדכון $i'),
    ])..refs['a1'] = RefMessage(from: 'dana', to: 'owner', body: 'בודקת.\n\nעובד גם באייפד.', ts: _at, textRef: 'b2');
    store.touch();
    for (var i = 0; i < 10; i++) {
      await tester.pump(const Duration(milliseconds: 200));
    }
    expect(findShown('עובד גם באייפד.'), findsOneWidget);
  });

  testWidgets('nobody has it: still red, with another try', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    _finish(store, to: null, sent: [_sent(Delivery.failed)]);
    await tester.pump();
    expect(findShown('לא נמסר'), findsOneWidget);
    expect(find.text(UiCopy.copy.tryAgain2), findsOneWidget);
    expect(_icon('error'), findsOneWidget);
  });

  test('delivery: hq says who has it, never guessed from the id', () {
    final to = {'to': 'dana', 'id': 'm1-fwd', 'reply': null};
    expect(deliveryOf({'state': 'failed', 'forwarded': to}), Delivery.forwarded);
    expect(forwardedOf({'state': 'failed', 'forwarded': to}), (to: 'dana', id: 'm1-fwd', reply: null));
    expect(forwardedOf({'forwarded': {...to, 'reply': 'a1'}})!.reply, 'a1');
    expect(deliveryOf({'id': 'x-fwd', 'state': 'failed', 'forwarded': null}), Delivery.failed);
    // hq's copy first: it was passed on after this device saw it fail; the copy failed after it was passed on.
    expect(furtherDelivery(Delivery.forwarded, Delivery.failed), Delivery.forwarded);
    expect(furtherDelivery(Delivery.failed, Delivery.forwarded), Delivery.failed);
  });

  testWidgets('golden: it answers itself, with its whole conversation and then from its summary', (tester) async {
    final store = await pumpApp(tester, home: const ChatScreen(identityId: 'shira'));
    final sent = [_sent(Delivery.handled), TextMsg(id: 't:a', ts: kDemoNow, text: 'כן, בדקתי גם באייפד.')];
    _finish(store, to: 'shira', lead: 'dana', cache: (tokens: 83400, until: CompanyTime.now().add(const Duration(minutes: 10))), sent: sent);
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/chat/finished-warm.png'));
    _finish(store, to: 'shira', lead: 'dana', sent: sent);
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/chat/finished-answers.png'));
  });

  for (final dark in [false, true]) {
    testWidgets('golden: the server is busy${dark ? ', dark' : ''}', (tester) async {
      final store = await pumpApp(tester, dark: dark, home: const ChatScreen(identityId: 'shira'));
      _finish(store, to: 'shira', lead: 'dana', sent: [
        _sent(Delivery.queued, busy: (state: BusyState.wait, lead: 'dana')),
        UserMsg(id: 'm2', ts: kDemoNow, text: 'ומה עם אנדרואיד?', delivery: Delivery.queued, serverBusy: (state: BusyState.choose, lead: 'dana')),
      ]);
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/chat/finished-busy${dark ? '-dark' : ''}.png'));
    });
  }

  for (final dark in [false, true]) {
    testWidgets('golden: the conversation${dark ? ', dark' : ''}', (tester) async {
      final store = await pumpApp(tester, dark: dark, home: const ChatScreen(identityId: 'shira'));
      _finish(store, sent: [_sent(Delivery.forwarded, forwarded: (to: 'dana', id: 'm1-fwd', reply: 'a1'))]);
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      await expectLater(find.byType(MaterialApp), matchesGoldenFile('goldens/chat/finished${dark ? '-dark' : ''}.png'));
    });
  }
}
