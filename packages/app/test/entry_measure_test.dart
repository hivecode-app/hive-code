// What he sees while he comes in to the app, counted frame by frame. Every change on the screen is a line with what
// caused it. The whole matrix, with a picture of each change and a table:
//   ENTRY_ONLY=. ENTRY_OUT=/tmp/entry flutter test test/entry_measure_test.dart
// Without ENTRY_ONLY only the scenarios with a promise in [_promises] run.
import 'dart:io';

import 'package:agent_company/data/backend_select.dart';
import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/main.dart';
import 'package:agent_company/model/company_time.dart';
import 'package:agent_company/native/native_glue.dart';
import 'package:agent_company/ui/nav.dart';
import 'package:agent_company/ui/product/shell.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'helpers.dart' show loadFonts;
import 'support/entry_company.dart';
import 'support/entry_probe.dart';

const _url = 'https://hive.example/hq';
final _start = DateTime(2026, 12, 30, 14, 6);

/// The most changes he may see, and words he was reading that stay where they were.
const _promises = <String, ({int changes, String? stays})>{
  'cold-workspace': (changes: 2, stays: null),
  'notification-cold': (changes: 2, stays: null),
  'notification-warm': (changes: 1, stays: null),
  'hours-workspace': (changes: 1, stays: null),
  'hours-chats': (changes: 1, stays: null),
  'hours-tasks': (changes: 1, stays: null),
  'blip-workspace': (changes: 0, stays: null),
  'blip-chat': (changes: 0, stays: null),
  'offline-workspace': (changes: 3, stays: null),
  'scrolled-tasks': (changes: 2, stays: 'כניסה עם מספר טלפון'),
};

class Entry {
  Entry(this.tester);
  final WidgetTester tester;
  late final EntryNet net;
  Duration skipped = Duration.zero;
  late final DateTime zero;
  int n = 0;

  /// What the app was opened with: a notification's route.
  String? route;

  Future<void> init() async {
    await loadFonts();
    zero = tester.binding.clock.now();
    DateTime now() => _start.add(tester.binding.clock.now().difference(zero)).add(skipped);
    CompanyTime.clock = now;
    net = EntryNet(EntryCompany(_start.millisecondsSinceEpoch), now);
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(const MethodChannel('company/native'), (call) async {
      if (call.method == 'getInitialRoute') {
        final r = route;
        route = null;
        return r;
      }
      return call.method == 'notificationsEnabled' ? true : null;
    });
    tester.view.physicalSize = const Size(360, 780) * 2;
    tester.view.devicePixelRatio = 2;
    SharedPreferences.setMockInitialValues({'language': 'he', 'workspace_term': true, kHqUrl: _url, kHqToken: 't', kHqServer: 'https://hive.example'});
  }

  Future<void> open() async {
    await tester.pumpWidget(AuthGate(key: ValueKey(n++), locale: const Locale('he', 'XW'), hqUrl: _url, initial: HqBackend(baseUrl: _url, token: 't', openSocket: net.socket)));
  }

  Future<void> kill() async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump();
  }

  Future<void> wait(Duration d) async {
    for (var t = Duration.zero; t < d; t += const Duration(milliseconds: 100)) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  void life(AppLifecycleState s) {
    const order = [AppLifecycleState.resumed, AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.paused];
    var at = order.indexOf(tester.binding.lifecycleState ?? AppLifecycleState.resumed);
    final to = order.indexOf(s);
    while (at != to) {
      at += to > at ? 1 : -1;
      tester.binding.handleAppLifecycleStateChanged(order[at]);
    }
  }

  void go(String screen) {
    final shell = tester.element(find.byType(ProductShell));
    switch (screen) {
      case 'workspace':
        NavScope.read(shell).go(AppTab.status);
      case 'chats':
        NavScope.read(shell).go(AppTab.chats);
      case 'tasks':
        NavScope.read(shell).go(AppTab.tasks);
      case 'chat':
        kGlue!.open('/chat/gal');
    }
  }
}

