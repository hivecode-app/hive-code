// People, tasks, and what a task carries with it.
import 'package:flutter/material.dart';

import '../../data/backend.dart';
import '../../l10n/app_localizations.dart';
import '../../model/models.dart';
import '../common.dart';
import 'kit_theme.dart';
import 'state.dart';
import 'surfaces.dart';

/// Who has the task, in a line of facts: a manager by name. Anyone else by name too, until the names switch is on:
/// then it is the step the task is in, or the role when the step is not known.
String kitWho(AppLocalizations l, CompanyData d, String id, {KitStage? stage}) =>
    stage != null && d.switchOn(CompanyData.kNamesManagersOnly) && !d.isManager(id) ? stage.at(l) : d.who(id).name;

class KitAvatar extends StatelessWidget {
  const KitAvatar(this.name, {super.key, this.icon, this.size = 44});
  final String name;

  /// In place of the letter, for whoever goes by a role.
  final String? icon;
  final double size;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return ExcludeSemantics(
      child: Container(
        width: size,
        height: size,
        alignment: Alignment.center,
        decoration: BoxDecoration(shape: BoxShape.circle, color: k.tonal),
        child: icon != null
            ? Ic(icon!, size: size / 2, color: k.text)
            : Text(name.characters.isEmpty ? '' : name.characters.first, textScaler: TextScaler.noScaling, style: Kt.strong.copyWith(fontSize: size * .4, height: 1, color: k.text)),
      ),
    );
  }
}

/// A task in a list. [who] is from [kitWho]; [since] is already worded ("מאז 15:40").
class KitTaskRow extends StatelessWidget {
  const KitTaskRow({super.key, required this.title, required this.state, this.project, this.who, this.since, this.why, this.gender = Gender.m, this.onTap});
  final String title;
  final KitState state;
  final String? project, who, since, why;
  final Gender gender;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), l = AppLocalizations.of(context);
    final facts = kitLine([project, who]);
    return KitRow(
      leading: KitDisc(state: state),
      title: title,
      chevron: false,
      why: why,
      onTap: onTap,
      subSpans: [
        if (facts.isNotEmpty) TextSpan(text: '$facts · '),
        TextSpan(text: state.word(l, gender), style: TextStyle(fontWeight: FontWeight.w600, color: state.ink(k))),
        if (since != null) TextSpan(text: ' $since'),
      ],
    );
  }
}

/// What the task is for, and the way to correct it.
class KitGoal extends StatelessWidget {
  const KitGoal(this.goal, {super.key, this.note, this.onEdit});
  final String? goal;

  /// Whose words it is, or when it changed.
  final String? note;
  final VoidCallback? onEdit;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), l = AppLocalizations.of(context), text = goal?.trim() ?? '';
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Ic('flag', size: 22, color: k.muted, semantic: l.kitGoal),
        const SizedBox(width: 8),
        Expanded(child: Text(isolateLtr(text.isEmpty ? l.kitNoGoal : text), style: Kt.body.copyWith(fontSize: 17, height: 1.4, color: text.isEmpty ? k.muted : k.text))),
      ]),
      Padding(
        padding: const EdgeInsetsDirectional.only(start: 30),
        child: Wrap(spacing: 12, crossAxisAlignment: WrapCrossAlignment.center, children: [
          if (note != null) Text(isolateLtr(note!), style: Kt.sub.copyWith(color: k.muted)),
          if (onEdit != null) KitLink(l.kitFixGoal, onTap: onEdit!),
        ]),
      ),
    ]);
  }
}

/// An action inside text.
class KitLink extends StatelessWidget {
  const KitLink(this.label, {super.key, required this.onTap});
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return KitTap(
      onTap: onTap,
      child: Align(
        widthFactor: 1,
        heightFactor: 1,
        child: Text(label, style: Kt.sub.copyWith(fontWeight: FontWeight.w600, color: k.text, decoration: TextDecoration.underline, decorationColor: k.muted)),
      ),
    );
  }
}

/// One part of what the task knows: the request, the rules, the decisions.
class KitKnows extends StatelessWidget {
  const KitKnows({super.key, required this.title, required this.children});
  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 12, bottom: 4),
    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Semantics(header: true, child: Text(title, style: Kt.sub.copyWith(fontWeight: FontWeight.w600, color: Kit.of(context).muted))),
      const SizedBox(height: 4),
      ...children,
    ]),
  );
}

/// His own words, as he said them, and where.
class KitQuote extends StatelessWidget {
  const KitQuote(this.text, {super.key, this.from, this.onTap});
  final String text;
  final String? from;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return DecoratedBox(
      decoration: BoxDecoration(color: k.youTint, borderRadius: BorderRadius.circular(12)),
      child: KitTap(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          child: Row(children: [
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(AppLocalizations.of(context).kitQuoted(isolateLtr(text)), style: Kt.body.copyWith(color: k.text)),
                if (from != null) Text(isolateLtr(from!), style: Kt.small.copyWith(color: k.muted)),
              ]),
            ),
            if (onTap != null) Ic(chevronIcon(context), size: 22, color: k.muted),
          ]),
        ),
      ),
    );
  }
}

/// What a message to a manager is about: goes along with it, until he takes it off.
class KitAbout extends StatelessWidget {
  const KitAbout({super.key, required this.icon, required this.kind, required this.name, required this.onClear});
  final String icon, kind, name;
  final VoidCallback onClear;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Container(
      padding: const EdgeInsetsDirectional.only(start: 12, top: 2, bottom: 2),
      decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(14)),
      child: Row(children: [
        Ic(icon, size: 22, color: k.muted),
        const SizedBox(width: 8),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(kind, style: Kt.small.copyWith(color: k.muted)),
            Text(isolateLtr(name), maxLines: 1, overflow: TextOverflow.ellipsis, style: Kt.sub.copyWith(color: k.text)),
          ]),
        ),
        KitTap(radius: 24, label: AppLocalizations.of(context).kitTakeOff, onTap: onClear, child: SizedBox(width: kKitTouch, child: Ic('close', size: 22, color: k.muted))),
      ]),
    );
  }
}

/// The number of a note on a design.
class KitPin extends StatelessWidget {
  const KitPin(this.number, {super.key});
  final int number;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Container(
      width: 28,
      height: 28,
      alignment: Alignment.center,
      decoration: BoxDecoration(shape: BoxShape.circle, color: k.ink, boxShadow: [BoxShadow(color: k.surface, spreadRadius: 2)]),
      child: Text('$number', textScaler: TextScaler.noScaling, style: Kt.strong.copyWith(fontSize: 14, height: 1, color: k.onInk)),
    );
  }
}

/// A note in the list under the design.
class KitNoteRow extends StatelessWidget {
  const KitNoteRow({super.key, required this.number, required this.text, this.onTap});
  final int number;
  final String text;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => KitTap(
    onTap: onTap,
    minHeight: 56,
    child: Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Row(children: [
        KitPin(number),
        const SizedBox(width: 12),
        Expanded(child: Text(isolateLtr(text), style: Kt.body.copyWith(color: Kit.of(context).text))),
      ]),
    ),
  );
}
