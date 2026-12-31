// A message is read when it was on his screen, not when its conversation opened (task 113): the arrow has the number of
// unread messages below, it goes down as he reaches them, a tap brings the next one and then the end, and a line says
// where the new ones start.
import 'package:agent_company/data/store.dart';
import 'package:agent_company/main.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/chat/chat_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart';

DateTime _at(int minute) => DateTime(2026, 10, 20, 12).add(Duration(minutes: minute));

TextMsg _told(int minute, {String? text, int lines = 6}) =>
    TextMsg(id: 'm$minute', ts: _at(minute), sentAt: _at(minute), text: text ?? [for (var i = 0; i < lines; i++) 'הודעה $minute שורה $i'].join('\n'));

/// Dana's chat with [items], read up to [readTo].
Conversation _chat(AppStore store, List<ChatItem> items, int readTo) {
  final d = store.data!;
  d.waiting.removeWhere((w) => w.from == 'dana');
  return d.chats['dana'] = Conversation(identityId: 'dana', items: items)..readAt = _at(readTo);
}

Future<(AppStore, Conversation)> _open(WidgetTester tester, List<ChatItem> items, int readTo) async {
  final store = await pumpApp(tester, home: const SizedBox());
  final chat = _chat(store, items, readTo);
  await tester.pumpWidget(const SizedBox());
  await _show(tester, store);
  return (store, chat);
}

Future<void> _show(WidgetTester tester, AppStore store) async {
  await tester.pumpWidget(CompanyApp(store: legacyStore(store), themeMode: ThemeMode.light, home: const ChatScreen(identityId: 'dana')));
  await tester.pumpAndSettle();
  expect(tester.takeException(), isNull);
}

final _list = find.descendant(of: find.byType(CustomScrollView), matching: find.byType(Scrollable)).first;
final _arrow = find.byTooltip('למטה');
Finder _number(int n) => find.descendant(of: _arrow, matching: find.text('$n'));
ScrollPosition _position(WidgetTester tester) => tester.state<ScrollableState>(_list).position;
bool _atEnd(WidgetTester tester) => _position(tester).pixels <= _position(tester).minScrollExtent + 1.5;

