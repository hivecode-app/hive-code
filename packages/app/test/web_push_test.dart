import 'package:agent_company/l10n/app_localizations.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/native/web_push.dart';
import 'package:agent_company/theme/theme.dart';
import 'package:agent_company/theme/tokens.dart';
import 'package:agent_company/ui/product/notifications_settings.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('a tap on a browser notification goes where a phone one does', () {
    expect(webPushRoute(Uri.parse('?chat=eli')), '/chat/eli');
    expect(webPushRoute(Uri.parse('https://app.example.com/?inbox=62')), '/wait/62');
    expect(webPushRoute(Uri.parse('/?inbox=../x')), isNull);
    expect(webPushRoute(Uri.parse('/?pair=ABCD')), isNull);
    expect(webPushRoute(null), isNull);
  });

  test('a browser notification stays while its message is unread, though others in the conversation were read', () {
    ConversationSummary c(String id, int unread) =>
        ConversationSummary(identityId: id, lastLine: '', time: '', unread: unread);
    expect(webPushTags([c('eli', 1), c('dana', 0)], [62]), {'chat-eli', 'inbox-62'});
  });

  Future<void> pump(WidgetTester tester, Widget w) async {
    await tester.pumpWidget(MaterialApp(
      theme: buildTheme(Palette.light),
      localizationsDelegates: AppLocalizations.localizationsDelegates,
      supportedLocales: AppLocalizations.supportedLocales,
      locale: const Locale('en'),
      home: Scaffold(body: w),
    ));
    await tester.pumpAndSettle();
  }

  testWidgets('the browser switch: a failure says so and stays off; a blocked browser says where to allow', (tester) async {
    await pump(tester, ThisDevicePush(web: () async => WebPushState.off, turnOn: () async => throw Exception('no')));
    await tester.tap(find.byKey(const Key('notif-browser')));
    await tester.pumpAndSettle();
    expect(find.text('It did not work. Try again.'), findsOneWidget);
    await pump(tester, ThisDevicePush(key: const Key('b'), web: () async => WebPushState.off, turnOn: () async => WebPushState.denied));
    await tester.tap(find.byKey(const Key('notif-browser')));
    await tester.pumpAndSettle();
    expect(find.textContaining('blocks notifications'), findsOneWidget);
    expect(find.byKey(const Key('notif-browser')), findsNothing);
  });
}
