// The home of the new design: first what waits for him, then what is stuck, then the projects; beside them what
// happened while he was not here. One filter, by project, shared with the tasks screen.
import 'package:flutter/material.dart';

import '../../data/backend.dart';
import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../../l10n/ui_copy.dart';
import '../../model/models.dart';
import '../../theme/icons.dart';
import '../common.dart';
import '../decision.dart';
import '../decisions/decisions_screen.dart' show DecisionText;
import '../convs/head.dart' show decisionKeysOf;
import '../keep_place.dart';
import '../kit/kit.dart';
import '../nav.dart';
import '../product/team.dart';
import '../system_bar.dart';
import 'home_data.dart';
import 'manager_button.dart';
import 'workspace_parts.dart';

class WorkspaceHome extends StatefulWidget {
  const WorkspaceHome({super.key});

  @override
  State<WorkspaceHome> createState() => _WorkspaceHomeState();
}

class _WorkspaceHomeState extends State<WorkspaceHome> {
  final _scroll = KeepPlaceController();
  final _viewport = GlobalKey(), _first = GlobalKey();

  /// The first card is out of sight, so its next step floats at the bottom.
  final _away = ValueNotifier(false);

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_look);
  }

  @override
  void dispose() {
    _scroll.dispose();
    _away.dispose();
    super.dispose();
  }

  void _look() {
    if (!mounted) return;
    final card = _first.currentContext?.findRenderObject(), view = _viewport.currentContext?.findRenderObject();
    if (card is! RenderBox || view is! RenderBox || !card.hasSize || !view.hasSize) {
      _away.value = false;
      return;
    }
    final top = card.localToGlobal(Offset.zero, ancestor: view).dy;
    _away.value = top + card.size.height <= 60 || top >= view.size.height - 60;
  }

  @override
  Widget build(BuildContext context) {
    final store = StoreScope.of(context), k = Kit.of(context), l = AppLocalizations.of(context), wide = NavScope.of(context).wide;
    final h = HomeData(store.data!, store.pipeline, project: store.taskProject);
    WidgetsBinding.instance.addPostFrameCallback((_) => _look());
    final side = wide ? 32.0 : 16.0;
    final main = _spaced(_mainColumn(context, h)), more = _spaced(_moreColumn(context, h));
    Widget centered(Widget child) => Align(
      alignment: AlignmentDirectional.topStart,
      child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 1184), child: child),
    );
    return ColoredBox(
      color: k.bg,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        const OfflineCard(),
        centered(WorkspaceHead(title: l.company2)),
        centered(ProjectFilter(h: h, onChanged: () => _scroll.hasClients ? _scroll.jumpTo(0) : null)),
        Expanded(
          child: Stack(key: _viewport, children: [
            Positioned.fill(
              child: SingleChildScrollView(
                key: const PageStorageKey('workspace-home'),
                controller: _scroll,
                padding: EdgeInsets.fromLTRB(side, 4, side, (h.waits.isEmpty ? 0 : 68) + managerGap(context)),
                child: KeepPlace(controller: _scroll, child: centered(
                  Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    _InProgress(h: h),
                    const SizedBox(height: 4),
                    if (wide)
                      Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 32, children: [Expanded(flex: 13, child: main), Expanded(flex: 10, child: more)])
                    else ...[main, const SizedBox(height: 24), more],
                  ]),
                )),
              ),
            ),
            if (h.waits.isNotEmpty)
              PositionedDirectional(
                start: 10,
                end: 10,
                bottom: managerGap(context) - 8,
                child: ValueListenableBuilder(
                  valueListenable: _away,
                  builder: (context, away, _) => away && pendingOf(store, h.waits.first.item) == null ? _dock(context, h.waits.first) : const SizedBox.shrink(),
                ),
              ),
          ]),
        ),
      ]),
    );
  }

  Widget _spaced(List<Widget> children) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 24, children: children);

  Widget _dock(BuildContext context, HomeWait w) => KitDock(
    title: waitTitle(w),
    action: w.item.kind == WaitKind.go
        ? checkButton(context, w.item, icon: false)
        : KitButton(
            UiCopy.copy.answer3,
            kind: KitButtonKind.primary,
            onTap: () => Scrollable.ensureVisible(_first.currentContext!, duration: Motion.frozen ? Duration.zero : const Duration(milliseconds: 200)),
          ),
  );

  List<Widget> _mainColumn(BuildContext context, HomeData h) {
    final l = AppLocalizations.of(context), d = h.d;
    return [
      if (h.waits.isEmpty)
        KitNotice(title: d.activeProjects.isEmpty ? l.homeNoProjects : h.project == null ? l.homeCalm : l.homeCalmIn(d.projectName(h.project!)))
      else
        KitSection(
          title: l.needsYou,
          count: h.waits.length,
          child: Column(spacing: 12, children: [
            for (final (i, w) in h.waits.indexed) KeyedSubtree(key: i == 0 ? _first : ValueKey(w.item.id), child: _WaitCard(h: h, wait: w, first: i == 0)),
          ]),
        ),
      if (h.stuck.isNotEmpty || h.stuckPeople.isNotEmpty)
        KitSection(
          title: l.stuck,
          count: h.stuck.length + h.stuckPeople.length,
          child: KitList(children: [
            for (final t in h.stuck) HomeTaskRow(h: h, task: t, project: h.project == null),
            for (final id in h.stuckPeople) stuckPersonRow(context, h, id),
          ]),
        ),
      if (h.project case final project?)
        KitSection(
          title: l.homeInProgressTitle,
          child: KitList(children: [
            for (final t in h.rest) HomeTaskRow(h: h, task: t),
            _projectPage(context, h, project),
          ]),
        )
      else
        KitSection(
          title: l.projects,
          count: d.activeProjects.isEmpty ? null : d.activeProjects.length,
          child: KitList(children: [
            for (final p in d.activeProjects)
              KitFold(
                key: ValueKey('project:${p.id}'),
                leading: KitMark(_projectIcon(d, p)),
                title: p.name,
                sub: _projectLine(l, h, p),
                children: [for (final t in h.activeOf(p.id)) HomeTaskRow(h: h, task: t), _projectPage(context, h, p.id)],
              ),
            if (h.homeless.isNotEmpty)
              KitFold(
                leading: const KitMark('checklist'),
                title: l.homeOtherTasks,
                sub: l.homeTasks(h.homeless.length),
                children: [for (final t in h.homeless) HomeTaskRow(h: h, task: t, project: true)],
              ),
            KitRow(leading: const KitMark('group'), title: l.team, onTap: () => _openTeam(context)),
          ]),
        ),
    ];
  }

  List<Widget> _moreColumn(BuildContext context, HomeData h) {
    final l = AppLocalizations.of(context), store = StoreScope.of(context), now = CompanyTime.now();
    final from = store.statusSeenAt ?? dayStart(now);
    final events = h.since(from);
    final since = l.homeAwayCount(events.length, homeWhen(l, from));
    final kinds = {for (final e in events) e.kind};
    return [
      KitSection(
        title: l.homeAway,
        child: KitList(children: [
          KitRow(
            leading: const KitMark('history'),
            title: since,
            sub: [
              if (kinds.contains(KitState.you)) l.needsYou,
              if (kinds.contains(KitState.stuck)) l.stuck,
              if (kinds.contains(KitState.done)) l.homeFinished,
            ].join(', '),
            onTap: events.isEmpty ? null : () => openEvents(context, since, h, events),
          ),
        ]),
      ),
      KitSection(
        title: l.homeFinishedToday,
        count: h.today.isEmpty ? null : h.today.length,
        onOpen: h.today.length > 3 ? () => openEvents(context, l.homeFinishedToday, h, h.today) : null,
        child: KitList(empty: l.homeNoneFinished, children: [for (final e in h.today.take(3)) HomeEventRow(h: h, event: e, onTap: () => openEvent(context, h, e))]),
      ),
    ];
  }
}

