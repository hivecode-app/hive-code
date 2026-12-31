// A page that changes while he looks at it stays where it is: what comes in above the first thing on his screen goes
// above the screen, in the layout that brings it, so no frame shows it moved. The rows say who they are with a
// [KeepMark]; the page scrolls with a [KeepPlaceController], and what it scrolls is in a [KeepPlace].
import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';

import '../data/store.dart' show StoreScope;

class KeepPlaceController extends ScrollController {
  final _marks = <_RenderMark>{};
  _RenderKeepPlace? _place;

  /// He just came in and touched nothing yet: at the top the page shows the top, with what is new on it.
  /// However long what is new takes to come.
  bool _arriving = true;
  Timer? _settle;
  ValueListenable<bool>? _updating;

  void _settleIn(Duration d) {
    _settle?.cancel();
    _settle = Timer(d, () {
      if (_updating?.value != true) _arriving = false;
    });
  }

  void _updated() {
    if (_arriving && _updating?.value == false && _settle?.isActive != true) _settleIn(const Duration(seconds: 1));
  }

  /// What he touched is opening or closing: that is his, and it grows from where he touched.
  final _touching = _Moment(const Duration(milliseconds: 500));

  /// Something under his finger was somewhere else a moment ago: that tap was for what stood there.
  final _moved = _Moment(const Duration(milliseconds: 300));

  /// Where the page slid to from its top by itself. Untouched, it goes back there when he leaves.
  double? _slid;

  void _touched() {
    _arriving = false;
    _touching.start();
    _slid = null;
  }

  void _arrive() {
    _arriving = true;
    _settleIn(const Duration(seconds: 5));
  }

  void _leave() {
    if (_slid != null && hasClients && position.pixels == _slid) jumpTo(0);
    _slid = null;
  }

  @override
  void dispose() {
    _settle?.cancel();
    _touching.end();
    _moved.end();
    super.dispose();
  }

  @override
  ScrollPosition createScrollPosition(ScrollPhysics physics, ScrollContext context, ScrollPosition? oldPosition) =>
      _KeepPosition(this, physics: physics, context: context, oldPosition: oldPosition);
}

class _Moment {
  _Moment(this.length);
  final Duration length;
  Timer? _t;
  bool get on => _t?.isActive ?? false;
  void start() {
    _t?.cancel();
    _t = Timer(length, () {});
  }

  void end() => _t?.cancel();
}

class _KeepPosition extends ScrollPositionWithSingleContext {
  _KeepPosition(this.owner, {required super.physics, required super.context, super.oldPosition});
  final KeepPlaceController owner;

  /// The top of each marked row in the page at the last layout, and where the view was.
  Map<String, double> _tops = const {};
  double _at = 0;

  @override
  double setPixels(double newPixels) {
    final r = super.setPixels(newPixels);
    _at = pixels;
    return r;
  }

  @override
  void forcePixels(double value) {
    super.forcePixels(value);
    _at = pixels;
  }

  Map<String, double> _measure() {
    final place = owner._place;
    if (place == null || !hasPixels) return const {};
    final tops = <String, double>{}, twice = <String>{};
    for (final m in owner._marks) {
      if (!m.attached) continue;
      if (tops.containsKey(m.id)) twice.add(m.id);
      tops[m.id] = MatrixUtils.transformPoint(m.getTransformTo(place), Offset.zero).dy;
    }
    return tops..removeWhere((id, _) => twice.contains(id));
  }

  /// How far the first row on his screen moved. A row that went off by itself (a chat that got a message) is not
  /// followed: another row has to have moved with it.
  double _shift(Map<String, double> now) {
    final seen = [
      for (final e in _tops.entries)
        if (e.value >= _at - 1 && e.value < _at + viewportDimension && now.containsKey(e.key)) (e.value, now[e.key]! - e.value),
    ]..sort((a, b) => a.$1.compareTo(b.$1));
    if (seen.isEmpty) return 0;
    if (!owner._touching.on && seen.any((s) => s.$2.abs() > 1)) owner._moved.start();
    if (owner._touching.on || seen.length == 1) return seen.first.$2;
    return seen.where((s) => seen.where((o) => (o.$2 - s.$2).abs() < 1).length > 1).firstOrNull?.$2 ?? seen.first.$2;
  }

