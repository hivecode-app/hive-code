import 'package:flutter/widgets.dart';

import 'icons.dart';
import 'icons_new.dart';

/// Which icons the screens under it are drawn with: today's, or those of the new design.
class IconSet extends InheritedWidget {
  const IconSet({super.key, required this.fresh, required super.child});
  final bool fresh;

  static IconData? find(BuildContext context, String name) =>
      (context.dependOnInheritedWidgetOfExactType<IconSet>()?.fresh ?? false ? kNewIcons[name] : null) ?? kIcons[name];

  @override
  bool updateShouldNotify(IconSet old) => old.fresh != fresh;
}
