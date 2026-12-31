// Choosing a project's icon: suggestions from its name, others from a description, or the letter of its name.
import 'package:flutter/material.dart';

import '../l10n/app_localizations.dart';
import 'kit/kit.dart';
import 'project_mark.dart';

/// Icons in the sheet, beside the letter: as many as hq asks for.
const _kIcons = 8;

/// Lucide names for a description, or for what is known of the project when there is none; null when they did not come.
typedef SuggestIcons = Future<List<String>?> Function(String? description);

/// [chosen] is false while neither an icon nor the letter was saved and the circle shows something else.
/// [onPick] saves the choice (null: the letter) and says whether it was saved; then the sheet closes.
Future<void> showIconPicker(
  BuildContext context, {
  required String name,
  required String? tone,
  required String? icon,
  bool chosen = true,
  required SuggestIcons suggest,
  required Future<bool> Function(String? icon) onPick,
}) => showKitSheet<void>(
  context,
  title: AppLocalizations.of(context).iconTitle(name),
  children: [_Picker(name: name, tone: tone, icon: icon, chosen: chosen, suggest: suggest, onPick: onPick)],
);

class _Picker extends StatefulWidget {
  const _Picker({required this.name, required this.tone, required this.icon, required this.chosen, required this.suggest, required this.onPick});
  final String name;
  final String? tone, icon;
  final bool chosen;
  final SuggestIcons suggest;
  final Future<bool> Function(String? icon) onPick;

  @override
  State<_Picker> createState() => _PickerState();
}

class _PickerState extends State<_Picker> {
  final _text = TextEditingController();
  late String? _picked = widget.icon;
  late bool _chosen = widget.chosen;
  List<String> _icons = const [];
  String? _asked;
  bool _loading = true, _failed = false, _saving = false, _notSaved = false;
  int _turn = 0;

  @override
  void initState() {
    super.initState();
    ProjectIconFont.instance.load();
    _ask(null);
  }

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _ask(String? description) async {
    final turn = ++_turn;
    setState(() { _asked = description; _loading = true; _failed = false; });
    List<String>? got;
    try { got = await widget.suggest(description); } catch (_) { /* the same as no answer: he can try again */ }
    if (!mounted || turn != _turn) return;
    setState(() {
      _loading = false;
      _failed = got == null || got.isEmpty;
      if (!_failed) _icons = got!;
    });
  }

  void _describe() {
    final text = _text.text.trim();
    if (text.isEmpty) return;
    FocusScope.of(context).unfocus();
    _ask(text);
  }

  Future<void> _pick(String? icon) async {
    if (_saving) return;
    final before = (_picked, _chosen);
    setState(() { _picked = icon; _chosen = true; _saving = true; _notSaved = false; });
    final saved = await widget.onPick(icon);
    if (!mounted) return;
    if (saved) {
      Navigator.of(context).pop();
    } else {
      setState(() { _picked = before.$1; _chosen = before.$2; _saving = false; _notSaved = true; });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), k = Kit.of(context);
    final now = widget.icon, idle = (k.tonal, k.text);
    final icons = [?now, ..._icons.where((i) => i != now)].take(_kIcons).toList();
    Widget choice(String? icon) {
      final on = _chosen && _picked == icon;
      return Semantics(
        selected: on,
        label: icon == null ? l.iconLetter : icon.replaceAll('-', ' '),
        child: KitTap(
          key: ValueKey('icon:${icon ?? 'letter'}'),
          button: true,
          radius: 24,
          onTap: () => _pick(icon),
          child: ProjectMark(name: widget.name, tone: widget.tone, icon: icon, size: 48, neutral: on ? null : idle),
        ),
      );
    }

    final large = MediaQuery.textScalerOf(context).scale(1) > 1.4;
    final field = KitField(key: const Key('icon-text'), controller: _text, hint: l.iconExample, onSubmitted: (_) => _describe());
    final send = ListenableBuilder(listenable: _text, builder: (_, _) => KitButton(l.iconSuggest, onTap: _loading || _text.text.trim().isEmpty ? null : _describe));
    final (line, ink) = _notSaved ? (l.iconNotSaved, k.red) : _failed ? (l.iconNone, k.text) : _loading ? (l.iconLooking, k.muted) : (l.iconDescribe, k.muted);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      const SizedBox(height: 16),
      // Every place is kept from the start, and so is the line's below, so that nothing moves under his finger.
      Wrap(spacing: 16, runSpacing: 16, children: [
        choice(null),
        for (final icon in icons) choice(icon),
        for (var i = icons.length; i < _kIcons; i++)
          SizedBox.square(dimension: 48, child: _loading ? DecoratedBox(decoration: BoxDecoration(shape: BoxShape.circle, color: k.tonal)) : null),
      ]),
      const SizedBox(height: 8),
      ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 56),
        child: Row(children: [
          Expanded(child: Semantics(liveRegion: true, child: Text(line, style: Kt.sub.copyWith(color: ink)))),
          if (_failed && !_notSaved) ...[const SizedBox(width: 8), KitButton(l.retry, small: true, onTap: () => _ask(_asked))],
        ]),
      ),
      if (large) ...[field, const SizedBox(height: 8), send] else Row(children: [Expanded(child: field), const SizedBox(width: 8), send]),
    ]);
  }
}
