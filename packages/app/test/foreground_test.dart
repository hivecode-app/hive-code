// Task 3034: every periodic refresh in the app runs only while it is in front (data/foreground.dart). The background
// stops it; back in front it ticks once, for what changed meanwhile, and goes on.
import 'package:agent_company/data/foreground.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('a ForegroundTimer stops in the background and catches up once back in front', (tester) async {
    final binding = tester.binding;
    binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    var ticks = 0;
    final t = ForegroundTimer(const Duration(seconds: 30), () => ticks++);
    addTearDown(t.cancel);

    await tester.pump(const Duration(seconds: 61));
    expect(ticks, 2);

    for (final s in [AppLifecycleState.inactive, AppLifecycleState.hidden]) {
      binding.handleAppLifecycleStateChanged(s);
    }
    expect(t.isActive, isFalse, reason: 'hidden is the background');
    binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await tester.pump(const Duration(minutes: 10));
    expect(ticks, 2, reason: 'nothing runs in the background');

    for (final s in [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      binding.handleAppLifecycleStateChanged(s);
    }
    expect(ticks, 3, reason: 'one tick on coming back');
    await tester.pump(const Duration(seconds: 31));
    expect(ticks, 4);

    // Inactive is still on screen (split screen, the notification shade): it keeps going.
    binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pump(const Duration(seconds: 30));
    expect(ticks, 5);
    binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);

    t.cancel();
    await tester.pump(const Duration(minutes: 1));
    expect(ticks, 5);
  });

  test('which lifecycle states are the front', () {
    expect(AppForeground.of(null), isTrue);
    expect(AppForeground.of(AppLifecycleState.resumed), isTrue);
    expect(AppForeground.of(AppLifecycleState.inactive), isTrue);
    expect(AppForeground.of(AppLifecycleState.hidden), isFalse);
    expect(AppForeground.of(AppLifecycleState.paused), isFalse);
    expect(AppForeground.of(AppLifecycleState.detached), isFalse);
  });
}
