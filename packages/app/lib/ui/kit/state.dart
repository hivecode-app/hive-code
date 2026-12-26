// What a task is doing and which step it is in: a word and an icon, never a colour alone.
import 'package:flutter/material.dart';

import '../../l10n/app_localizations.dart';
import '../../model/models.dart';
import '../common.dart';
import 'kit_theme.dart';
import 'surfaces.dart';

enum KitState {
  work('autorenew'),
  wait('hourglass_empty'),
  stuck('error'),
  you('front_hand'),
  done('check');

  const KitState(this.icon);
  final String icon;

  /// A worker at rest or free has no task, so no state.
  static KitState? of(WorkerStatus s) => switch (s) {
    WorkerStatus.working || WorkerStatus.restarting => work,
    WorkerStatus.waiting => you,
    WorkerStatus.blocked => wait,
    WorkerStatus.stuck => stuck,
    WorkerStatus.done => done,
    WorkerStatus.free || WorkerStatus.resting => null,
  };

  String word(AppLocalizations l, [Gender gender = Gender.m]) => l.kitState(name, gender.name);

  Color ink(Kit k) => switch (this) { work => k.green, stuck => k.red, you => k.youInk, wait || done => k.muted };
}

enum KitStage {
  research('science'),
  design('palette'),
  development('code'),
  review('rule'),
  testing('fact_check'),
  release('rocket_launch');

  const KitStage(this.icon);
  final String icon;

  /// "סקירה"
  String label(AppLocalizations l) => l.kitStage(name);

  /// "בסקירה": where the task is, in place of who does it.
  String at(AppLocalizations l) => l.kitStageAt(name);
}

/// Facts on one line. Each is isolated, so an English name does not reorder its neighbours.
String kitLine(Iterable<String?> facts) => [for (final f in facts) if (f != null && f.isNotEmpty) '$kFSI$f$kPDI'].join(' · ');

/// The round sign at the start of a row: a state, or any icon, or a step's number or letter.
class KitDisc extends StatelessWidget {
  const KitDisc({super.key, this.state, this.icon, this.text, this.size = 30});
  final KitState? state;
  final String? icon, text;
  final double size;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    final (bg, fg) = switch (state) {
      KitState.you => (k.you, k.onYou),
      KitState.stuck => (k.redTint, k.red),
      KitState.work => (k.greenTint, k.green),
      _ => (k.tonal, text == null ? k.muted : k.text),
    };
    return ExcludeSemantics(
      child: Container(
        width: size,
        height: size,
        alignment: Alignment.center,
        decoration: BoxDecoration(shape: BoxShape.circle, color: bg),
        child: text != null
            ? Text(text!, textScaler: TextScaler.noScaling, style: Kt.strong.copyWith(fontSize: size * .47, height: 1, color: fg))
            : Ic(icon ?? state?.icon ?? 'help', size: size > 40 ? size / 2 : size * .6, color: fg),
      ),
    );
  }
}

/// How far along: one mark a step, the current one in the colour of its state.
class KitPips extends StatelessWidget {
  const KitPips({super.key, required this.count, required this.current, required this.state});
  final int count, current;
  final KitState state;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    final now = switch (state) { KitState.you => k.you, KitState.work => k.green, KitState.stuck => k.red, _ => k.text };
    return Semantics(
      label: AppLocalizations.of(context).kitStepOf(current + 1, count),
      child: Row(children: [
        for (var i = 0; i < count; i++)
          Expanded(
            child: Container(
              height: 5,
              margin: EdgeInsetsDirectional.only(end: i == count - 1 ? 0 : 4),
              decoration: BoxDecoration(borderRadius: BorderRadius.circular(3), color: i < current ? k.muted : i == current ? now : k.tonal),
            ),
          ),
      ]),
    );
  }
}

class KitStep {
  const KitStep({required this.title, this.icon, this.letter, this.when, this.note, this.state, this.todo = false, this.checks = false, this.onOpen});
  final String title;

  /// What its sign shows: an icon, or the letter of the person who did it. The current step shows its state.
  final String? icon, letter;
  final String? when, note;

  /// Only the current step has one.
  final KitState? state;
  final bool todo;

  /// Someone else checks the work here: a square sign, apart from the ones who made it.
  final bool checks;
  final VoidCallback? onOpen;
}

/// A task's way: who did what and when, the step it is in, and what is left.
class KitPath extends StatelessWidget {
  const KitPath({super.key, required this.steps});
  final List<KitStep> steps;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Column(children: [
      for (final (i, s) in steps.indexed)
        KitTap(
          onTap: s.todo ? null : s.onOpen,
          minHeight: 0,
          child: Stack(children: [
            if (i < steps.length - 1) PositionedDirectional(start: 14, top: 34, bottom: 4, width: 2, child: ColoredBox(color: k.tonal)),
            Padding(
              padding: EdgeInsets.only(bottom: i < steps.length - 1 ? 16 : 0),
              child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                s.checks && s.state == null ? _CheckSign(s.icon ?? KitStage.review.icon) : KitDisc(state: s.state, icon: s.state == null ? s.icon : null, text: s.state == null ? s.letter : null),
                const SizedBox(width: 12),
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.only(top: 3),
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      if (s.onOpen != null && !s.todo)
                        Row(mainAxisSize: MainAxisSize.min, children: [
                            Flexible(child: Text(isolateLtr(s.title), style: Kt.strong.copyWith(color: k.text, decoration: TextDecoration.underline, decorationColor: k.muted))),
                            Ic(chevronIcon(context), size: 18, color: k.muted),
                          ])
                      else
                        Text(isolateLtr(s.title), style: s.todo ? Kt.body.copyWith(color: k.muted) : Kt.strong.copyWith(color: k.text)),
                      if (s.when != null) Text(s.when!, style: Kt.sub.copyWith(color: k.muted)),
                      if (s.note != null) Text(isolateLtr(s.note!), style: Kt.body.copyWith(color: k.text)),
                    ]),
                  ),
                ),
              ]),
            ),
          ]),
        ),
    ]);
  }
}

class _CheckSign extends StatelessWidget {
  const _CheckSign(this.icon);
  final String icon;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Container(
      width: 30,
      height: 30,
      alignment: Alignment.center,
      decoration: BoxDecoration(borderRadius: BorderRadius.circular(9), border: Border.all(color: k.muted, width: 1.5)),
      child: Ic(icon, size: 18, color: k.muted),
    );
  }
}