/// "7 tasks in progress in 3 projects": the way to the tasks, with the same filter.
class _InProgress extends StatelessWidget {
  const _InProgress({required this.h});
  final HomeData h;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), k = Kit.of(context), n = h.active.length;
    return Align(
      alignment: AlignmentDirectional.centerStart,
      child: KitTap(
        key: const Key('home-tasks'),
        onTap: () => NavScope.read(context).go(AppTab.tasks),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          Flexible(
            child: Text([l.homeInProgress(n), if (h.project == null && h.projectsInProgress > 0) l.homeInProjects(h.projectsInProgress)].join(' '), style: Kt.body.copyWith(color: k.muted)),
          ),
          const SizedBox(width: 4),
          Ic(chevronIcon(context), size: 20, color: k.muted),
        ]),
      ),
    );
  }
}

/// One thing that waits for him, with its answers. An answer stays here for a few seconds, to take back.
class _WaitCard extends StatelessWidget {
  const _WaitCard({required this.h, required this.wait, required this.first});
  final HomeData h;
  final HomeWait wait;

  /// The one card on the screen that may have a yellow button.
  final bool first;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), store = StoreScope.of(context), d = h.d, w = wait.item;
    final text = DecisionText.of(w), subject = waitSubject(w), title = waitTitle(wait);
    final pending = pendingOf(store, w);
    final who = d.who(w.from);
    final name = who.title.isEmpty || who.short == who.name ? who.name : '${who.name}, ${who.short}';
    final body = plainWords(text.details);
    // While an answer can still be taken back the card keeps its place and size, so "cancel" is under his finger.
    return Semantics(
      liveRegion: pending != null,
      child: KitNeedsYou(
        title: title,
        sub: pending != null
            ? pendingLine(pending)
            : kitLine([
                if (h.project == null && wait.project != null) d.projectName(wait.project!),
                name,
                w.createdAt == null ? w.time : l.homeSince(homeWhen(l, w.createdAt!)),
              ]),
        question: title == subject ? null : subject,
        body: body.isEmpty ? null : body,
        bodyLines: 4,
        onOpen: pending != null ? null : () => openTalk(context, w),
        actions: pending != null ? [KitButton(l.cancel, icon: 'undo', onTap: () => store.cancelUndo(pending.key))] : _answers(context, w),
      ),
    );
  }

  List<Widget> _answers(BuildContext context, WaitItem w) {
    if (w.kind == WaitKind.go) return [checkButton(context, w, primary: first)];
    KitButtonKind kind(bool primary) => first && primary ? KitButtonKind.primary : KitButtonKind.tonal;
    final keys = decisionKeysOf(context, w);
    if (keys == null) return [KitButton(UiCopy.copy.open2, kind: kind(true), onTap: () => openTalk(context, w))];
    final words = {UiCopy.copy.otherAnswer, UiCopy.copy.answer3};
    return [
      for (final b in keys) KitButton(plainWords(b.label), icon: words.contains(b.label) ? 'edit' : null, kind: kind(b.primary || keys.length == 1), onTap: b.onTap),
    ];
  }
}

