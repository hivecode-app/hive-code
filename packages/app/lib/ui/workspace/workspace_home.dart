// The home of the new design: first what waits for him, then what is stuck, then the projects; beside them what
// happened while he was not here. One filter, by project, shared with the tasks screen.
import 'package:flutter/material.dart';

import '../../data/backend.dart';
import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../../l10n/ui_copy.dart';
import '../../model/models.dart';
import '../../model/task_progress.dart';
import '../../theme/icons.dart';
import '../chat/chat_screen.dart';
import '../common.dart';
import '../decision.dart';
import '../decisions/decisions_screen.dart' show DecisionText;
import '../convs/convs_v2.dart' show whenV2;
import '../convs/head.dart' show decisionKeysOf;
import '../kit/kit.dart';
import '../nav.dart';
import '../product/approval.dart' show showApproval;
import '../product/search_screen.dart';
import '../product/team.dart';
import '../system_bar.dart';
import '../tasks/task_screen.dart';
import 'home_data.dart';
import 'manager_button.dart';

class WorkspaceHome extends StatefulWidget {
  const WorkspaceHome({super.key});

  @override
  State<WorkspaceHome> createState() => _WorkspaceHomeState();
}

class _WorkspaceHomeState extends State<WorkspaceHome> {
  final _scroll = ScrollController();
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

  void _filter(AppStore store, String? project) {
    store.taskProject = project;
    store.touch();
    if (_scroll.hasClients) _scroll.jumpTo(0);
  }

