// What a person sees while the app comes up: every frame is read as the words and icons on screen and where they are,
// so "the screen refreshed" is a number, with the request or event that came just before it.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import 'entry_company.dart';

/// How far hq is. Each request has its own time, as on a phone: they never come back together.
class EntryNet {
  EntryNet(this.company, this.clock);
  final EntryCompany company;
  final DateTime Function() clock;
  double slow = 1;

  /// `up`; `down`: no network; `restart`: the proxy answers 502.
  String state = 'up';
  final log = <(DateTime, String)>[];
  final sockets = <EntrySocket>[];
  final asked = <String>[];

  static const _ms = {
    '/api/board': 320, '/api/inbox': 140, '/api/asks': 120, '/api/toggles': 110, '/api/home': 260, '/api/seen': 170, '/api/estimates': 420,
    '/api/messages': 380, '/api/conversations': 150, '/api/tasks': 700, '/api/events': 460, '/api/org/tree': 240, '/api/setup': 210,
  };
  void note(String what) => log.add((clock(), what));

  http.Client client() => MockClient((req) async {
    final path = req.url.path.replaceFirst('/hq', '');
    if (req.method == 'GET') asked.add(path);
    await Future<void>.delayed(Duration(milliseconds: ((_ms[path] ?? 90) * slow).round()));
    if (state == 'down') throw const SocketException('no network');
    if (state == 'restart') return http.Response('', 502);
    if (req.method != 'GET') return http.Response('{}', 200);
    final body = company.get(path, req.url.queryParameters);
    note('GET $path');
    return body == null ? http.Response('{}', 404) : http.Response.bytes(utf8.encode(jsonEncode(body)), 200);
  });

  WebSocketChannel socket(Uri uri) {
    final s = EntrySocket();
    sockets.add(s);
    unawaited(() async {
      await Future<void>.delayed(Duration(milliseconds: (250 * slow).round()));
      if (state != 'up') return s.drop(error: true);
      if (uri.queryParameters.containsKey('after')) {
        for (final e in company.replay()) {
          await Future<void>.delayed(const Duration(milliseconds: 30));
          say(e, on: s);
        }
      }
      s.add({'type': 'live', 'seq': company.seq});
      note('WS live');
    }());
    return s;
  }

  void say(Map<String, dynamic> e, {EntrySocket? on}) {
    (on ?? sockets.last).add({'seq': ++company.seq, 'ts': clock().millisecondsSinceEpoch, ...e});
    note('WS ${e['type']}');
  }

  void drop() {
    for (final s in sockets) {
      s.drop();
    }
    note('WS closed');
  }
}

class EntrySocket implements WebSocketChannel {
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);

  final _in = StreamController<dynamic>();
  bool _over = false;
  void add(Map<String, dynamic> e) {
    if (!_over) _in.add(jsonEncode(e));
  }

  void drop({bool error = false}) {
    if (_over) return;
    _over = true;
    if (error) _in.addError(const SocketException('refused'));
    unawaited(_in.close());
  }

  @override
  Stream<dynamic> get stream => _in.stream;
  @override
  late final WebSocketSink sink = _Sink(this);
  @override
  Future<void> get ready async {}
  @override
  int? get closeCode => null;
  @override
  String? get closeReason => null;
  @override
  String? get protocol => null;
}

class _Sink implements WebSocketSink {
  _Sink(this.s);
  final EntrySocket s;
  @override
  void add(dynamic data) {}
  @override
  void addError(Object error, [StackTrace? stackTrace]) {}
  @override
  Future<void> addStream(Stream<dynamic> stream) async {}
  @override
  Future<void> close([int? closeCode, String? closeReason]) async => s.drop();
  @override
  Future<void> get done async {}
}

/// The words and icons on screen now, each with its place.
class Seen {
  Seen(this.parts, this.spinner);
  factory Seen.now(WidgetTester tester) {
    final parts = <(String, Offset)>[];
    var spinner = false;
    void visit(RenderObject o, Rect clip) {
      if (o is RenderBox && o.hasSize && o.attached) {
        final box = MatrixUtils.transformRect(o.getTransformTo(null), Offset.zero & o.size);
        final dpr = tester.view.devicePixelRatio;
        final at = Rect.fromLTRB(box.left / dpr, box.top / dpr, box.right / dpr, box.bottom / dpr);
        if (o is RenderAbstractViewport || o is RenderClipRect) clip = clip.intersect(at);
        if (o is RenderParagraph && at.overlaps(clip)) {
          parts.add((o.text.toPlainText().replaceAll(RegExp('[\u2066-\u2069\u200e\u200f\u2060]'), ''), Offset(at.left.roundToDouble(), at.top.roundToDouble())));
        }
        if (o is RenderCustomPaint && '${o.painter}'.contains('CircularProgress')) spinner = true;
      }
      if (o is RenderOpacity && o.opacity == 0) return;
      o.visitChildrenForSemantics((c) => visit(c, clip));
    }

    final view = tester.binding.renderViews.first;
    visit(view, Offset.zero & (tester.view.physicalSize / tester.view.devicePixelRatio));
    return Seen(parts, spinner);
  }
  final List<(String, Offset)> parts;
  final bool spinner;