/// The project's own sign, from its team; a folder when it has none the app can draw.
String _projectIcon(CompanyData d, ProjectInfo p) {
  final symbol = d.teams[p.teamId ?? p.id]?.symbol;
  return symbol != null && kIcons.containsKey(symbol) ? symbol : 'folder';
}

String _projectLine(AppLocalizations l, HomeData h, ProjectInfo p) {
  final lead = h.d.teams[p.teamId ?? p.id]?.leadId;
  final active = h.activeOf(p.id).length, waits = h.waitsOf(p.id).length, stuck = h.stuckOf(p.id).length, queued = h.queuedOf(p.id), undecided = h.undecidedOf(p.id);
  final facts = [
    if (active > 0) l.homeTasks(active),
    if (waits > 0) l.homeWaits(waits),
    if (stuck > 0) l.homeStuck(stuck),
    if (queued > 0) l.homeQueued(queued),
    if (undecided > 0) l.homeUndecided(undecided),
  ];
  return kitLine([if (lead != null) h.d.who(lead).name, facts.isEmpty ? l.homeQuiet : facts.join(', ')]);
}

Widget _projectPage(BuildContext context, HomeData h, String project) => KitRow(
  leading: h.project == null ? null : KitMark(_projectIcon(h.d, h.d.project(project)!)),
  title: AppLocalizations.of(context).homeProjectPage(h.d.projectName(project)),
  onTap: () => Nav.project(context, project),
);

/// The team is not a tab in the new design; its page is still today's.
void _openTeam(BuildContext context) => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => Scaffold(appBar: AppBar(), body: const SafeArea(top: false, child: WithManager(child: ProductTeam())))));