  @override
  Widget build(BuildContext context) {
    final store = StoreScope.of(context), k = Kit.of(context), l = AppLocalizations.of(context), wide = NavScope.of(context).wide;
    final h = HomeData(store.data!, store.pipeline, project: store.taskProject);
    WidgetsBinding.instance.addPostFrameCallback((_) => _look());
    final side = wide ? 32.0 : 16.0;
    final main = _spaced(_mainColumn(context, h)), more = _spaced(_moreColumn(context, h));
    final elsewhere = h.elsewhere;
    Widget centered(Widget child) => Align(
      alignment: AlignmentDirectional.topStart,
      child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 1184), child: child),
    );
    return ColoredBox(
      color: k.bg,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        const OfflineCard(),
        centered(
          Padding(
            padding: EdgeInsetsDirectional.fromSTEB(side, wide ? 20 : 8, wide ? side : 4, wide ? 6 : 0),
            child: Row(children: [
              Expanded(child: Semantics(header: true, child: Text(l.company2, style: Kt.h1.copyWith(color: k.text)))),
              if (!wide) ...[
                _IconButton('search', l.search, () => openProductSearch(context)),
                _IconButton('settings', l.settings, () => Nav.settings(context)),
              ],
            ]),
          ),
        ),
        centered(
          KitChipBar(
            padding: EdgeInsets.symmetric(horizontal: side, vertical: 2),
            children: [
              KitChip(l.homeAll, on: h.project == null, onTap: () => _filter(store, null)),
              for (final p in h.d.activeProjects)
                KitChip(p.name, key: ValueKey('filter:${p.id}'), on: h.project == p.id, clears: true, count: h.waitsOf(p.id).length, onTap: () => _filter(store, h.project == p.id ? null : p.id)),
            ],
          ),
        ),
        if (elsewhere != null)
          centered(
            Padding(
              padding: EdgeInsets.symmetric(horizontal: side),
              child: KitTap(
                key: const Key('home-elsewhere'),
                onTap: () => _filter(store, h.d.project(elsewhere.project)?.id),
                child: Row(children: [
                  Ic('front_hand', size: 18, color: k.youInk),
                  const SizedBox(width: 8),
                  Flexible(
                    child: Text(isolateLtr(elsewhere.project == null ? l.homeAlso(_title(elsewhere)) : l.homeAlsoIn(h.d.projectName(elsewhere.project!), _title(elsewhere))), maxLines: 2, overflow: TextOverflow.ellipsis, style: Kt.sub.copyWith(fontWeight: FontWeight.w600, color: k.youInk)),
                  ),
                  const SizedBox(width: 4),
                  Ic(chevronIcon(context), size: 20, color: k.youInk),
                ]),
              ),
            ),
          ),
        Expanded(
          child: Stack(key: _viewport, children: [
            Positioned.fill(
              child: SingleChildScrollView(
                key: const PageStorageKey('workspace-home'),
                controller: _scroll,
                padding: EdgeInsets.fromLTRB(side, 4, side, (h.waits.isEmpty ? 0 : 68) + managerGap(context)),
                child: centered(
                  Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    _InProgress(h: h),
                    const SizedBox(height: 4),
                    if (wide)
                      Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 32, children: [Expanded(flex: 13, child: main), Expanded(flex: 10, child: more)])
                    else ...[main, const SizedBox(height: 24), more],
                  ]),
                ),
              ),
            ),
            if (h.waits.isNotEmpty)
              PositionedDirectional(
                start: 10,
                end: 10,
                bottom: managerGap(context) - 8,
                child: ValueListenableBuilder(
                  valueListenable: _away,
                  builder: (context, away, _) => away && _pendingOf(store, h.waits.first.item) == null ? _dock(context, h.waits.first) : const SizedBox.shrink(),
                ),
              ),
          ]),
        ),
      ]),
    );
  }

  Widget _spaced(List<Widget> children) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 24, children: children);

  Widget _dock(BuildContext context, HomeWait w) => KitDock(
    title: _title(w),
    action: w.item.kind == WaitKind.go
        ? _checkButton(context, w.item, icon: false)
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
            for (final t in h.stuck) _TaskRow(h: h, task: t, project: h.project == null),
            for (final id in h.stuckPeople) _personRow(context, h, id),
          ]),
        ),
      if (h.project case final project?)
        KitSection(
          title: l.homeInProgressTitle,
          child: KitList(children: [
            for (final t in h.rest) _TaskRow(h: h, task: t),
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
                children: [for (final t in h.activeOf(p.id)) _TaskRow(h: h, task: t), _projectPage(context, h, p.id)],
              ),
            if (h.homeless.isNotEmpty)
              KitFold(
                leading: const KitMark('checklist'),
                title: l.homeOtherTasks,
                sub: l.homeTasks(h.homeless.length),
                children: [for (final t in h.homeless) _TaskRow(h: h, task: t, project: true)],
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
    final since = l.homeAwayCount(events.length, _when(l, from));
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
            onTap: events.isEmpty ? null : () => _openEvents(context, since, h, events),
          ),
        ]),
      ),
      KitSection(
        title: l.homeFinishedToday,
        count: h.today.isEmpty ? null : h.today.length,
        onOpen: h.today.length > 3 ? () => _openEvents(context, l.homeFinishedToday, h, h.today) : null,
        child: KitList(empty: l.homeNoneFinished, children: [for (final e in h.today.take(3)) _EventRow(h: h, event: e, onTap: () => _openEvent(context, h, e))]),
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
    final text = DecisionText.of(w), subject = _subject(w), title = _title(wait);
    final pending = _pendingOf(store, w);
    final who = d.who(w.from);
    final name = who.title.isEmpty || who.short == who.name ? who.name : '${who.name}, ${who.short}';
    final body = _plain(text.details);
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
                w.createdAt == null ? w.time : l.homeSince(_when(l, w.createdAt!)),
              ]),
        question: title == subject ? null : subject,
        body: body.isEmpty ? null : body,
        bodyLines: 4,
        onOpen: pending != null ? null : () => _openTalk(context, w),
        actions: pending != null ? [KitButton(l.cancel, icon: 'undo', onTap: () => store.cancelUndo(pending.key))] : _answers(context, w),
      ),
    );
  }

  List<Widget> _answers(BuildContext context, WaitItem w) {
    if (w.kind == WaitKind.go) return [_checkButton(context, w, primary: first)];
    KitButtonKind kind(bool primary) => first && primary ? KitButtonKind.primary : KitButtonKind.tonal;
    final keys = decisionKeysOf(context, w);
    if (keys == null) return [KitButton(UiCopy.copy.open2, kind: kind(true), onTap: () => _openTalk(context, w))];
    final words = {UiCopy.copy.otherAnswer, UiCopy.copy.answer3};
    return [
      for (final b in keys) KitButton(_plain(b.label), icon: words.contains(b.label) ? 'edit' : null, kind: kind(b.primary || keys.length == 1), onTap: b.onTap),
    ];
  }
}

class _TaskRow extends StatelessWidget {
  const _TaskRow({required this.h, required this.task, this.project = false});
  final HomeData h;
  final OpenTask task;

  /// The project is not said by what is around the row.
  final bool project;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), d = h.d, t = task, progress = h.progress(t.id), since = h.sinceOf(t);
    final stage = switch (progress?.stage) {
      TaskStage.development => KitStage.development,
      TaskStage.review => KitStage.review,
      _ => null,
    };
    return KitTaskRow(
      title: t.title,
      state: h.stateOf(t),
      project: project && t.project.isNotEmpty ? d.projectName(t.project) : null,
      who: t.worker == null ? null : kitWho(l, d, t.worker!, stage: stage),
      gender: t.worker == null ? Gender.f : d.who(t.worker!).gender,
      since: since == null ? null : l.homeSince(_when(l, since)),
      why: t.reason,
      onTap: () => _openTask(context, t.id, progress ?? TaskProgress(id: t.id, title: t.title, project: t.project, worker: t.worker, openedBy: t.openedBy)),
    );
  }
}

