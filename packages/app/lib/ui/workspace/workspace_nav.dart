// The way around in the new design: chats, tasks and the workspace, and a way to talk to the manager of what he
// looks at. A bar at the bottom of a phone, a rail at the side of a desktop.
import 'package:flutter/material.dart';

import '../../data/backend.dart';
import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../common.dart';
import '../kit/kit.dart';
import '../nav.dart';
import '../product/search_screen.dart';

/// Who "to Dana" talks to: the lead of the project he filters by, else the main manager.
String? talkTarget(CompanyData d, String? project) {
  final p = d.project(project);
  final lead = p == null ? null : d.teams[p.teamId ?? p.id]?.leadId;
  return [lead, d.managerId].where((id) => id != null && d.identities.containsKey(id)).firstOrNull;
}

class WorkspaceBar extends StatelessWidget {
  const WorkspaceBar({super.key});

  @override
  Widget build(BuildContext context) => Material(
    color: Kit.of(context).surface,
    child: Padding(
      padding: const EdgeInsets.fromLTRB(6, 3, 6, 5),
      child: Row(children: [
        for (final tab in AppTab.values) Expanded(child: _tab(context, tab)),
        if (_talk(context) case final talk?) Expanded(child: talk),
      ]),
    ),
  );
}

class WorkspaceRail extends StatelessWidget {
  const WorkspaceRail({super.key});

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    return Material(
      color: Kit.of(context).surface,
      child: SizedBox(
        width: MediaQuery.textScalerOf(context).scale(1) >= 1.5 ? 176 : 112,
        child: LayoutBuilder(
          builder: (context, box) => SingleChildScrollView(
            child: ConstrainedBox(
              constraints: BoxConstraints(minHeight: box.maxHeight),
              child: IntrinsicHeight(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 18),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 6, children: [
                    _Item(icon: 'search', label: l.search, onTap: () => openProductSearch(context)),
                    for (final tab in AppTab.values) _tab(context, tab),
                    const Spacer(),
                    ?_talk(context),
                    _Item(icon: 'settings', label: l.settings, onTap: () => Nav.settings(context)),
                  ]),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

Widget _tab(BuildContext context, AppTab tab) {
  final l = AppLocalizations.of(context), nav = NavScope.of(context), d = StoreScope.of(context).data!, k = Kit.of(context);
  final (icon, label) = switch (tab) {
    AppTab.chats => ('forum', l.navChats),
    AppTab.tasks => ('checklist', l.tasks),
    AppTab.status => ('space_dashboard', l.company2),
  };
  final unread = d.unreadCount;
  return _Item(
    key: ValueKey(tab),
    icon: icon,
    label: label,
    selected: nav.tab == tab,
    badge: switch (tab) {
      AppTab.status when d.waitingCount > 0 => KitCount(d.waitingCount),
      // Not yellow: yellow is only for what waits for him.
      AppTab.chats when unread > 0 => Semantics(
        label: l.navUnread(unread),
        excludeSemantics: true,
        child: Container(
          constraints: const BoxConstraints(minWidth: 18),
          padding: const EdgeInsets.symmetric(horizontal: 5),
          decoration: BoxDecoration(color: k.ink, borderRadius: BorderRadius.circular(99)),
          child: Text('$unread', textAlign: TextAlign.center, style: Kt.small.copyWith(fontWeight: FontWeight.w600, color: k.onInk)),
        ),
      ),
      _ => null,
    },
    onTap: () => nav.go(tab),
  );
}

Widget? _talk(BuildContext context) {
  final l = AppLocalizations.of(context), store = StoreScope.of(context), d = store.data!;
  final id = talkTarget(d, store.taskProject);
  if (id == null) return null;
  final name = d.who(id).name;
  return _Item(icon: 'mic', label: l.toLead(name), spoken: l.talkTo(name), onTap: () => Nav.chat(context, id, focus: true));
}

class _Item extends StatelessWidget {
  const _Item({super.key, required this.icon, required this.label, required this.onTap, this.spoken, this.selected, this.badge});
  final String icon, label;
  final String? spoken;
  final bool? selected;
  final Widget? badge;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), on = selected == true, wide = NavScope.of(context).wide;
    // With large text on a phone only the open tab keeps its word; the rest are read by their icon.
    final word = wide || on || MediaQuery.textScalerOf(context).scale(1) < 1.5;
    final text = Text(isolateLtr(label), maxLines: wide ? 2 : 1, overflow: TextOverflow.ellipsis, textAlign: TextAlign.center, style: Kt.small.copyWith(color: on ? k.text : k.muted, fontWeight: on ? FontWeight.w600 : FontWeight.w400));
    return KitTap(
      radius: 14,
      minHeight: wide ? 62 : 54,
      selected: selected,
      label: spoken ?? (word ? null : label),
      onTap: onTap,
      child: Column(mainAxisAlignment: MainAxisAlignment.center, mainAxisSize: MainAxisSize.min, spacing: 1, children: [
        Stack(clipBehavior: Clip.none, children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 2),
            decoration: BoxDecoration(color: on ? k.tonal : null, borderRadius: BorderRadius.circular(99)),
            child: Ic(icon, size: 24, color: on ? k.text : k.muted),
          ),
          if (badge != null) PositionedDirectional(top: -4, start: 37, child: badge!),
        ]),
        if (word) spoken == null ? text : ExcludeSemantics(child: text),
      ]),
    );
  }
}