  @override
  bool applyContentDimensions(double minScrollExtent, double maxScrollExtent) {
    final now = _measure(), had = _tops.isNotEmpty && hasContentDimensions, top = _at <= minScrollExtent + 1;
    final shift = had ? _shift(now) : 0.0;
    if (shift.abs() > 0.5 && !(top && owner._arriving)) {
      final to = (_at + shift).clamp(minScrollExtent, maxScrollExtent);
      if (top) owner._slid = to;
      correctPixels(to);
      if (to == _at + shift) owner._moved.end();
    }
    _tops = now;
    _at = pixels;
    return super.applyContentDimensions(minScrollExtent, maxScrollExtent);
  }
}

/// Around everything the scroll view of [controller] scrolls.
class KeepPlace extends StatefulWidget {
  const KeepPlace({super.key, required this.controller, required this.child});
  final KeepPlaceController controller;
  final Widget child;

  @override
  State<KeepPlace> createState() => _KeepPlaceState();
}

class _KeepPlaceState extends State<KeepPlace> {
  late final AppLifecycleListener _life;
  ValueListenable<bool>? get _updating => widget.controller._updating;

  @override
  void initState() {
    super.initState();
    widget.controller
      .._updating = StoreScope.maybeRead(context)?.backend.updating
      .._arrive();
    _updating?.addListener(widget.controller._updated);
    _life = AppLifecycleListener(onHide: () => widget.controller._leave(), onShow: () => widget.controller._arrive());
  }

  @override
  void dispose() {
    _updating?.removeListener(widget.controller._updated);
    _life.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Listener(
    onPointerDown: (_) => widget.controller._touched(),
    onPointerSignal: (_) => widget.controller._touched(),
    child: _KeepScope(controller: widget.controller, child: _KeepBox(widget.controller, child: widget.child)),
  );
}

class _KeepScope extends InheritedWidget {
  const _KeepScope({required this.controller, required super.child});
  final KeepPlaceController controller;
  @override
  bool updateShouldNotify(_KeepScope old) => old.controller != controller;
}

class _KeepBox extends SingleChildRenderObjectWidget {
  const _KeepBox(this.controller, {super.child});
  final KeepPlaceController controller;
  @override
  RenderObject createRenderObject(BuildContext context) => _RenderKeepPlace(controller);
}

class _RenderKeepPlace extends RenderProxyBox {
  _RenderKeepPlace(this.controller) {
    controller._place = this;
  }
  final KeepPlaceController controller;

  @override
  bool hitTest(BoxHitTestResult result, {required Offset position}) {
    if (!controller._moved.on || !size.contains(position)) return super.hitTest(result, position: position);
    return true;
  }
}

/// A row that is the same row wherever the page puts it. Outside a [KeepPlace] it is nothing.
class KeepMark extends SingleChildRenderObjectWidget {
  const KeepMark(this.id, {super.key, super.child});
  final String id;

  @override
  RenderObject createRenderObject(BuildContext context) => _RenderMark(id, context.dependOnInheritedWidgetOfExactType<_KeepScope>()?.controller);

  @override
  void updateRenderObject(BuildContext context, covariant RenderObject renderObject) => (renderObject as _RenderMark).id = id;
}

class _RenderMark extends RenderProxyBox {
  _RenderMark(this.id, this.controller);
  String id;
  final KeepPlaceController? controller;

  @override
  void attach(PipelineOwner owner) {
    super.attach(owner);
    controller?._marks.add(this);
  }

  @override
  void detach() {
    controller?._marks.remove(this);
    super.detach();
  }
}