class _EventRow extends StatelessWidget {
  const _EventRow({required this.h, required this.event, required this.onTap});
  final HomeData h;
  final HomeEvent event;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), k = Kit.of(context), e = event;
    final project = h.project == null && e.project?.isNotEmpty == true ? h.d.projectName(e.project!) : null;
    final when = _when(l, e.at);
    return KitRow(
      leading: KitDisc(state: e.kind),
      title: _plain(e.title),
      chevron: false,
      onTap: onTap,
      subSpans: [
        if (project != null) TextSpan(text: '${kitLine([project])} · '),
        if (e.kind == KitState.done)
          TextSpan(text: '${l.homeFinished} ${daysAgo(e.at, CompanyTime.now()) == 0 ? l.homeAt(when) : when}')
        else ...[
          TextSpan(text: e.kind == KitState.you ? l.needsYou : l.stuck, style: TextStyle(fontWeight: FontWeight.w600, color: e.kind.ink(k))),
          TextSpan(text: ' ${l.homeSince(when)}'),
        ],
      ],
    );
  }
}

class _IconButton extends StatelessWidget {
  const _IconButton(this.icon, this.label, this.onTap);
  final String icon, label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: label,
    excludeFromSemantics: true,
    child: KitTap(radius: 24, label: label, onTap: onTap, child: SizedBox(width: kKitTouch, child: Ic(icon, size: 24, color: Kit.of(context).text))),
  );
}

PendingAnswer? _pendingOf(AppStore store, WaitItem w) => store.decision(w.askId, w.id) ?? store.pending(w.id);

/// What it is about: the task, and for a release or an approval the worker's own words for what goes out.
String _title(HomeWait w) => w.item.kind == WaitKind.go ? _subject(w.item) : w.task ?? _subject(w.item);

/// What is asked, in one line of plain words.
String _subject(WaitItem w) => _plain(DecisionText.of(w).headline);

/// A worker's markup as plain text: the card shows words, and the page behind it shows the rest.
String _plain(String s) => s.replaceAll(RegExp(r'\*\*|`'), '').replaceAll(RegExp(r'\n{2,}'), '\n').trim();

/// "15:40" today, "yesterday", else the date.
String _when(AppLocalizations l, DateTime at) {
  final now = CompanyTime.now();
  return daysAgo(at, now) == 1 ? l.homeYesterday : whenV2(at, now);
}

Widget _checkButton(BuildContext context, WaitItem w, {bool primary = true, bool icon = true}) {
  final l = AppLocalizations.of(context), release = w.action == 'release';
  return KitButton(
    release ? l.homeCheckRelease : l.homeCheckApprove,
    icon: !icon ? null : release ? 'rocket_launch' : 'fact_check',
    kind: primary ? KitButtonKind.primary : KitButtonKind.tonal,
    onTap: () => showApproval(context, w),
  );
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

Widget _personRow(BuildContext context, HomeData h, String id) {
  final d = h.d, l = AppLocalizations.of(context), who = d.who(id), presence = d.presence[id], project = d.projectOf(id);
  return KitTaskRow(
    title: who.name,
    state: KitState.stuck,
    project: h.project == null && project != null ? d.projectName(project) : null,
    gender: who.gender,
    since: presence?.stuckSince == null ? null : l.homeSince(_when(l, presence!.stuckSince!)),
    why: presence?.currentTask ?? presence?.activity,
    onTap: d.canChat(id) ? () => Nav.chat(context, id) : null,
  );
}

/// What waits for him opens where it was asked: the conversation, at the question.
void _openTalk(BuildContext context, WaitItem w) {
  if (w.kind == WaitKind.login) return Nav.handoff(context, w);
  if (!StoreScope.read(context).data!.canChat(w.from)) return Nav.waitItem(context, w);
  if (w.askId case final ask?) ChatScreen.pendingTarget[w.from] = ask;
  Nav.chat(context, w.from);
}

void _openTask(BuildContext context, int id, [TaskProgress? initial]) => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ProductTaskScreen(id: id, initial: initial)));

/// The team is not a tab in the new design; its page is still today's.
void _openTeam(BuildContext context) => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => Scaffold(appBar: AppBar(), body: const SafeArea(top: false, child: WithManager(child: ProductTeam())))));

void _openEvent(BuildContext context, HomeData h, HomeEvent e) {
  if (e.wait case final wait?) return _openTalk(context, wait);
  if (e.task case final id?) return _openTask(context, id, h.progress(id) ?? TaskProgress(id: id, title: e.title, project: e.project, worker: e.who));
}

void _openEvents(BuildContext context, String title, HomeData h, List<HomeEvent> events) => showKitSheet<void>(
  context,
  title: title,
  children: [
    const SizedBox(height: 8),
    for (final e in events)
      Builder(
        builder: (sheet) => _EventRow(
          h: h,
          event: e,
          onTap: () {
            Navigator.pop(sheet);
            _openEvent(context, h, e);
          },
        ),
      ),
  ],
);
