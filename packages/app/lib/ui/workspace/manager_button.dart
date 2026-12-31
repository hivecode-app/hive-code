// The main manager from anywhere: a button that floats over every page of the new design that has no conversation of
// its own on it, and records straight to them.
import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';

import '../../data/backend.dart';
import '../../data/manager_talk.dart';
import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../common.dart';
import '../kit/kit.dart';
import '../nav.dart';

String? _manager(BuildContext context) {
  final d = StoreScope.of(context).data;
  return d != null && d.switchOn(CompanyData.kNewDesign) && d.identities.containsKey(d.managerId) ? d.managerId : null;
}

/// The room a list leaves at its end, so its last row can scroll clear of the button.
double managerGap(BuildContext context) => _manager(context) == null ? 0 : 92;

/// Ends [child] above the button, on a page inside [WithManager.page] that has no safe area of its own.
class AboveManager extends StatelessWidget {
  const AboveManager({super.key, required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) => SafeArea(left: false, top: false, right: false, bottom: _manager(context) != null, child: child);
}

class WithManager extends StatelessWidget {
  const WithManager({super.key, required this.child, this.aboveComposer = false}) : _page = false;

  /// Around a whole page that leaves no room for the button by itself: its safe area ends above it.
  const WithManager.page({super.key, required this.child}) : _page = true, aboveComposer = false;
  final Widget child;
  final bool _page;

  /// A composer stands under [child], and keeps clear of the screen's edge by itself.
  final bool aboveComposer;

  @override
  Widget build(BuildContext context) {
    final id = _manager(context), media = MediaQuery.of(context), safe = aboveComposer ? 0.0 : media.padding.bottom;
    // The room a list leaves is counted from the screen's edge, so the list has to end where the button does.
    if (id != null && !_page && safe > 0) return SafeArea(left: false, top: false, right: false, child: WithManager(child: child));
    return Stack(fit: StackFit.expand, children: [
      _page ? MediaQuery(data: media.copyWith(padding: media.padding.copyWith(bottom: safe + managerGap(context))), child: child) : child,
      if (id != null) PositionedDirectional(end: 16, bottom: 16 + math.max(safe, media.viewInsets.bottom), child: ManagerButton(id)),
    ]);
  }
}

/// Hold it and speak, and letting go sends it to the main manager. Sideways cancels, up goes on without the finger, and
/// so does a tap. What he says shows in [_Talk], over whatever page he is on.
class ManagerButton extends StatefulWidget {
  const ManagerButton(this.id, {super.key});
  final String id;

  static const size = 70.0;

  @override
  State<ManagerButton> createState() => _ManagerButtonState();
}

class _ManagerButtonState extends State<ManagerButton> {
  static const _tap = Duration(milliseconds: 300);
  static const _aside = 96.0, _up = 72.0;
  static OverlayEntry? _shown;

  final _talk = ManagerTalk.instance;
  int? _finger;
  Offset _from = Offset.zero;
  Duration _downAt = Duration.zero;

  @override
  void dispose() {
    // The page went away under his finger.
    if (_finger != null) WidgetsBinding.instance.addPostFrameCallback((_) => _talk.lock());
    super.dispose();
  }

  void _start({bool locked = false}) {
    if (_talk.recording || _talk.phase == TalkPhase.sending) return;
    final box = context.findRenderObject()! as RenderBox, overlay = Overlay.of(context, rootOverlay: true);
    final screen = overlay.context.findRenderObject()! as RenderBox;
    final at = box.localToGlobal(Offset.zero, ancestor: screen);
    final rtl = Directionality.of(context) == TextDirection.rtl;
    final end = rtl ? at.dx : screen.size.width - at.dx - box.size.width, bottom = screen.size.height - at.dy - box.size.height;
    final started = _talk.start(StoreScope.read(context), widget.id, locked: locked);
    // A refusal comes after the permission prompt ended the press, and the bubble with it.
    unawaited(started.then((_) => _talk.phase == TalkPhase.failed && _shown == null && overlay.mounted ? _show(overlay, end, bottom) : null));
    if (_talk.phase == TalkPhase.off) return;
    _show(overlay, end, bottom);
    HapticFeedback.mediumImpact();
  }

  void _show(OverlayState overlay, double end, double bottom) {
    _shown?.remove();
    final entry = _shown = OverlayEntry(builder: (_) => _Talk(end: end, bottom: bottom));
    overlay.insert(entry);
    void gone() {
      if (_talk.phase != TalkPhase.off) return;
      _talk.removeListener(gone);
      if (identical(_shown, entry)) {
        entry.remove();
        _shown = null;
      }
    }

    _talk.addListener(gone);
  }

  void _down(PointerDownEvent e) {
    if (_finger != null || e.buttons != kPrimaryButton) return;
    _finger = e.pointer;
    _from = e.position;
    _downAt = e.timeStamp;
    _Talk.drag.value = (0, 0);
    _start();
  }

