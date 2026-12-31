// A short word that floats over the page and goes away by itself.
import 'dart:async';

import 'package:flutter/material.dart';

import '../../native/native_bridge.dart';
import '../common.dart';
import 'kit_theme.dart';
import 'surfaces.dart';

/// Takes [child] away after [time], or when he swipes it aside. The time runs only while it is on the screen (not under
/// another page, not with the app in the background) and no finger is on it. What it says gives a screen reader
/// [Semantics.onDismiss], as a swipe is not possible there.
class KitPassing extends StatefulWidget {
  const KitPassing({super.key, required this.child, required this.onGone, this.onSeen});
  final Widget child;
  final VoidCallback onGone;

  /// The time began: he can see it.
  final VoidCallback? onSeen;

  static const time = Duration(seconds: 5);

  /// With a screen reader, where the system has no time of its own set (Android's "Time to take action").
  static const timeForReader = Duration(seconds: 30);

  @override
  State<KitPassing> createState() => _KitPassingState();
}

class _KitPassingState extends State<KitPassing> {
  static const _step = Duration(milliseconds: 250);
  final _fingers = <int>{};
  late final Timer _clock;
  Duration _passed = Duration.zero;
  Duration? _asked;
  bool _shown = true, _seen = false, _gone = false;

  @override
  void initState() {
    super.initState();
    _clock = Timer.periodic(_step, (_) => _tick());
    unawaited(NativeBridge.instance.timeToAct(KitPassing.time).then((t) => _asked = t));
  }

  @override
  void dispose() {
    _clock.cancel();
    super.dispose();
  }

  void _tick() {
    final app = WidgetsBinding.instance.lifecycleState;
    if (!_shown || _fingers.isNotEmpty || app == AppLifecycleState.hidden || app == AppLifecycleState.paused) return;
    if (!_seen) {
      _seen = true;
      widget.onSeen?.call();
    }
    _passed += _step;
    final asked = _asked, reader = MediaQuery.accessibleNavigationOf(context);
    final time = asked != null && asked > KitPassing.time ? asked : (reader ? KitPassing.timeForReader : KitPassing.time);
    if (_passed >= time) _leave();
  }

  void _leave() {
    if (_gone) return;
    _gone = true;
    _clock.cancel();
    widget.onGone();
  }

  @override
  Widget build(BuildContext context) {
    final here = Visibility.of(context);
    _shown = here && (ModalRoute.isCurrentOf(context) ?? true);
    // In the overlay it would stay over the other tab.
    return Offstage(
      offstage: !here,
      child: Listener(
        onPointerDown: (e) => _fingers.add(e.pointer),
        onPointerUp: (e) => _fingers.remove(e.pointer),
        onPointerCancel: (e) => _fingers.remove(e.pointer),
        child: Dismissible(key: const ValueKey('passing'), resizeDuration: null, onDismissed: (_) => _leave(), child: widget.child),
      ),
    );
  }
}

/// One line, and what he can do about it. [detail] is read out, and shows when the line has room for all of it.
class KitToast extends StatelessWidget {
  const KitToast({super.key, required this.icon, required this.text, required this.onClose, this.detail = '', this.action, this.onAction});
  final String icon, text, detail;
  final String? action;
  final VoidCallback? onAction;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), style = Kt.sub.copyWith(color: k.text, fontFeatures: const [FontFeature.tabularFigures()]);
    final whole = TextSpan(text: text, style: style, children: [if (detail.isNotEmpty) TextSpan(text: ' · $detail', style: TextStyle(color: k.muted))]);
    return Container(
      constraints: const BoxConstraints(maxWidth: 640, minHeight: kKitTouch),
      padding: EdgeInsetsDirectional.only(start: 14, end: action == null ? 14 : 2),
      decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(14), boxShadow: const [BoxShadow(color: Color(0x33101820), offset: Offset(0, 4), blurRadius: 14)]),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        Ic(icon, size: 18, color: k.muted),
        const SizedBox(width: 8),
        Flexible(
          child: Semantics(
            container: true,
            liveRegion: true,
            label: [text, if (detail.isNotEmpty) detail].join('. '),
            onDismiss: onClose,
            excludeSemantics: true,
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 6),
              child: LayoutBuilder(builder: (context, room) {
                final line = TextPainter(text: whole, textDirection: Directionality.of(context), textScaler: MediaQuery.textScalerOf(context), maxLines: 1)..layout();
                final fits = line.width.ceil() <= room.maxWidth;
                line.dispose();
                return fits ? Text.rich(whole) : Text(text, style: style);
              }),
            ),
          ),
        ),
        if (action case final action?)
          KitTap(
            button: true,
            onTap: onAction,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Center(widthFactor: 1, heightFactor: 1, child: Text(action, style: Kt.sub.copyWith(fontWeight: FontWeight.w600, color: onAction == null ? k.muted : k.text))),
            ),
          ),
      ]),
    );
  }
}
