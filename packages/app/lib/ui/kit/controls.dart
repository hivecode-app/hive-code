// What he presses, picks and types in.
import 'package:flutter/material.dart';

import '../../l10n/app_localizations.dart';
import '../common.dart';
import 'kit_theme.dart';
import 'surfaces.dart';

/// `primary` (yellow) once on a screen, for what waits for him.
enum KitButtonKind { primary, ink, tonal, ghost }

class KitButton extends StatelessWidget {
  const KitButton(this.label, {super.key, required this.onTap, this.kind = KitButtonKind.tonal, this.icon, this.small = false});
  final String label;
  final VoidCallback? onTap;
  final KitButtonKind kind;
  final String? icon;
  final bool small;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), answers = context.dependOnInheritedWidgetOfExactType<_Answers>();
    final (bg, fg) = switch (kind) {
      KitButtonKind.primary => (k.you, k.onYou),
      KitButtonKind.ink => (k.ink, k.onInk),
      KitButtonKind.tonal => (k.tonal, k.text),
      KitButtonKind.ghost => (Colors.transparent, k.text),
    };
    return Opacity(
      opacity: onTap == null ? .6 : 1,
      child: DecoratedBox(
        decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(14)),
        child: KitTap(
          radius: 14,
          onTap: onTap,
          button: true,
          child: Padding(
            padding: EdgeInsets.symmetric(horizontal: answers != null ? 12 : small ? 14 : 18, vertical: 6),
            child: Row(mainAxisSize: MainAxisSize.min, mainAxisAlignment: MainAxisAlignment.center, children: [
              if (icon != null) ...[Ic(icon!, size: 20, color: fg), const SizedBox(width: 8)],
              Flexible(child: Text(label, textAlign: TextAlign.center, style: Kt.strong.copyWith(fontSize: small ? 14 : 15, height: 1.25, color: fg))),
            ]),
          ),
        ),
      ),
    );
  }
}

/// Buttons side by side that wrap when there is no room.
class KitActions extends StatelessWidget {
  const KitActions(this.children, {super.key, this.answers = false});
  final List<Widget> children;

  /// The answers on a card that waits for him: closer together, and a single one is as wide as a phone's card.
  final bool answers;

  @override
  Widget build(BuildContext context) {
    if (children.isEmpty) return const SizedBox.shrink();
    final row = answers && children.length == 1 && !kitWide(context) ? SizedBox(width: double.infinity, child: children.single) : Wrap(spacing: 8, runSpacing: 8, children: children);
    return Padding(padding: const EdgeInsets.only(top: 14), child: answers ? _Answers(child: row) : row);
  }
}

class _Answers extends InheritedWidget {
  const _Answers({required super.child});
  @override
  bool updateShouldNotify(_Answers old) => false;
}

/// One filter. [count]: how many wait for him there. A chosen one with [onClear] shows how to undo it.
class KitChip extends StatelessWidget {
  const KitChip(this.label, {super.key, required this.on, required this.onTap, this.count = 0, this.clears = false});
  final String label;
  final bool on, clears;
  final int count;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), fg = on ? k.onInk : k.text;
    return Stack(children: [
      Positioned.fill(
        top: 5,
        bottom: 5,
        child: DecoratedBox(decoration: BoxDecoration(color: on ? k.ink : k.tonal, borderRadius: BorderRadius.circular(99))),
      ),
      KitTap(
        radius: 24,
        selected: on,
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            Text(isolateLtr(label), style: Kt.sub.copyWith(color: fg, fontWeight: on ? FontWeight.w600 : FontWeight.w400)),
            if (on && clears) ...[const SizedBox(width: 6), Ic('close', size: 16, color: fg)],
            if (!on && count > 0) ...[const SizedBox(width: 6), KitCount(count)],
          ]),
        ),
      ),
    ]);
  }
}

/// How many wait for him.
class KitCount extends StatelessWidget {
  const KitCount(this.count, {super.key});
  final int count;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Semantics(
      label: AppLocalizations.of(context).kitWaitingCount(count),
      excludeSemantics: true,
      child: Container(
        constraints: const BoxConstraints(minWidth: 18),
        padding: const EdgeInsets.symmetric(horizontal: 5),
        decoration: BoxDecoration(color: k.you, borderRadius: BorderRadius.circular(99)),
        child: Text('$count', textAlign: TextAlign.center, style: Kt.small.copyWith(fontWeight: FontWeight.w600, color: k.onYou)),
      ),
    );
  }
}