  void _move(PointerMoveEvent e) {
    if (e.pointer != _finger || _talk.phase != TalkPhase.held) return;
    final d = e.position - _from, inward = Directionality.of(context) == TextDirection.rtl ? d.dx : -d.dx;
    final aside = (inward / _aside).clamp(0.0, 1.0), up = (-d.dy / _up).clamp(0.0, 1.0);
    _Talk.drag.value = aside >= up ? (aside, 0) : (0, up);
    if (aside < 1 && up < 1) return;
    _finger = null;
    HapticFeedback.selectionClick();
    aside == 1 ? _talk.cancel() : _talk.lock();
  }

  void _release(PointerEvent e) {
    if (e.pointer != _finger) return;
    _finger = null;
    if (_talk.phase != TalkPhase.held) return;
    // The system took the touch away; before the microphone is on, that is its permission prompt.
    if (e is PointerCancelEvent) return _talk.ready ? _talk.lock() : _talk.cancel();
    e.timeStamp - _downAt < _tap ? _talk.lock() : _talk.send();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    return Semantics(
      button: true,
      label: l.talkTo(StoreScope.of(context).data!.who(widget.id).name),
      onTap: () => _start(locked: true),
      child: Listener(
        behavior: HitTestBehavior.opaque,
        onPointerDown: _down,
        onPointerMove: _move,
        onPointerUp: _release,
        onPointerCancel: _release,
        child: ListenableBuilder(listenable: _talk, builder: (_, mark) => Opacity(opacity: _talk.phase == TalkPhase.locked ? 0 : 1, child: mark), child: const _Mark()),
      ),
    );
  }
}

/// The microphone in a cell of the hive: the main manager, without a name.
class _Mark extends StatelessWidget {
  const _Mark();

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return SizedBox.square(
      dimension: ManagerButton.size,
      child: DecoratedBox(
        decoration: ShapeDecoration(color: k.ink, shape: const _Cell(), shadows: _lift),
        child: Center(child: Ic('mic', size: 29, color: k.onInk)),
      ),
    );
  }
}

/// A cell of a honeycomb, standing on its point, with soft corners.
class _Cell extends OutlinedBorder {
  const _Cell();

  @override
  Path getOuterPath(Rect rect, {TextDirection? textDirection}) {
    const round = .14;
    final r = rect.height / 2;
    final corners = [for (var i = 0; i < 6; i++) rect.center + Offset.fromDirection(math.pi / 3 * i - math.pi / 2, r)];
    final path = Path();
    for (var i = 0; i < 6; i++) {
      final at = corners[i], into = Offset.lerp(at, corners[(i + 5) % 6], round)!, out = Offset.lerp(at, corners[(i + 1) % 6], round)!;
      i == 0 ? path.moveTo(into.dx, into.dy) : path.lineTo(into.dx, into.dy);
      path.quadraticBezierTo(at.dx, at.dy, out.dx, out.dy);
    }
    return path..close();
  }

  @override
  Path getInnerPath(Rect rect, {TextDirection? textDirection}) => getOuterPath(rect);
  @override
  void paint(Canvas canvas, Rect rect, {TextDirection? textDirection}) {}
  @override
  OutlinedBorder copyWith({BorderSide? side}) => this;
  @override
  ShapeBorder scale(double t) => this;
}

const _lift = [BoxShadow(color: Color(0x33101820), offset: Offset(0, 4), blurRadius: 14)];

/// Around a composer at the bottom of a page: the bubble stays above it, so he can still write while it is locked.
class ComposerSpace extends StatefulWidget {
  const ComposerSpace({super.key, required this.child});
  final Widget child;

  static final _height = ValueNotifier(0.0);

  /// Of the composer on the page in front; 0 when it has none. What floats over the page stands above it.
  static ValueListenable<double> get height => _height;
  static final _all = <_ComposerSpaceState>[];

  static void _look() => WidgetsBinding.instance.addPostFrameCallback((_) {
    _height.value = _all.where((s) => s._onTop).lastOrNull?._size ?? 0;
  });

  @override
  State<ComposerSpace> createState() => _ComposerSpaceState();
}

class _ComposerSpaceState extends State<ComposerSpace> {
  bool _onTop = true;
  double _size = 0;

