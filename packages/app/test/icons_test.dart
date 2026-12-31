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

  testWidgets('a team symbol of org.yaml keeps its icon, and an unknown one shows a question mark', (tester) async {
    for (final name in ['account_tree', 'local_shipping', 'architecture', 'campaign', 'no_such_symbol']) {
      await tester.pumpWidget(Directionality(textDirection: TextDirection.rtl, child: Ic(name)));
      expect(tester.widget<Icon>(find.byType(Icon)).icon, kIcons[name] ?? kIcons['help'], reason: name);
    }
  });
}
