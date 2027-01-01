import 'package:flutter/material.dart';

import '../../l10n/app_localizations.dart';
import '../../theme/tokens.dart';
import '../common.dart';
import '../kit/kit.dart';

/// "3 החלטות מחכות לך · 2 מתוך 3": what is open for him in this conversation, in a row of its own over the message field.
/// Each tap brings the next one into view; the screen that holds it decides which that is.
class DecisionsRow extends StatelessWidget {
  const DecisionsRow({super.key, required this.count, this.at, this.below = false, required this.onTap});
  final int count;

  /// Which of them he was brought to, from 1; null before the first tap, and once he answered it.
  final int? at;

  /// The next one is further down the conversation, not up in it.
  final bool below;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final p = context.p, l = AppLocalizations.of(context), ink = KitState.you.ink(Kit.of(context));
    final what = l.chatDecisionsWaiting(count), where = at == null || count < 2 ? null : l.chatDecisionAt(at!, count);
    final style = T.body.copyWith(fontSize: 15, height: 1.35, color: ink, fontFeatures: const [FontFeature.tabularFigures()]);
    // Both take three lines of a narrow phone in large text, and with the keyboard open nothing of the chat is left.
    final short = where != null && MediaQuery.textScalerOf(context).scale(1) >= 1.5;
    final shape = BorderRadius.circular(14);
    return Semantics(
      button: true,
      container: true,
      label: [what, ?where].join(', '),
      hint: count > 1 ? l.chatDecisionNext : l.chatDecisionShow,
      onTap: onTap,
      excludeSemantics: true,
      child: DecoratedBox(
        decoration: BoxDecoration(borderRadius: shape, boxShadow: p.hairShadow),
        child: Material(
          color: p.surface,
          borderRadius: shape,
          child: InkWell(
            borderRadius: shape,
            onTap: onTap,
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: kKitTouch),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                child: Row(children: [
                  Ic(KitState.you.icon, size: 20, fill: true, color: ink),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Wrap(alignment: WrapAlignment.spaceBetween, spacing: 12, children: [
                      if (!short) Text(what, style: style.copyWith(fontWeight: FontWeight.w600)),
                      if (where != null) Text(short ? l.chatDecisionOf(at!, count) : where, style: short ? style.copyWith(fontWeight: FontWeight.w600) : style.copyWith(color: p.text2)),
                    ]),
                  ),
                  const SizedBox(width: 8),
                  Ic(below ? 'arrow_downward' : 'arrow_upward', size: 20, color: ink),
                ]),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