  @override
  void initState() {
    super.initState();
    ComposerSpace._all.add(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _onTop = ModalRoute.isCurrentOf(context) ?? true;
    ComposerSpace._look();
  }

  @override
  void dispose() {
    ComposerSpace._all.remove(this);
    ComposerSpace._look();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => _Measured((height) {
    _size = height;
    ComposerSpace._look();
  }, child: widget.child);
}

class _Measured extends SingleChildRenderObjectWidget {
  const _Measured(this.onHeight, {super.child});
  final ValueChanged<double> onHeight;

  @override
  _RenderMeasured createRenderObject(BuildContext context) => _RenderMeasured(onHeight);
  @override
  void updateRenderObject(BuildContext context, _RenderMeasured box) => box.onHeight = onHeight;
}

class _RenderMeasured extends RenderProxyBox {
  _RenderMeasured(this.onHeight);
  ValueChanged<double> onHeight;

  @override
  void performLayout() {
    super.performLayout();
    onHeight(size.height);
  }
}

/// The bubble with what he says, and what he can do meanwhile. It stands where the button is, in the overlay, so it
/// stays when he moves to another page.
class _Talk extends StatelessWidget {
  const _Talk({required this.end, required this.bottom});
  final double end, bottom;

  /// How far the finger went to cancel, and to lock, 0..1.
  static final drag = ValueNotifier<(double, double)>((0, 0));

  @override
  Widget build(BuildContext context) {
    final talk = ManagerTalk.instance, screen = MediaQuery.of(context);
    final width = (screen.size.width - end - 16).clamp(0.0, 420.0);
    return ValueListenableBuilder(
      valueListenable: ComposerSpace._height,
      builder: (context, composer, child) => PositionedDirectional(
        end: end,
        bottom: [bottom, screen.viewInsets.bottom + 16, if (composer > 0) math.max(screen.viewInsets.bottom, screen.padding.bottom) + composer + 10].reduce(math.max),
        width: width,
        child: child!,
      ),
      child: Material(
        type: MaterialType.transparency,
        child: ListenableBuilder(
          listenable: Listenable.merge([talk, drag]),
          builder: (context, _) => ListenableBuilder(
            listenable: talk.live ?? drag,
            builder: (context, _) => switch (talk.phase) {
              TalkPhase.off => const SizedBox.shrink(),
              TalkPhase.held => _held(context, talk),
              TalkPhase.locked => _locked(context, talk),
              // Above the button, which is free for the next one.
              final phase => Padding(
                padding: const EdgeInsets.only(bottom: ManagerButton.size + 10),
                child: phase == TalkPhase.sending || phase == TalkPhase.sent || phase == TalkPhase.waiting ? _after(context, talk) : _notSent(context, talk),
              ),
            },
          ),
        ),
      ),
    );
  }

  Widget _held(BuildContext context, ManagerTalk talk) {
    final k = Kit.of(context), l = AppLocalizations.of(context);
    final (aside, up) = drag.value;
    final leaving = Color.lerp(k.muted, k.red, aside)!;
    return Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Row(crossAxisAlignment: CrossAxisAlignment.end, spacing: 10, children: [
        Expanded(child: _Bubble(child: _Words(talk))),
        Container(
          width: 48,
          margin: const EdgeInsetsDirectional.only(end: (ManagerButton.size - 48) / 2),
          padding: const EdgeInsets.symmetric(vertical: 10),
          decoration: BoxDecoration(borderRadius: BorderRadius.circular(99), color: Color.lerp(k.surface, k.tonal, up), boxShadow: _lift),
          child: Column(spacing: 6, children: [
            Ic('lock', size: 20, color: k.text),
            Transform.translate(offset: Offset(0, -6 * up), child: Ic('arrow_upward', size: 18, color: k.muted)),
          ]),
        ),
      ]),
      const SizedBox(height: 10),
      Row(spacing: 10, children: [
        Expanded(
          child: _Bubble(
            round: true,
            child: Row(children: [
              _Time(talk),
              const Spacer(),
              Ic('close', size: 18, color: leaving),
              const SizedBox(width: 6),
              Text(l.talkSlideCancel, style: Kt.sub.copyWith(color: leaving)),
            ]),
          ),
        ),
        Transform.scale(scale: 1.12, child: const _Mark()),
      ]),
    ]);
  }