  static bool _words(String s) => RegExp(r'[A-Za-z0-9\u0590-\u05FF]').hasMatch(s);

  /// Something to read: not a bare spinner.
  bool get blank => parts.where((p) => _words(p.$1)).length < 4;
  String get key => '$spinner|${parts.map((p) => '${p.$1}@${p.$2.dx},${p.$2.dy}').join('|')}';
  Set<String> get texts => {for (final p in parts) if (_words(p.$1)) p.$1};

  /// Words that are on both screens, once on each, and moved.
  List<String> movedFrom(Seen old) {
    Map<String, Offset> once(Seen s) {
      final m = <String, Offset>{}, many = <String>{};
      for (final (t, at) in s.parts) {
        if (!_words(t)) continue;
        if (m.containsKey(t)) many.add(t);
        m[t] = at;
      }
      return m..removeWhere((k, _) => many.contains(k));
    }

    final a = once(old), b = once(this);
    return [for (final e in b.entries) if (a[e.key] case final was? when (was - e.value).distance > 1) e.key];
  }
}

class EntryChange {
  EntryChange(this.ms, this.gone, this.came, this.moved, this.blank, this.spinner, this.cause);
  final int ms;
  final Set<String> gone, came;
  final List<String> moved;
  final bool blank, spinner;
  final String cause;
  @override
  String toString() => '  ${ms.toString().padLeft(5)}ms ${blank ? 'BLANK ' : ''}${spinner ? 'SPINNER ' : ''}moved ${moved.length}  +${came.take(5).toList()} -${gone.take(5).toList()}  <- $cause';
}

class EntryRun {
  final changes = <EntryChange>[];
  int blankMs = 0, builds = 0, storeUpdates = 0;

  /// Until the first frame with something to read.
  int? firstMs;

  /// Frames of a page sliding in, which he asked for: not a refresh.
  int sliding = 0;
  int get jumps => changes.where((c) => c.moved.isNotEmpty).length;
  @override
  String toString() => 'changes ${changes.length} (and $sliding frames of a page opening), jumps $jumps, blank ${blankMs}ms, first ${firstMs}ms, widgets rebuilt $builds';
}

bool _pageMoves(WidgetTester tester) => find
    .byType(Navigator)
    .evaluate()
    .map((e) => (e as StatefulElement).state as NavigatorState)
    .any((n) {
      var moving = false;
      n.popUntil((r) {
        moving = r is ModalRoute && r.animation?.status == AnimationStatus.forward;
        return true;
      });
      return moving;
    });

/// Watches the screen for [total] after [enter]. [shots]: a folder that gets a picture of each thing he saw.
Future<EntryRun> watchEntry(WidgetTester tester, EntryNet net, Future<void> Function() enter, {Duration total = const Duration(seconds: 8), String? shots, void Function()? each}) async {
  const step = Duration(milliseconds: 50);
  final run = EntryRun(), from = net.clock();
  Seen? last;
  debugOnRebuildDirtyWidget = (e, _) => run.builds++;
  Future<void> look() async {
    final s = Seen.now(tester), ms = net.clock().difference(from).inMilliseconds;
    if (s.blank) run.blankMs += step.inMilliseconds;
    if (!s.blank) run.firstMs ??= ms;
    if (last != null && last!.key != s.key && _pageMoves(tester)) {
      run.sliding++;
    } else if (last != null && last!.key != s.key) {
      final recent = net.log.where((l) => net.clock().difference(l.$1) <= const Duration(milliseconds: 100)).map((l) => l.$2);
      run.changes.add(EntryChange(ms, last!.texts.difference(s.texts), s.texts.difference(last!.texts), s.movedFrom(last!), s.blank, s.spinner, recent.isEmpty ? '-' : recent.join(', ')));
    }
    if (shots != null && last?.key != s.key) {
      await tester.runAsync(() async {
        final view = tester.binding.renderViews.first;
        final image = await (view.debugLayer! as OffsetLayer).toImage(Offset.zero & tester.view.physicalSize);
        final png = await image.toByteData(format: ui.ImageByteFormat.png);
        image.dispose();
        File('$shots/${ms.toString().padLeft(5, '0')}.png')
          ..createSync(recursive: true)
          ..writeAsBytesSync(png!.buffer.asUint8List());
      });
    }
    last = s;
  }

  try {
    if (tester.binding.rootElement != null) await look();
    await enter();
    await tester.pump();
    await look();
    for (var t = Duration.zero; t < total; t += step) {
      each?.call();
      await tester.pump(step);
      await look();
    }
  } finally {
    debugOnRebuildDirtyWidget = null;
  }
  return run;
}
