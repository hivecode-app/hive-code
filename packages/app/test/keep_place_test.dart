import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/store.dart';
import 'package:agent_company/ui/keep_place.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

final _tapped = <String>[];

class _Page extends StatefulWidget {
  const _Page({super.key});
  @override
  State<_Page> createState() => _PageState();
}

class _PageState extends State<_Page> {
  final scroll = KeepPlaceController();
  var rows = [for (var i = 0; i < 30; i++) 'row $i'];
  final tall = <String>{};

  void change(void Function() f) => setState(f);

  @override
  void dispose() {
    scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => MaterialApp(
    home: SingleChildScrollView(
      controller: scroll,
      child: KeepPlace(
        controller: scroll,
        child: Column(children: [
          for (final r in rows)
            KeepMark(
              r,
              key: ValueKey(r),
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: () {
                  _tapped.add(r);
                  if (r == 'fold') setState(() => tall.add(r));
                },
                child: SizedBox(height: tall.contains(r) ? 300 : 60, width: 400, child: Text(r)),
              ),
            ),
        ]),
      ),
    ),
  );
}

void main() {
  Future<_PageState> open(WidgetTester tester, {bool settled = true}) async {
    _tapped.clear();
    await tester.pumpWidget(_Page(key: UniqueKey()));
    if (settled) await tester.pump(const Duration(seconds: 6));
    return tester.state(find.byType(_Page));
  }

  double y(WidgetTester tester, String row) => tester.getTopLeft(find.text(row)).dy;

  Future<void> scrolledTo(WidgetTester tester, _PageState p, double at) async {
    p.scroll.jumpTo(at);
    await tester.pump();
  }

  testWidgets('what comes in and what goes above him does not move what he reads, in the very frame it comes', (tester) async {
    final p = await open(tester);
    await scrolledTo(tester, p, 600);
    final was = y(tester, 'row 12');
    p.change(() => p.rows.insertAll(0, ['new a', 'new b']));
    await tester.pump();
    expect(y(tester, 'row 12'), was);
    p.change(() => p.rows.removeRange(0, 4));
    await tester.pump();
    expect(y(tester, 'row 12'), was);
    p.change(() => p.tall.add('row 3'));
    await tester.pump();
    expect(y(tester, 'row 12'), was);
  });

  testWidgets('a row that moved by itself is not followed', (tester) async {
    final p = await open(tester);
    await scrolledTo(tester, p, 600);
    final was = y(tester, 'row 12');
    p.change(() => p.rows
      ..remove('row 10')
      ..insert(0, 'row 10'));
    await tester.pump();
    expect(y(tester, 'row 12'), was);
  });

  testWidgets('at the top, coming in shows what is new; later it waits above, and is there the next time', (tester) async {
    final p = await open(tester, settled: false);
    p.change(() => p.rows.insert(0, 'first'));
    await tester.pump();
    expect(y(tester, 'first'), 0);

    await tester.pump(const Duration(seconds: 6));
    p.change(() => p.rows.insert(0, 'second'));
    await tester.pump();
    expect(y(tester, 'first'), 0);

    for (final s in [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    await tester.pump();
    expect(y(tester, 'second'), 0);
  });

  testWidgets('what he came in for shows at the top however long it takes to come', (tester) async {
    final store = AppStore(FakeBackend(simulate: false));
    store.backend.updating.value = true;
    await tester.pumpWidget(StoreScope(store: store, version: 0, child: const _Page()));
    final p = tester.state<_PageState>(find.byType(_Page));
    await tester.pump(const Duration(seconds: 9));
    store.backend.updating.value = false;
    p.change(() => p.rows.insert(0, 'first'));
    await tester.pump();
    expect(y(tester, 'first'), 0);
    await tester.pump(const Duration(seconds: 2));
    p.change(() => p.rows.insert(0, 'second'));
    await tester.pump();
    expect(y(tester, 'first'), 0);
  });

  testWidgets('what he opens grows from where he touched', (tester) async {
    final p = await open(tester);
    p.change(() => p.rows.insert(12, 'fold'));
    await tester.pump();
    await scrolledTo(tester, p, 660);
    await tester.pump(const Duration(milliseconds: 400));
    final was = y(tester, 'fold');
    await tester.tapAt(tester.getCenter(find.text('fold')));
    await tester.pump();
    expect(p.tall, {'fold'});
    expect(y(tester, 'fold'), was);
  });

  testWidgets('a tap on something that just moved under his finger is not taken', (tester) async {
    final p = await open(tester);
    await scrolledTo(tester, p, 600);
    p.change(() => p.rows.insert(13, 'new'));
    await tester.pump();
    await tester.tapAt(tester.getCenter(find.text('new')));
    expect(_tapped, isEmpty);
    await tester.pump(const Duration(milliseconds: 310));
    await tester.tapAt(tester.getCenter(find.text('new')));
    expect(_tapped, ['new']);
  });

  testWidgets('a change that moved nothing on his screen takes the tap', (tester) async {
    final p = await open(tester);
    await scrolledTo(tester, p, 600);
    p.change(() => p.rows.insert(0, 'above'));
    await tester.pump();
    await tester.tapAt(tester.getCenter(find.text('row 12')));
    expect(_tapped, ['row 12']);
  });
}
