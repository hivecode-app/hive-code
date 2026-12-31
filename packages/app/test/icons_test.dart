import 'dart:io';

import 'package:agent_company/theme/icons.dart';
import 'package:agent_company/ui/common.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('an icon with a direction is mirrored in Hebrew, and the ones the screens choose by direction are not', (tester) async {
    Future<bool> mirrored(String name, TextDirection direction) async {
      await tester.pumpWidget(Directionality(textDirection: direction, child: Ic(name)));
      return find.descendant(of: find.byType(Icon), matching: find.byType(Transform)).evaluate().isNotEmpty;
    }

    for (final name in ['send', 'reply', 'forward', 'open_in_new', 'logout', 'list']) {
      expect(await mirrored(name, TextDirection.rtl), isTrue, reason: name);
      expect(await mirrored(name, TextDirection.ltr), isFalse, reason: name);
    }
    for (final name in ['arrow_back', 'arrow_forward', 'chevron_left', 'chevron_right', 'check', 'search', 'help']) {
      expect(await mirrored(name, TextDirection.rtl), isFalse, reason: name);
    }
    for (final file in Directory('lib/ui').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.dart'))) {
      expect(file.readAsStringSync(), isNot(matches(RegExp(r'flipX: true,\s*child: (Ic|IBtn)\('))), reason: '${file.path} mirrors an icon that Ic already mirrors');
    }
  });

  test('a symbol of org.yaml has an icon of its own', () {
    final starter = RegExp(r'^\s*symbol: *(\w+)', multiLine: true).allMatches(File('../../starter/company/org.yaml').readAsStringSync()).map((m) => m[1]!).toSet();
    expect(starter, isNotEmpty);
    const inUse = ['account_tree', 'architecture', 'bolt', 'build', 'call', 'campaign', 'dns', 'domain', 'draw', 'edit', 'explore', 'fitness_center', 'folder_shared', 'forum', 'graphic_eq', 'local_shipping', 'mic', 'receipt_long', 'shield', 'smart_toy', 'storefront', 'travel_explore', 'verified'];
    for (final name in {...starter, ...inUse}) {
      expect(kIcons[name], isNotNull, reason: name);
      expect(kIcons[name], isNot(kIcons['help']), reason: name);
    }
  });

  testWidgets('an unknown symbol shows a question mark', (tester) async {
    await tester.pumpWidget(const Directionality(textDirection: TextDirection.rtl, child: Ic('no_such_symbol')));
    expect(tester.widget<Icon>(find.byType(Icon)).icon, kIcons['help']);
  });
}