void main() {
  final out = Platform.environment['ENTRY_OUT'];
  final only = Platform.environment['ENTRY_ONLY'];
  final rows = <String>[];
  void scenario(String name, String screen, Future<EntryRun> Function(Entry e, String? shots) body) {
    final id = '$name-$screen';
    if (only == null ? !_promises.containsKey(id) : !RegExp(only).hasMatch(id)) return;
    testWidgets(id, (tester) async {
      AppStore.readPipelineLater = false;
      final e = Entry(tester);
      late EntryRun run;
      await http.runWithClient(() async {
        await e.init();
        await e.open();
        await e.wait(const Duration(seconds: 8));
        run = await body(e, out == null ? null : '$out/$id');
        await e.kill();
        await tester.pump(const Duration(seconds: 70));
      }, () => e.net.client());
      e.life(AppLifecycleState.resumed);
      rows.add('| $name | $screen | ${run.changes.length} | ${run.jumps} | ${run.blankMs} | ${run.firstMs} | ${run.builds} |');
      // ignore: avoid_print
      print('== $id: $run\n${run.changes.join('\n')}');
      CompanyTime.clock = DateTime.now;
      tester.view.reset();
      if (_promises[id] case final promise?) {
        expect(run.changes.length, lessThanOrEqualTo(promise.changes), reason: '$run\n${run.changes.join('\n')}');
        expect(run.changes.where((c) => c.spinner), isEmpty);
        // A process that starts draws one empty frame before anything can be read from the device.
        expect(run.blankMs, lessThanOrEqualTo(id.contains('cold') ? 50 : 0));
        if (promise.stays case final words?) expect([for (final c in run.changes) ...c.moved], isNot(contains(words)));
      }
    }, variant: const TargetPlatformVariant({TargetPlatform.android}));
  }

  Future<EntryRun> cold(Entry e, String? shots, String screen, {double slow = 1, bool later = true, bool notification = false}) async {
    await e.kill();
    if (notification) e.route = '/chat/gal';
    e.skipped = later ? const Duration(hours: 5) : Duration.zero;
    e.net.company.later = later;
    e.net.slow = slow;
    var gone = false;
    return watchEntry(e.tester, e.net, () async {
      await e.open();
    }, total: Duration(seconds: slow > 1 ? 16 : 8), shots: shots, each: () {
      if (gone || notification || screen == 'workspace' || find.byType(ProductShell).evaluate().isEmpty || kGlue == null) return;
      gone = true;
      e.go(screen);
    });
  }

  Future<EntryRun> back(Entry e, String? shots, String screen, {Duration away = const Duration(minutes: 1), double slow = 1, bool later = false, bool notification = false}) async {
    if (!notification) {
      e.go(screen);
      await e.wait(const Duration(seconds: 4));
    }
    e.life(AppLifecycleState.paused);
    await e.tester.pump(const Duration(milliseconds: 100));
    e.skipped = away;
    e.net.company.later = later;
    e.net.slow = slow;
    return watchEntry(e.tester, e.net, () async {
      e.life(AppLifecycleState.resumed);
      if (notification) e.go('chat');
    }, total: Duration(seconds: slow > 1 ? 16 : 8), shots: shots);
  }

  for (final s in ['workspace', 'chats', 'chat', 'tasks']) {
    scenario('cold', s, (e, shots) => cold(e, shots, s));
    scenario('minute', s, (e, shots) => back(e, shots, s));
    scenario('hours', s, (e, shots) => back(e, shots, s, away: const Duration(hours: 5), later: true));
    scenario('slow', s, (e, shots) => back(e, shots, s, away: const Duration(hours: 5), later: true, slow: 6));
    scenario('slowcold', s, (e, shots) => cold(e, shots, s, slow: 6));
    scenario('blip', s, (e, shots) async {
      e.go(s);
      await e.wait(const Duration(seconds: 4));
      return watchEntry(e.tester, e.net, () async {
        e.net.state = 'down';
        e.net.drop();
        Future<void>.delayed(const Duration(milliseconds: 1500), () => e.net.state = 'up');
      }, total: const Duration(seconds: 14), shots: shots);
    });
    // hq stays away: after a while he is told, once, and it stays told while the app keeps trying.
    scenario('offline', s, (e, shots) async {
      e.go(s);
      await e.wait(const Duration(seconds: 4));
      final run = await watchEntry(e.tester, e.net, () async {
        e.net.state = 'down';
        e.net.drop();
      }, total: const Duration(seconds: 25), shots: shots);
      expect(find.textContaining('אין חיבור').evaluate().isNotEmpty || find.textContaining('לא מחובר').evaluate().isNotEmpty, isTrue);
      e.net.state = 'up';
      return run;
    });
    scenario('restart', s, (e, shots) async {
      e.go(s);
      await e.wait(const Duration(seconds: 4));
      return watchEntry(e.tester, e.net, () async {
        e.net.state = 'restart';
        e.net.drop();
        Future<void>.delayed(const Duration(seconds: 6), () => e.net.state = 'up');
      }, total: const Duration(seconds: 20), shots: shots);
    });
  }
  // He is reading, and things happen: a message, an answered question, a task that finished and one that opened.
  for (final s in ['workspace', 'chats', 'chat', 'tasks']) {
    for (final down in [0.0, 300.0]) {
      scenario(down == 0 ? 'reading' : 'scrolled', s, (e, shots) async {
        e.go(s);
        await e.wait(const Duration(seconds: 4));
        if (down > 0) {
          await e.tester.dragFrom(const Offset(180, 420), Offset(0, s == 'chat' ? down : -down));
          await e.wait(const Duration(seconds: 2));
        }
        return watchEntry(e.tester, e.net, () async {
          e.net.company.later = true;
          for (final x in e.net.company.replay()) {
            e.net.say(x);
          }
        }, shots: shots);
      });
    }
  }
  scenario('notification', 'cold', (e, shots) => cold(e, shots, 'chat', notification: true));
  scenario('notification', 'warm', (e, shots) => back(e, shots, 'chat', away: const Duration(hours: 5), later: true, notification: true));

  tearDownAll(() {
    final table = '| entry | screen | changes | jumps | blank ms | first ms | widgets rebuilt |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}\n';
    // ignore: avoid_print
    print(table);
    if (out != null) File('$out/table.md')..createSync(recursive: true)..writeAsStringSync(table);
  });
}
