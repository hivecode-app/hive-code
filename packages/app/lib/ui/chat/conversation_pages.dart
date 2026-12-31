import 'package:flutter/material.dart';

import '../../l10n/app_localizations.dart';
import '../../theme/tokens.dart';
import '../common.dart';
import '../kit/kit.dart';
import 'conversation_tasks.dart';

/// "9 דפים" in the conversation's title: everything a worker sent to look at, one tap away. Not there when there is
/// nothing to open.
class PagesButton extends StatelessWidget {
  const PagesButton({super.key, required this.identityId});
  final String identityId;

  @override
  Widget build(BuildContext context) {
    final p = context.p, l = AppLocalizations.of(context);
    // Large text leaves the name no room beside the words: the icon and the number, and the words to a screen reader.
    final short = MediaQuery.textScalerOf(context).scale(1) >= 1.5;
    return ChatNotesBuilder(
      identityId: identityId,
      builder: (context, rows, _) {
        if (rows == null || rows.isEmpty) return const SizedBox.shrink();
        return KitTap(
          key: const Key('chat-pages'),
          label: short ? l.chatPages(rows.length) : null,
          onTap: () => _open(context, rows),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Ic('description', size: 22, color: p.text2),
              const SizedBox(width: 6),
              ExcludeSemantics(excluding: short, child: Text(short ? '${rows.length}' : l.chatPages(rows.length), style: T.small.copyWith(color: p.text))),
            ]),
          ),
        );
      },
    );
  }

  void _open(BuildContext context, List<Map<String, dynamic>> rows) {
    final l = AppLocalizations.of(context);
    showKitSheet<void>(context, title: l.chatPagesTitle, children: [
      const SizedBox(height: 8),
      for (final r in rows)
        Builder(
          builder: (sheet) => KitRow(
            leading: KitMark(noteIcon(r)),
            title: noteTitle(r),
            sub: noteLine(l, r),
            onTap: () {
              Navigator.pop(sheet);
              openNote(context, r);
            },
          ),
        ),
    ]);
  }
}