/// The filters: one line that scrolls on a phone, as many lines as needed on a wide screen.
class KitChipBar extends StatelessWidget {
  const KitChipBar({super.key, required this.children, this.padding = EdgeInsets.zero});
  final List<Widget> children;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) => kitWide(context)
      ? Padding(padding: padding, child: Wrap(spacing: 6, children: children))
      : SingleChildScrollView(scrollDirection: Axis.horizontal, padding: padding, child: Row(spacing: 6, children: children));
}

/// One of a few views.
class KitSegmented<V> extends StatelessWidget {
  const KitSegmented({super.key, required this.values, required this.value, required this.onChanged});
  final Map<V, String> values;
  final V value;
  final ValueChanged<V> onChanged;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Container(
      constraints: const BoxConstraints(maxWidth: 560),
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(16)),
      child: IntrinsicHeight(
        child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          for (final MapEntry(key: v, value: label) in values.entries)
            Expanded(
              child: DecoratedBox(
                decoration: BoxDecoration(color: v == value ? k.surface : null, borderRadius: BorderRadius.circular(13)),
                child: KitTap(
                  radius: 13,
                  selected: v == value,
                  onTap: () => onChanged(v),
                  child: Center(
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 4),
                      child: Text(label, textAlign: TextAlign.center, style: (v == value ? Kt.strong : Kt.body).copyWith(height: 1.2, color: v == value ? k.text : k.muted)),
                    ),
                  ),
                ),
              ),
            ),
        ]),
      ),
    );
  }
}

/// A text field; with [icon] it is a search.
class KitField extends StatelessWidget {
  const KitField({super.key, required this.controller, required this.hint, this.icon, this.maxLines = 1, this.onChanged, this.onSubmitted});
  final TextEditingController controller;
  final String hint;
  final String? icon;
  final int maxLines;
  final ValueChanged<String>? onChanged, onSubmitted;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), text = Kt.body.copyWith(fontSize: 16);
    OutlineInputBorder border(BorderSide side) => OutlineInputBorder(borderRadius: BorderRadius.circular(14), borderSide: side);
    return TextField(
      controller: controller,
      onChanged: onChanged,
      onSubmitted: onSubmitted,
      minLines: 1,
      maxLines: maxLines,
      textInputAction: icon == null ? null : TextInputAction.search,
      style: text.copyWith(color: k.text),
      cursorColor: k.text,
      decoration: InputDecoration(
        hintText: hint,
        hintStyle: text.copyWith(color: k.muted),
        filled: true,
        fillColor: k.tonal,
        constraints: const BoxConstraints(minHeight: kKitTouch),
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        prefixIcon: icon == null ? null : Ic(icon!, size: 22, color: k.muted),
        enabledBorder: border(BorderSide.none),
        focusedBorder: border(BorderSide(color: k.text, width: 3)),
      ),
    );
  }
}

/// A setting that is on or off, with the word beside it.
class KitSwitchRow extends StatelessWidget {
  const KitSwitchRow({super.key, required this.title, required this.on, required this.onChanged, this.sub});
  final String title;
  final String? sub;
  final bool on;
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), l = AppLocalizations.of(context);
    return KitTap(
      toggled: on,
      minHeight: 56,
      onTap: onChanged == null ? null : () => onChanged!(!on),
      child: KitRow(
          title: title,
          sub: sub,
          trailing: ExcludeSemantics(
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Container(
                width: 48,
                height: 28,
                padding: EdgeInsets.symmetric(horizontal: on ? 4 : 6),
                alignment: on ? AlignmentDirectional.centerEnd : AlignmentDirectional.centerStart,
                decoration: BoxDecoration(color: on ? k.green : null, borderRadius: BorderRadius.circular(14), border: on ? null : Border.all(color: k.muted, width: 2)),
                child: Container(width: on ? 20 : 14, height: on ? 20 : 14, decoration: BoxDecoration(shape: BoxShape.circle, color: on ? k.surface : k.muted)),
              ),
              const SizedBox(width: 8),
              ConstrainedBox(constraints: const BoxConstraints(minWidth: 34), child: Text(on ? l.kitOn : l.kitOff, style: Kt.small.copyWith(color: k.muted))),
            ]),
          ),
      ),
    );
  }
}

/// One of several answers, in a sheet.
class KitChoiceRow extends StatelessWidget {
  const KitChoiceRow({super.key, required this.title, required this.on, required this.onTap, this.sub});
  final String title;
  final String? sub;
  final bool on;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => KitRow(
    title: title,
    sub: sub,
    selected: on,
    chevron: false,
    trailing: Ic(on ? 'radio_button_checked' : 'radio_button_unchecked', size: 22, color: on ? Kit.of(context).text : Kit.of(context).muted),
    onTap: onTap,
  );
}