void main() {
  testWidgets('it opens at the first unread message, under a line; the number goes down as he reaches the rest', (tester) async {
    final (store, chat) = await _open(tester, [for (var i = 1; i <= 20; i++) _told(i)], 10);
    expect(find.text('חדש'), findsOneWidget);
    final line = tester.getRect(find.text('חדש')), view = tester.getRect(_list);
    expect(line.top, inInclusiveRange(view.top, view.top + view.height * 0.3));
    final left = chat.unread.length;
    expect(left, inInclusiveRange(5, 9), reason: 'the ones on screen are read, the rest are not');
    expect(_number(left), findsOneWidget);
    expect(store.data!.conversation('dana')!.unread, left, reason: 'the row and the arrow are one number');

    await tester.drag(_list, const Offset(0, -260));
    await tester.pumpAndSettle();
    expect(chat.unread.length, lessThan(left));
    expect(_number(chat.unread.length), findsOneWidget);

    // Back up, over what he read: the number stays.
    final now = chat.unread.length;
    await tester.drag(_list, const Offset(0, 900));
    await tester.pumpAndSettle();
    expect((chat.unread.length, _number(now).evaluate().length), (now, 1));
  });

  testWidgets('each tap brings the next unread message, nothing is jumped over, and the last tap is the end', (tester) async {
    final (_, chat) = await _open(tester, [for (var i = 1; i <= 20; i++) _told(i), for (var i = 21; i < 60; i++) TextMsg(id: 'n$i', ts: _at(i), text: 'הערה $i\nשורה\nשורה')], 10);
    var taps = 0;
    while (chat.unread.isNotEmpty && taps++ < 15) {
      final before = chat.unread.first.id;
      await tester.tap(_arrow);
      await tester.pumpAndSettle();
      expect(chat.unread.firstOrNull?.id, isNot(before));
    }
    expect(chat.unread, isEmpty);
    expect(_atEnd(tester), isFalse);
    expect(find.descendant(of: _arrow, matching: find.byType(Text)), findsNothing, reason: 'nothing unread: an arrow with no number');
    await tester.tap(_arrow);
    await tester.pumpAndSettle();
    expect(_atEnd(tester), isTrue);
  });

  testWidgets('what is not a message to him has no number: tools, talk between workers, his own, notes', (tester) async {
    final (store, chat) = await _open(tester, [for (var i = 1; i <= 20; i++) _told(i)], 20);
    expect(find.text('חדש'), findsNothing);
    expect(_atEnd(tester), isTrue);
    await tester.drag(_list, const Offset(0, 900));
    await tester.pumpAndSettle();
    chat.items.addAll([
      InternalMsg(id: 'i1', ts: _at(21), from: 'dana', to: 'ido', body: 'תבדוק'),
      UserMsg(id: 'u1', ts: _at(22), text: 'מהמחשב'),
      TextMsg(id: 'note', ts: _at(23), text: 'הערה'),
      TextMsg(id: 't:live', ts: _at(24), text: 'כותבת', streaming: true),
    ]);
    store.touch();
    await tester.pumpAndSettle();
    expect(_arrow, findsOneWidget);
    expect(find.descendant(of: _arrow, matching: find.byType(Text)), findsNothing);
    // The text she was writing is a message now: one.
    (chat.items.last as TextMsg)
      ..streaming = false
      ..sentAt = _at(25);
    store.touch();
    await tester.pumpAndSettle();
    expect(_number(1), findsOneWidget);
    expect(find.text('חדש'), findsNothing, reason: 'the line is for what waited when he came');
  });

  testWidgets('a long message is read when it fills the screen or its end shows, not when its start does', (tester) async {
    final (_, chat) = await _open(tester, [for (var i = 1; i <= 6; i++) _told(i), _told(7, lines: 39)], 6);
    expect(chat.unread.length, 1);
    expect(_number(1), findsOneWidget);
    await tester.drag(_list, const Offset(0, -200));
    await tester.pumpAndSettle();
    expect(chat.unread, isEmpty, reason: 'it fills the screen');
  });

  testWidgets('nobody looks: nothing is read; when he is back it is at the first new message', (tester) async {
    final (store, chat) = await _open(tester, [for (var i = 1; i <= 20; i++) _told(i)], 20);
    store.backend.setVisible(false);
    chat.items.addAll([for (var i = 21; i <= 30; i++) _told(i)]);
    store.touch();
    await tester.pumpAndSettle();
    expect(chat.unread.length, 10);
    store.backend.setVisible(true);
    await tester.pumpAndSettle();
    expect(find.text('חדש'), findsOneWidget);
    expect(find.textContaining('הודעה 21 שורה 0'), findsOneWidget);
    expect(chat.unread.length, inInclusiveRange(5, 9));
    expect(_number(chat.unread.length), findsOneWidget);
  });

  testWidgets('under another screen nothing is read', (tester) async {
    final (store, chat) = await _open(tester, [for (var i = 1; i <= 20; i++) _told(i)], 20);
    final nav = tester.state<NavigatorState>(find.byType(Navigator).last);
    showDialog<void>(context: nav.context, builder: (_) => const SizedBox()).ignore();
    await tester.pumpAndSettle();
    chat.items.add(_told(21, lines: 1));
    store.touch();
    await tester.pumpAndSettle();
    expect(chat.unread.length, 1);
    nav.pop();
    await tester.pumpAndSettle();
    expect(chat.unread, isEmpty);
  });

  testWidgets('the history loads again while he reads: the line stays before the first new message', (tester) async {
    final (store, chat) = await _open(tester, [for (var i = 1; i <= 20; i++) _told(i)], 10);
    expect(chat.readAt!.isAfter(_at(10)), isTrue);
    final top = tester.getRect(find.textContaining('הודעה 11 שורה 0')).top, line = tester.getRect(find.text('חדש')).top;
    store.data!.chats['dana'] = Conversation(identityId: 'dana', items: [for (var i = 1; i <= 20; i++) _told(i)])..continueFrom(chat);
    store.touch();
    await tester.pumpAndSettle();
    expect(tester.getRect(find.text('חדש')).top, line);
    expect(tester.getRect(find.textContaining('הודעה 11 שורה 0')).top, top);
  });

  testWidgets('a reply in several texts: the arrow never goes back up to the ones he passed', (tester) async {
    final last = TextMsg(id: 't:b', ts: _at(30), sentAt: _at(31), text: 'הסוף של התשובה')..firstId = 't:a';
    final (_, chat) = await _open(tester, [
      _told(1),
      TextMsg(id: 't:a', ts: _at(2), text: 'תחילת התשובה'),
      for (var i = 3; i < 25; i++) TextMsg(id: 'n$i', ts: _at(i), text: 'הערה $i\nשורה\nשורה'),
      last,
    ], 1);
    expect(find.textContaining('תחילת התשובה'), findsOneWidget, reason: 'it opens at the first text');
    await tester.drag(_list, const Offset(0, -900));
    await tester.pumpAndSettle();
    expect(chat.unread, [last]);
    await tester.tap(_arrow);
    await tester.pumpAndSettle();
    expect(find.textContaining('הסוף של התשובה'), findsOneWidget);
    expect(chat.unread, isEmpty);
  });

  testWidgets('he went over unread messages to the end: the arrow points up to them, with the same number', (tester) async {
    final (store, chat) = await _open(tester, [for (var i = 1; i <= 20; i++) _told(i)], 5);
    _position(tester).jumpTo(_position(tester).minScrollExtent);
    await tester.pumpAndSettle();
    final left = chat.unread.length;
    expect(left, greaterThan(5));
    expect(store.data!.conversation('dana')!.unread, left);
    final up = find.byTooltip('להודעות שלא נקראו');
    expect(find.descendant(of: up, matching: find.text('$left')), findsOneWidget);
    await tester.tap(up);
    await tester.pumpAndSettle();
    expect(chat.unread.length, lessThan(left));
    expect(_number(chat.unread.length), findsOneWidget);
  });

  testWidgets('he was away and the new messages land after he is back: the line is before them, not where it was', (tester) async {
    final (store, chat) = await _open(tester, [for (var i = 1; i <= 4; i++) _told(i, lines: 2)], 3);
    expect(chat.unread, isEmpty);
    expect(find.text('חדש'), findsOneWidget);
    store.backend.setVisible(false);
    await tester.pumpAndSettle();
    store.backend.setVisible(true);
    await tester.pumpAndSettle();
    store.data!.chats['dana'] = Conversation(identityId: 'dana', items: [for (var i = 1; i <= 5; i++) _told(i, lines: 2)])..continueFrom(chat);
    store.touch();
    await tester.pumpAndSettle();
    final line = tester.getRect(find.text('חדש')).top;
    expect(line, greaterThan(tester.getRect(find.textContaining('הודעה 4 שורה 0')).top));
    expect(line, lessThan(tester.getRect(find.textContaining('הודעה 5 שורה 0')).top));
  });

  testWidgets('a reload at the end does not pull him up to messages he went over', (tester) async {
    final (store, chat) = await _open(tester, [for (var i = 1; i <= 20; i++) _told(i)], 5);
    _position(tester).jumpTo(_position(tester).minScrollExtent);
    await tester.pumpAndSettle();
    final left = chat.unread.length;
    store.data!.chats['dana'] = Conversation(identityId: 'dana', items: [for (var i = 1; i <= 20; i++) _told(i)])..continueFrom(chat);
    store.touch();
    await tester.pumpAndSettle();
    expect((_atEnd(tester), store.data!.chats['dana']!.unread.length), (true, left));
  });
}
