// The conversations of the new design: the managers first and the main one above them, then who works now, then the rest.
// Filtered by the project he chose on any of the screens.
import 'package:flutter/material.dart';

import '../../data/backend.dart';
import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../../model/models.dart';
import '../../model/task_progress.dart';
import '../../theme/tokens.dart' show PaletteX;
import '../common.dart';
import '../convs/conversations_screen.dart' show WordFit, newChat, pickMute, whenV2;
import '../keep_place.dart';
import '../kit/kit.dart';
import '../nav.dart';
import '../system_bar.dart';
import 'home_data.dart';
import 'manager_button.dart';
import 'workspace_nav.dart';
import '../project_mark.dart';
import 'workspace_parts.dart';

/// Who is in which part of the list.
class ChatsData {
  ChatsData(this.d, {String? project}) : project = d.project(project)?.id;

  final CompanyData d;
  final String? project;

  late final Map<String, int> _place = {for (final (i, c) in d.conversations.indexed) c.identityId: i};
  late final _asking = {for (final w in d.needsYou) w.from};

  bool asks(String id) => _asking.contains(id);
  bool _here(String id) => d.canChat(id) && (project == null || d.projectOf(id) == project);

  /// By the last message; who has not written yet comes after.
  List<String> _byLast(Iterable<String> ids) {
    int place(String id) => switch (d.conversation(id)) { final c? when c.at != null => _place[id]!, _ => 1 << 30 };
    final list = [...ids], at = {for (final (i, id) in list.indexed) id: i};
    return list..sort((a, b) => place(a) != place(b) ? place(a).compareTo(place(b)) : at[a]!.compareTo(at[b]!));
  }

  late final List<String> managers = [
    if (d.identities.containsKey(d.managerId) && _here(d.managerId)) d.managerId,
    ..._byLast([for (final id in d.identities.keys) if (id != d.managerId && d.isManager(id) && _here(id)) id]),
  ];

  /// On a task now, also when it is stuck or waits for someone.
  bool _busy(String id) => switch (d.presence[id]?.status) {
    null || WorkerStatus.free || WorkerStatus.resting || WorkerStatus.done => false,
    _ => true,
  };
  late final List<String> working = _byLast([for (final id in d.identities.keys) if (!d.isManager(id) && _here(id) && _busy(id)) id]);

  bool _calls(String id) => asks(id) || switch (d.conversation(id)) { final c? => c.unread > 0 && !c.muted, _ => false };

  /// The other conversations with something in them; one that calls him is never folded.
  late final List<String> rest = () {
    final ids = _byLast([
      for (final c in d.conversations)
        if (!d.isManager(c.identityId) && _here(c.identityId) && !_busy(c.identityId) && (c.at != null || _calls(c.identityId))) c.identityId,
    ]);
    return [...ids.where(_calls), ...ids.where((id) => !_calls(id))];
  }();
  late final int restShown = [3, rest.where(_calls).length].reduce((a, b) => a > b ? a : b);

  /// The state worth a word before the line. Working is what the section says.
  KitState? stateOf(String id) {
    if (asks(id)) return KitState.you;
    return switch (d.presence[id]?.status) {
      WorkerStatus.stuck => KitState.stuck,
      WorkerStatus.waiting || WorkerStatus.blocked => KitState.wait,
      _ => null,
    };
  }
}

class WorkspaceChats extends StatefulWidget {
  const WorkspaceChats({super.key, this.compact = false});

  /// Beside the conversation, on a wide screen.
  final bool compact;

  @override
  State<WorkspaceChats> createState() => _WorkspaceChatsState();
}

class _WorkspaceChatsState extends State<WorkspaceChats> {
  final _scroll = KeepPlaceController();

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final store = StoreScope.of(context), k = Kit.of(context), l = AppLocalizations.of(context);
    final c = ChatsData(store.data!, project: store.taskProject);
    Widget section(String title, List<String> ids) => KitSection(title: title, count: ids.length, child: _Card([for (final id in ids) _ChatRow(c, id)]));
    final side = widget.compact ? 20.0 : null;
    final folded = c.rest.skip(c.restShown).toList();
    return ColoredBox(
      color: k.bg,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (!widget.compact) const OfflineCard(),
        WorkspaceHead(title: l.navChats, side: side),
        ProjectFilter(h: HomeData(c.d, store.pipeline, project: c.project), side: side, onChanged: () => _scroll.hasClients ? _scroll.jumpTo(0) : null),
        Expanded(
          child: SingleChildScrollView(
            key: const PageStorageKey('workspace-chats'),
            controller: _scroll,
            padding: EdgeInsets.fromLTRB(16, 8, 16, 16 + (widget.compact ? 0 : managerGap(context))),
            child: KeepPlace(controller: _scroll, child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 24, children: [
              if (c.managers.isNotEmpty) section(l.chatsManagers, c.managers),
              if (c.working.isNotEmpty) section(l.chatsWorking, c.working),
              KitSection(
                title: l.chatsOther,
                count: c.rest.isEmpty ? null : c.rest.length,
                child: _Card([
                  for (final id in c.rest.take(c.restShown)) _ChatRow(c, id),
                  if (folded.isNotEmpty) _inset(KitFold(title: l.chatsMore(folded.length), leading: const KitMark('history', size: _face), children: [for (final id in folded) _ChatRow(c, id)])),
                  _inset(KitRow(leading: const KitMark('edit_square', size: _face), title: l.newChat, chevron: false, onTap: () => newChat(context, c.d))),
                ]),
              ),
            ])),
          ),
        ),
      ]),
    );
  }
}