  Widget _locked(BuildContext context, ManagerTalk talk) {
    final k = Kit.of(context), l = AppLocalizations.of(context);
    return _Bubble(
      child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        _Words(talk),
        const SizedBox(height: 12),
        Row(children: [
          _Round('close', label: l.talkDrop, color: k.tonal, ink: k.text, onTap: talk.cancel),
          const SizedBox(width: 14),
          _Time(talk),
          const SizedBox(width: 10),
          Ic('lock', size: 16, color: k.muted, semantic: l.talkLocked),
          const Spacer(),
          _Round('send', label: l.send, color: k.ink, ink: k.onInk, onTap: talk.ready ? talk.send : null),
        ]),
      ]),
    );
  }

  void _toChat(BuildContext context, ManagerTalk talk) {
    talk.hide();
    Nav.chat(context, talk.to);
  }

  Widget _notSent(BuildContext context, ManagerTalk talk) {
    final l = AppLocalizations.of(context), kept = talk.phase == TalkPhase.kept;
    return Align(
      alignment: AlignmentDirectional.centerEnd,
      heightFactor: 1,
      child: KitPassing(
        onGone: talk.hide,
        child: KitToast(
          icon: talk.phase == TalkPhase.nothing ? 'mic_off' : 'error',
          text: switch (talk.phase) { TalkPhase.nothing => l.noSpeechDetected, TalkPhase.failed => talk.problem, _ => l.talkKept },
          action: kept ? l.openChat : null,
          onAction: kept ? () => _toChat(context, talk) : null,
          onClose: talk.hide,
        ),
      ),
    );
  }

  Widget _after(BuildContext context, ManagerTalk talk) {
    final k = Kit.of(context), l = AppLocalizations.of(context), sending = talk.phase == TalkPhase.sending;
    final said = talk.sentText.isNotEmpty ? talk.sentText : talk.live?.text ?? '';
    return _Bubble(
      child: KitTap(
        minHeight: 0,
        onTap: sending ? null : () => _toChat(context, talk),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 6, children: [
          if (said.isNotEmpty) Text(said, maxLines: 3, overflow: TextOverflow.ellipsis, textDirection: firstStrongDirection(said), style: Kt.body.copyWith(color: k.text)),
          Semantics(
            liveRegion: true,
            child: Row(spacing: 6, children: [
              if (sending)
                SizedBox.square(dimension: 14, child: CircularProgressIndicator(strokeWidth: 2, color: k.muted))
              else
                Ic(talk.phase == TalkPhase.sent ? 'check' : 'schedule', size: 16, color: k.muted),
              Expanded(
                child: Text(
                  switch (talk.phase) {
                    TalkPhase.sending => l.talkSending,
                    TalkPhase.sent => l.talkSent,
                    _ => l.waitingConnection,
                  },
                  style: Kt.sub.copyWith(color: k.muted),
                ),
              ),
            ]),
          ),
        ]),
      ),
    );
  }
}

class _Bubble extends StatelessWidget {
  const _Bubble({required this.child, this.round = false});
  final Widget child;
  final bool round;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Container(
      constraints: BoxConstraints(minHeight: round ? 48 : 0),
      padding: round ? const EdgeInsets.symmetric(horizontal: 18, vertical: 10) : const EdgeInsets.all(16),
      decoration: BoxDecoration(color: k.surface, borderRadius: BorderRadius.circular(round ? 99 : 22), border: Border.all(color: k.line), boxShadow: _lift),
      child: child,
    );
  }
}

/// What was heard so far; the words that may still change are lighter, and the last ones are always in sight.
class _Words extends StatelessWidget {
  const _Words(this.talk);
  final ManagerTalk talk;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), l = AppLocalizations.of(context), live = talk.live, style = Kt.body.copyWith(fontSize: 16, color: k.text);
    final broken = live != null && (live.failed || live.reconnecting);
    return Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 6, children: [
      if (live == null || live.text.isEmpty)
        Text(l.talkSpeak, style: style.copyWith(color: k.muted))
      else
        ConstrainedBox(
          constraints: BoxConstraints(maxHeight: MediaQuery.textScalerOf(context).scale(16) * 1.45 * 6),
          child: SingleChildScrollView(
            reverse: true,
            child: Text.rich(
              TextSpan(children: [
                TextSpan(text: live.settled),
                if (live.settled.isNotEmpty && live.interim.isNotEmpty) const TextSpan(text: ' '),
                TextSpan(text: live.interim, style: TextStyle(color: k.muted)),
              ]),
              style: style,
              textDirection: firstStrongDirection(live.text),
            ),
          ),
        ),
      if (broken) Text(live.reconnecting ? l.liveTextReconnecting : l.liveTextStopped, style: Kt.small.copyWith(color: k.muted)),
    ]);
  }
}

class _Time extends StatelessWidget {
  const _Time(this.talk);
  final ManagerTalk talk;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Row(mainAxisSize: MainAxisSize.min, spacing: 8, children: [
      Container(width: 10, height: 10, decoration: BoxDecoration(shape: BoxShape.circle, color: talk.ready ? k.red : k.tonal)),
      Text('${talk.seconds ~/ 60}:${(talk.seconds % 60).toString().padLeft(2, '0')}', style: Kt.strong.copyWith(color: k.text, fontFeatures: const [FontFeature.tabularFigures()])),
    ]);
  }
}

class _Round extends StatelessWidget {
  const _Round(this.icon, {required this.label, required this.color, required this.ink, required this.onTap});
  final String icon, label;
  final Color color, ink;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => Material(
    color: color,
    shape: const CircleBorder(),
    child: KitTap(radius: 99, minHeight: 48, button: true, label: label, onTap: onTap, child: SizedBox.square(dimension: 48, child: Center(child: Ic(icon, size: 22, color: ink)))),
  );
}
