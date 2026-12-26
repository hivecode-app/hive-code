import 'package:flutter/material.dart';

import '../../l10n/app_localizations.dart';
import '../../model/models.dart';
import '../../theme/tokens.dart';
import '../common.dart';
import '../nav.dart';

/// In place of the composer when he talks only with managers: the conversation stays to read, and the work is
/// discussed with [lead].
class TalkThrough extends StatelessWidget {
  const TalkThrough({super.key, required this.lead});
  final Identity lead;

  @override
  Widget build(BuildContext context) {
    final p = context.p, l = AppLocalizations.of(context);
    return SafeArea(
      top: false,
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
        decoration: BoxDecoration(color: p.surface, border: Border(top: BorderSide(color: p.line))),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text(l.talkThroughHint(lead.name), style: T.secondary.copyWith(color: p.text2)),
          const SizedBox(height: 8),
          FilledButton.icon(
            key: const Key('talk-through'),
            onPressed: () => Nav.chat(context, lead.id, focus: true),
            icon: const Ic('chat', size: 20),
            label: Text(l.talkTo(lead.name)),
          ),
        ]),
      ),
    );
  }
}
