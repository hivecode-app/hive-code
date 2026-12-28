// In the background nothing of the app runs but FCM (PushService on Android). On 09/12/2026 Android killed the app on
// his phone for 7 s of CPU in the background (task 3034): the socket to hq stayed open and carried ~1.5 events a second,
// many of them reloading the whole board, and the screens kept polling every 30 s. Every periodic thing goes through
// here, so going to the background stops it and coming back catches up.
import 'dart:async';

import 'package:flutter/widgets.dart';

abstract final class AppForeground {
  /// In front: resumed, or inactive (still drawn: split screen out of focus, the notification shade, a permission dialog).
  /// Hidden, paused and detached are the background.
  static bool of(AppLifecycleState? s) => switch (s) {
        null || AppLifecycleState.resumed || AppLifecycleState.inactive => true,
        _ => false,
      };

  static bool get now => of(WidgetsBinding.instance.lifecycleState);
}

/// A periodic [tick] that runs only while the app is in front. The background stops it; back in front it ticks at once
/// (what changed meanwhile) and the period starts again.
class ForegroundTimer {
  ForegroundTimer(this.period, this.tick) {
    _life = AppLifecycleListener(onStateChange: (_) => _sync());
    _sync();
  }

  final Duration period;
  final void Function() tick;
  AppLifecycleListener? _life;
  Timer? _timer;
  bool _away = false;

  /// Running now: in front and not cancelled.
  bool get isActive => _timer?.isActive ?? false;

  void _sync() {
    if (_life == null) return;
    if (!AppForeground.now) {
      _timer?.cancel();
      _timer = null;
      _away = true;
      return;
    }
    if (_timer != null) return;
    _timer = Timer.periodic(period, (_) => tick());
    if (_away) {
      _away = false;
      tick();
    }
  }

  void cancel() {
    _timer?.cancel();
    _timer = null;
    _life?.dispose();
    _life = null;
  }
}