const _face = 40.0;

Widget _inset(Widget child) => Padding(padding: const EdgeInsets.symmetric(horizontal: 10), child: child);

/// A card whose rows reach almost to its edge, so the open conversation is marked with a corner of its own.
class _Card extends StatelessWidget {
  const _Card(this.children);
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => KitCard(
    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      for (final (i, row) in children.indexed) ...[if (i > 0) _inset(Divider(height: 1, thickness: 1, color: Kit.of(context).line)), row],
    ]),
  );
}

class _ChatRow extends StatelessWidget {
  _ChatRow(this.c, this.id) : super(key: ValueKey('chat:$id'));
  final ChatsData c;
  final String id;

  @override
  Widget build(BuildContext context) {
    final store = StoreScope.of(context), k = Kit.of(context), l = AppLocalizations.of(context), d = c.d;
    final who = d.who(id), chat = d.conversation(id), state = c.stateOf(id), project = d.projectOf(id);
    final open = NavScope.of(context).wide && !store.homeOpen && store.currentConversation == id;
    final large = MediaQuery.textScalerOf(context).scale(1) >= 1.5, muted = Kt.sub.copyWith(color: k.muted);
    final line = _line(l, store), unread = chat?.unread ?? 0;
    return KeepMark(id, child: MergeSemantics(child: GestureDetector(
      onLongPress: () => pickMute(context, id),
      child: DecoratedBox(
        decoration: BoxDecoration(color: open ? k.tonal : null, borderRadius: BorderRadius.circular(14)),
        child: KitTap(
          radius: 14,
          minHeight: 60,
          selected: NavScope.of(context).wide ? open : null,
          onTap: () => Nav.chat(context, id),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
            child: Row(children: [
              _Face(d, id),
              const SizedBox(width: 12),
              Expanded(
                child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text.rich(
                    TextSpan(children: [
                      TextSpan(text: isolateLtr(who.name)),
                      if (c.project == null && project != null) TextSpan(text: '  ${isolateLtr(d.projectName(project))}', style: Kt.small.copyWith(color: k.muted)),
                    ]),
                    maxLines: large ? 2 : 1,
                    overflow: TextOverflow.ellipsis,
                    style: Kt.strong.copyWith(color: k.text),
                  ),
                  if (line.isNotEmpty || state != null)
                    WordFit(
                      text: line,
                      style: muted,
                      lead: state == null ? null : '${state.word(l, who.gender)}${line.isEmpty ? '' : ' · '}',
                      leadStyle: state == null ? null : TextStyle(fontWeight: FontWeight.w600, color: state.ink(k)),
                      maxLines: large ? 2 : 1,
                    ),
                ]),
              ),
              const SizedBox(width: 10),
              Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.end, spacing: 4, children: [
                if (chat?.at case final at?) Text(whenV2(at, CompanyTime.now()), style: Kt.small.copyWith(color: k.muted)),
                if (unread > 0 || chat?.muted == true)
                  Row(mainAxisSize: MainAxisSize.min, spacing: 6, children: [
                    if (chat!.muted) Ic('notifications_off', size: 16, color: k.muted),
                    if (unread > 0) UnreadCount(unread),
                  ]),
              ]),
            ]),
          ),
        ),
      ),
    )));
  }

  /// Who works: the task and the step it is in. A manager, and whoever finished: the last thing said.
  String _line(AppLocalizations l, AppStore store) {
    final d = c.d, chat = d.conversation(id);
    if (c.working.contains(id)) {
      final task = store.taskOf(id), now = d.presence[id];
      final title = task?.title ?? d.openTasks.where((t) => t.worker == id).firstOrNull?.title ?? now?.currentTask ?? now?.activity ?? '';
      final stage = switch (task?.stage) {
        TaskStage.development => KitStage.development,
        TaskStage.review => KitStage.review,
        TaskStage.approval => KitStage.release,
        _ => null,
      };
      return kitLine([plainTitle(title), stage?.at(l)]);
    }
    final said = chat?.at == null && (chat?.unread ?? 0) == 0 ? '' : previewLine(chat!.lastLine);
    return said.isEmpty ? d.who(id).title : said;
  }
}

/// The main manager has the sign of the hive; a project's manager its mark; anyone else the first letter, in the colour of the project.
class _Face extends StatelessWidget {
  const _Face(this.d, this.id);
  final CompanyData d;
  final String id;

  @override
  Widget build(BuildContext context) {
    if (ProjectMark.ofLead(d, id, size: _face) case final mark?) return mark;
    final main = id == d.managerId, name = d.who(id).name;
    final (fill, ink) = context.p.identity(d.toneOf(id));
    final byRole = d.switchOn(CompanyData.kNamesManagersOnly) && !d.isManager(id);
    return ExcludeSemantics(
      child: Container(
        width: _face,
        height: _face,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: fill,
          borderRadius: BorderRadius.circular(main ? 13 : _face / 2),
        ),
        child: main || byRole
            ? Ic(main ? 'hive' : 'person', size: main ? 24 : 20, color: ink)
            : Text(name.characters.isEmpty ? '' : name.characters.first, textScaler: TextScaler.noScaling, style: Kt.strong.copyWith(fontSize: 16, height: 1, color: ink)),
      ),
    );
  }
}
