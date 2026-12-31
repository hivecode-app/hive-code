// A project's mark: a circle in its colour with its icon, or the first letter of its name.
import 'package:flutter/services.dart';
import 'package:flutter/material.dart';

import '../data/backend.dart';
import '../theme/tokens.dart';
import 'common.dart';

/// Every Lucide icon, for the marks. A font apart from the app's own icons (it is over ten times larger), read the
/// first time a mark needs it.
class ProjectIconFont extends ChangeNotifier {
  ProjectIconFont._();
  static final instance = ProjectIconFont._();
  static const _family = 'ProjectIcons';

  Map<String, int>? _at;
  bool _failed = false;
  Future<void>? _loading;

  bool get ready => _at != null;
  bool get failed => _failed;

  Future<void> load() => _loading ??= () async {
    try {
      final names = await rootBundle.loadString('assets/lucide-names.txt');
      await (FontLoader(_family)..addFont(rootBundle.load('assets/fonts/ProjectIcons.ttf'))).load();
      _at = {for (final (i, name) in names.trim().split('\n').indexed) name: 0xe000 + i};
      _failed = false;
    } catch (_) {
      _failed = true;
      _loading = null;
    }
    notifyListeners();
  }();

  /// The glyph of [name]; null for a name this version of the app does not have.
  String? glyph(String name) => switch (_at?[name]) { final c? => String.fromCharCode(c), _ => null };
}

class ProjectMark extends StatefulWidget {
  const ProjectMark({super.key, required this.name, this.icon, this.symbol, this.tone, this.size = 40, this.neutral});

  /// As the project is saved: his icon or the letter, else its team's symbol when the app can draw it, else the letter.
  factory ProjectMark.of(CompanyData d, String projectId, {Key? key, double size = 40}) {
    final p = d.projects.where((p) => p.id == projectId).firstOrNull ?? d.project(projectId);
    return ProjectMark(
      key: key,
      name: d.projectName(projectId),
      icon: p?.icon,
      symbol: p?.iconSaved == true ? null : p?.symbol,
      tone: d.projectTone(projectId),
      size: size,
    );
  }

  /// The mark of the project [identityId] leads, whose face it is; null for anyone else.
  static ProjectMark? ofLead(CompanyData d, String identityId, {double size = 40}) {
    final project = d.leads(identityId);
    return project == null ? null : ProjectMark.of(d, project, size: size);
  }

  final String name;

  /// A Lucide name.
  final String? icon;

  /// One of the app's own icons ((theme/icons.dart)), when there is no [icon].
  final String? symbol;
  final String? tone;
  final double size;

  /// The circle and what is in it without the project's colour: one that is not his choice.
  final (Color, Color)? neutral;

  @override
  State<ProjectMark> createState() => _ProjectMarkState();
}

class _ProjectMarkState extends State<ProjectMark> {
  final _font = ProjectIconFont.instance;

  @override
  void initState() {
    super.initState();
    _font.addListener(_changed);
    _need();
  }

  @override
  void didUpdateWidget(ProjectMark old) {
    super.didUpdateWidget(old);
    if (old.icon != widget.icon) _need();
  }

  @override
  void dispose() {
    _font.removeListener(_changed);
    super.dispose();
  }

  void _need() {
    if (widget.icon != null && !_font.ready) _font.load();
  }

  void _changed() => setState(() {});

  @override
  Widget build(BuildContext context) {
    final (fill, ink) = widget.neutral ?? context.p.identity(widget.tone);
    final size = widget.size, icon = widget.icon;
    final glyph = icon == null ? null : _font.glyph(icon);
    final letter = widget.name.trim().characters.firstOrNull ?? '';
    final Widget? inside;
    if (glyph != null) {
      inside = Text(glyph, textScaler: TextScaler.noScaling, textDirection: TextDirection.ltr, style: TextStyle(fontFamily: ProjectIconFont._family, fontSize: size * .6, height: 1, color: ink));
    } else if (icon != null && !_font.ready && !_font.failed) {
      // Still loading: the colour alone, so a letter does not flash before the icon.
      inside = null;
    } else if (widget.symbol != null) {
      inside = Ic(widget.symbol!, size: size * .6, color: ink);
    } else {
      inside = Text(letter, textScaler: TextScaler.noScaling, style: TextStyle(fontFamily: kFont, fontSize: size * .42, fontWeight: FontWeight.w600, height: 1, color: ink));
    }
    return ExcludeSemantics(
      child: Container(width: size, height: size, alignment: Alignment.center, decoration: BoxDecoration(shape: BoxShape.circle, color: fill), child: inside),
    );
  }
}
