// The tasks of the new design: what waits for him first, then what is stuck, what is worked on, what is next and what
// finished. A list on a phone; on a desktop a board by step, or the same list. Filtered by project with the home.
import 'dart:async';

import 'package:flutter/material.dart';

import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../../l10n/ui_copy.dart';
import '../../model/models.dart';
import '../../model/task_progress.dart';
import '../common.dart';
import '../decision.dart';
import '../kit/kit.dart';
import '../nav.dart';
import '../product/approval.dart' show showApproval;
import '../system_bar.dart';
import '../workspace/home_data.dart';
import '../workspace/manager_button.dart';
import '../workspace/workspace_parts.dart';
import 'task_copy.dart';
import 'tasks_data.dart';

class TasksHome extends StatefulWidget {
  const TasksHome({super.key});

  @override
  State<TasksHome> createState() => _TasksHomeState();
}

class _TasksHomeState extends State<TasksHome> with WidgetsBindingObserver {
  final _scroll = ScrollController();
  final _starting = <int>{};
  List<TaskProgress>? _tasks;
  bool _busy = false, _again = false, _failed = false, _current = true;
  String? _requests;
  Timer? _refresh;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
    _refresh = Timer.periodic(const Duration(seconds: 30), (_) => _load());
  }

  /// Back from a page or a sheet, or a request came or was answered: the tasks are read again now, not at the next tick.
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final current = ModalRoute.isCurrentOf(context) ?? true;
    final requests = [for (final w in StoreScope.of(context).data!.waiting) '${w.id}:${w.state.name}'].join(' ');
    final stale = (current && !_current) || (_requests != null && requests != _requests);
    _current = current;
    _requests = requests;
    if (stale) WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  @override
  void dispose() {
    _refresh?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    _scroll.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState s) {
    if (s == AppLifecycleState.resumed) _load();
  }

  Future<void> _load() async {
    if (!mounted || ModalRoute.of(context)?.isCurrent == false) return;
    if (_busy) {
      _again = true;
      return;
    }
    _busy = true;
    try {
      final value = await StoreScope.read(context).backend.taskProgress();
      if (mounted) {
        setState(() {
          _tasks = value;
          _failed = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      _busy = false;
    }
    if (_again) {
      _again = false;
      await _load();
    }
  }

  /// Once, however many times it is pressed.
  Future<void> _start(TaskProgress t) async {
    if (!_starting.add(t.id)) return;
    setState(() {});
    final l = AppLocalizations.of(context), messenger = ScaffoldMessenger.of(context);
    final r = await StoreScope.read(context).backend.startTask(t.id);
    if (!mounted) return;
    setState(() => _starting.remove(t.id));
    if (!r.ok) messenger.showSnackBar(SnackBar(content: Text(l.progressStartFailed)));
    await _load();
  }

  /// A new task is a message to the project's lead.
  Future<void> _new(HomeData h) async {
    final store = StoreScope.read(context), l = AppLocalizations.of(context), d = h.d;
    final project = h.project ?? await showKitSheet<String>(
      context,
      title: l.progressChooseProject,
      children: [
        for (final p in d.activeProjects) Builder(builder: (sheet) => KitRow(title: p.name, onTap: () => Navigator.pop(sheet, p.id))),
      ],
    );
    if (project == null || !mounted) return;
    final lead = d.teams[d.project(project)?.teamId ?? project]?.leadId;
    if (lead == null || lead.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(l.progressLeadMissing)));
      return;
    }
    final chat = d.chats.putIfAbsent(lead, () => Conversation(identityId: lead, items: []));
    if (!chat.draft.endsWith(l.progressDraft)) store.setDraft(lead, '${chat.draft}${chat.draft.isEmpty ? '' : '\n\n'}${l.progressDraft}');
    Nav.chat(context, lead, focus: true);
  }

  @override
  Widget build(BuildContext context) {
    final store = StoreScope.of(context), l = AppLocalizations.of(context), k = Kit.of(context), wide = NavScope.of(context).wide;
    final h = HomeData(store.data!, _tasks ?? store.pipeline, project: store.taskProject), t = TasksData(h);
    final side = wide ? 32.0 : 16.0;
    return ColoredBox(
      color: k.bg,
      child: LayoutBuilder(
        builder: (context, box) {
          final roomy = box.maxWidth >= 900 && MediaQuery.textScalerOf(context).scale(1) < 1.5, board = roomy && !store.tasksAsList;
          Widget centered(Widget child) => Align(
            alignment: AlignmentDirectional.topStart,
            child: ConstrainedBox(constraints: BoxConstraints(maxWidth: board ? 1440 : 1184), child: child),
          );
          return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            const OfflineCard(),
            centered(
              WorkspaceHead(
                title: l.tasks,
                tools: [
                  if (roomy) HeadButton(board ? 'list' : 'view_kanban', board ? l.tasksShowList : l.tasksShowBoard, () => setState(() => store.tasksAsList = board)),
                  HeadButton('add', l.progressNewTask, () => _new(h)),
                ],
              ),
            ),
            centered(ProjectFilter(h: h, onChanged: () => _scroll.hasClients ? _scroll.jumpTo(0) : null)),
            Expanded(
              child: SingleChildScrollView(
                key: const PageStorageKey('tasks-home'),
                controller: _scroll,
                padding: EdgeInsets.fromLTRB(side, 12, side, 24 + managerGap(context)),
                child: centered(
                  _spaced([
                    if (_failed) KitNotice(state: KitState.stuck, title: l.progressLoadFailed, action: KitButton(l.progressRefresh, onTap: _load)),
                    ...board ? _board(context, t) : _list(context, t, columns: wide),
                  ]),
                ),
              ),
            ),
          ]);
        },
      ),
    );
  }

  static Widget _spaced(List<Widget> children) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 24, children: children);

  /// Nothing waits for him. Said only once the tasks were read: one of them may wait for his check.
  Widget? _calm(BuildContext context, TasksData t) {
    final l = AppLocalizations.of(context), h = t.h;
    if (t.waitsCount > 0 || _failed) return null;
    if (_tasks == null) return const KitSkeleton(rows: 1);
    return KitNotice(title: h.d.activeProjects.isEmpty ? l.homeNoProjects : h.project == null ? l.homeCalm : l.homeCalmIn(h.d.projectName(h.project!)));
  }

  List<Widget> _list(BuildContext context, TasksData t, {required bool columns}) {
    final l = AppLocalizations.of(context), h = t.h;
    final now = [
      ?_calm(context, t),
      if (t.waitsCount > 0)
        KitSection(
          title: l.needsYou,
          count: t.waitsCount,
          child: KitList(children: [for (final w in h.waits) _WaitRow(h: h, wait: w), for (final x in t.toCheck) _CheckRow(h: h, task: x)]),
        ),
      if (t.putOff.isNotEmpty) _putOff(l, t),
      if (t.stuckCount > 0)
        KitSection(
          title: l.stuck,
          count: t.stuckCount,
          child: KitList(children: [
            for (final x in h.stuck) _TaskLine(h: h, task: x),
            for (final id in h.stuckPeople) stuckPersonRow(context, h, id),
            for (final x in t.stuckReleases) _ReleaseRow(h: h, task: x),
          ]),
        ),
      KitSection(
        title: l.homeInProgressTitle,
        count: t.working.isEmpty ? null : t.working.length,
        child: KitList(empty: t.stuckCount > 0 ? null : l.homeInProgress(0), children: [for (final x in t.working) _TaskLine(h: h, task: x)]),
      ),
    ];
    final next = [
      if (t.queued.isNotEmpty) _queue(l, t),
      if (t.undecided.isNotEmpty) _undecided(l, t),
      if (t.releasing.isNotEmpty) KitSection(title: l.progressReleasing, count: t.releasing.length, child: KitList(children: _short('releasing', [for (final x in t.releasing) _ReleaseRow(h: h, task: x)]))),
      if (t.proposals.isNotEmpty) _proposals(l, t),
      _finished(context, h),
    ];
    if (!columns) return [...now, ...next];
    return [
      Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 32, children: [Expanded(flex: 13, child: _spaced(now)), Expanded(flex: 10, child: _spaced(next))]),
    ];
  }

  List<Widget> _board(BuildContext context, TasksData t) {
    final l = AppLocalizations.of(context), h = t.h;
    Widget column(String title, List<Widget> cards) => KitSection(
      title: title,
      count: cards.length,
      child: cards.isEmpty
          ? Text(l.tasksColumnEmpty, style: Kt.body.copyWith(color: Kit.of(context).muted))
          : _Short(key: ValueKey('column:$title:${h.project}'), limit: 6, spacing: 12, children: [for (final c in cards) KitList(children: [c])]),
    );
    return [
      ?_calm(context, t),
      if (t.waitsCount > 0)
        KitSection(
          title: l.needsYou,
          count: t.waitsCount,
          child: _Grid(children: [for (final (i, w) in h.waits.indexed) _WaitCard(h: h, wait: w, first: i == 0), for (final x in t.toCheck) KitList(children: [_CheckRow(h: h, task: x)])]),
        ),
      if (t.putOff.isNotEmpty) KitSection(title: l.tasksPutOff, count: t.putOff.length, child: _Grid(children: [for (final w in t.putOff) KitList(children: [_WaitRow(h: h, wait: w, putOff: true)])])),
      if (h.stuckPeople.isNotEmpty) KitSection(title: l.stuck, count: h.stuckPeople.length, child: _Grid(children: [for (final id in h.stuckPeople) KitList(children: [stuckPersonRow(context, h, id)])])),
      Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
        Expanded(
          child: _spaced([
            column(l.progressDetailQueued, [for (final x in t.queued) _TaskLine(h: h, task: x)]),
            if (t.undecided.isNotEmpty) column(l.tasksUndecided, [for (final x in t.undecided) _TaskLine(h: h, task: x)]),
          ]),
        ),
        for (final stage in [KitStage.development, KitStage.review]) Expanded(child: column(stage.label(l), [for (final x in t.column(stage)) _TaskLine(h: h, task: x, column: true)])),
        Expanded(child: column(l.progressReleasing, [for (final x in [...t.stuckReleases, ...t.releasing]) _ReleaseRow(h: h, task: x)])),
      ]),
      if (t.proposals.isEmpty)
        _finished(context, h)
      else
        Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [Expanded(child: _proposals(l, t)), Expanded(child: _finished(context, h))]),
    ];
  }

  /// The first few rows of a long group; the rest open in place.
  List<Widget> _short(String id, List<Widget> rows) => [_Short(key: ValueKey('$id:${StoreScope.read(context).taskProject}'), children: rows)];

  Widget _putOff(AppLocalizations l, TasksData t) => KitSection(title: l.tasksPutOff, count: t.putOff.length, child: KitList(children: [for (final w in t.putOff) _WaitRow(h: t.h, wait: w, putOff: true)]));
  Widget _queue(AppLocalizations l, TasksData t) => KitSection(title: l.progressDetailQueued, count: t.queued.length, child: KitList(children: _short('queue', [for (final x in t.queued) _TaskLine(h: t.h, task: x)])));
  Widget _undecided(AppLocalizations l, TasksData t) => KitSection(title: l.tasksUndecided, count: t.undecided.length, child: KitList(children: _short('undecided', [for (final x in t.undecided) _TaskLine(h: t.h, task: x)])));
  Widget _proposals(AppLocalizations l, TasksData t) => KitSection(
    title: l.progressProposals,
    count: t.proposals.length,
    child: KitList(children: _short('proposals', [for (final x in t.proposals) _ProposalRow(h: t.h, task: x, onStart: _starting.contains(x.id) ? null : () => _start(x))])),
  );

  Widget _finished(BuildContext context, HomeData h) {
    final l = AppLocalizations.of(context), week = h.finished(dayStart(CompanyTime.now()).subtract(const Duration(days: 6)));
    return KitSection(
      title: l.homeFinishedToday,
      count: h.today.isEmpty ? null : h.today.length,
      onOpen: week.length > h.today.take(5).length ? () => openEvents(context, l.tasksFinishedWeek, h, week) : null,
      child: KitList(empty: l.homeNoneFinished, children: [for (final e in h.today.take(5)) HomeEventRow(h: h, event: e, onTap: () => openEvent(context, h, e))]),
    );
  }
}

/// A line of facts with the part that matters in bold.
List<InlineSpan> _facts(Iterable<String?> facts, {String? word, Color? ink, String? since}) {
  final line = kitLine(facts);
  return [
    if (line.isNotEmpty) TextSpan(text: word == null ? line : '$line · '),
    if (word != null) TextSpan(text: word, style: TextStyle(fontWeight: FontWeight.w600, color: ink)),
    if (since != null) TextSpan(text: word == null && line.isEmpty ? since : word == null ? ' · $since' : ' $since'),
  ];
}

String? _project(HomeData h, String? project) => h.project != null || project == null || project.isEmpty ? null : h.d.projectName(project);

String? _since(AppLocalizations l, DateTime? at) => at == null ? null : l.homeSince(homeWhen(l, at));

/// A release opens its approval; anything else, the conversation it was asked in.
void _openWait(BuildContext context, WaitItem w) => w.kind == WaitKind.go ? unawaited(showApproval(context, w)) : openTalk(context, w);

/// What waits for him, in one line; the page behind it has the answers.
class _WaitRow extends StatelessWidget {
  const _WaitRow({required this.h, required this.wait, this.putOff = false});
  final HomeData h;
  final HomeWait wait;
  final bool putOff;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), k = Kit.of(context), w = wait.item, title = waitTitle(wait), subject = waitSubject(w);
    final pending = pendingOf(StoreScope.of(context), w);
    final release = w.kind == WaitKind.go && w.action == 'release';
    final word = putOff ? l.notNow : release ? l.tasksReadyToRelease : w.kind == WaitKind.go ? l.progressDetailGo : l.progressDetailAsk;
    return KitRow(
      key: ValueKey('wait-${w.id}'),
      leading: KitDisc(state: putOff ? null : KitState.you, icon: putOff ? 'schedule' : release ? 'rocket_launch' : null),
      title: title,
      subSpans: pending != null
          ? [TextSpan(text: pendingLine(pending))]
          : _facts([_project(h, wait.project), h.d.who(w.from).name], word: word, ink: putOff ? k.muted : k.youInk, since: w.createdAt == null ? null : _since(l, w.createdAt)),
      why: title == subject || pending != null ? null : subject,
      onTap: pending != null ? null : () => _openWait(context, w),
    );
  }
}

/// The same on the board, as a card with its next step.
class _WaitCard extends StatelessWidget {
  const _WaitCard({required this.h, required this.wait, required this.first});
  final HomeData h;
  final HomeWait wait;

  /// The one card on the page with the yellow button.
  final bool first;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), store = StoreScope.of(context), w = wait.item, title = waitTitle(wait), subject = waitSubject(w);
    final pending = pendingOf(store, w);
    return KitNeedsYou(
      key: ValueKey('wait-${w.id}'),
      title: title,
      sub: pending != null ? pendingLine(pending) : kitLine([_project(h, wait.project), h.d.who(w.from).name, _since(l, w.createdAt)]),
      body: title == subject ? null : subject,
      bodyLines: 3,
      onOpen: pending != null ? null : () => openTalk(context, w),
      actions: [
        if (pending != null)
          KitButton(l.cancel, icon: 'undo', onTap: () => store.cancelUndo(pending.key))
        else if (w.kind == WaitKind.go)
          checkButton(context, w, primary: first)
        else
          KitButton(w.kind == WaitKind.login ? UiCopy.copy.open2 : UiCopy.copy.answer3, kind: first ? KitButtonKind.primary : KitButtonKind.tonal, onTap: () => openTalk(context, w)),
      ],
    );
  }
}

/// A finished task he has to check himself.
class _CheckRow extends StatelessWidget {
  const _CheckRow({required this.h, required this.task});
  final HomeData h;
  final TaskProgress task;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    return KitRow(
      key: ValueKey('task-${task.id}'),
      leading: const KitDisc(state: KitState.you, icon: 'fact_check'),
      title: plainTitle(task.title),
      subSpans: _facts([_project(h, task.project)], word: taskDetail(h.d, l, task), ink: Kit.of(context).youInk, since: _since(l, task.awaitingAt)),
      onTap: () => _openTask(context, task),
    );
  }
}

/// A task that is open: worked on, stuck, in line or waiting for a decision.
class _TaskLine extends StatelessWidget {
  const _TaskLine({required this.h, required this.task, this.column = false});
  final HomeData h;
  final OpenTask task;

  /// In a column that already says its step.
  final bool column;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), k = Kit.of(context), d = h.d, t = task, p = h.progress(t.id);
    final state = t.worker == null ? KitState.wait : h.stateOf(t);
    final stage = switch (p?.stage) { TaskStage.development => KitStage.development, TaskStage.review => KitStage.review, _ => null };
    final who = t.worker == null ? null : kitWho(l, d, t.worker!, stage: stage), step = column ? null : stage?.at(l);
    final open = p?.prs.where((x) => x.open && int.tryParse(x.number) != null).firstOrNull;
    final place = t.state == OpenTaskState.queued && t.position != null ? l.tasksQueuePlace(t.position!) : null;
    // While it is worked on its step says enough; the board's column says the step, so there the state does.
    final quiet = t.worker == null || (state == KitState.work && !column);
    return KitRow(
      key: ValueKey('task-${t.id}'),
      leading: KitDisc(state: state),
      title: t.title,
      chevron: false,
      subSpans: _facts(
        {_project(h, t.project), if (!(column && who == stage?.at(l))) who, step, if (open != null) l.tasksCode(open.number), place},
        word: quiet ? null : state.word(l, d.who(t.worker!).gender),
        ink: state.ink(k),
        since: t.state == OpenTaskState.queued ? null : _since(l, h.sinceOf(t)),
      ),
      why: t.reason ?? _news(l, p),
      onTap: () {
        StoreScope.read(context).selectedTask = t.id;
        openTaskPage(context, t.id, p ?? TaskProgress(id: t.id, title: t.title, project: t.project, worker: t.worker, openedBy: t.openedBy));
      },
    );
  }

  /// Where its code change stands, when that says more than the step.
  String? _news(AppLocalizations l, TaskProgress? p) {
    if (p == null || p.requests.isNotEmpty || p.workerStatus == 'stuck' || !p.prs.any((x) => x.open && !x.stale)) return null;
    final detail = taskDetail(h.d, l, p);
    return detail.isEmpty || detail == l.progressDetailInReview ? null : detail;
  }
}

/// In the code, and not released yet.
class _ReleaseRow extends StatelessWidget {
  const _ReleaseRow({required this.h, required this.task});
  final HomeData h;
  final TaskProgress task;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), stuck = task.releaseStuck, state = stuck ? KitState.stuck : KitState.wait;
    return KitRow(
      key: ValueKey('task-${task.id}'),
      leading: KitDisc(state: state),
      title: plainTitle(task.title),
      chevron: false,
      subSpans: _facts([_project(h, task.project)], word: state.word(l, Gender.f), ink: state.ink(Kit.of(context)), since: _since(l, task.awaitingAt)),
      why: stuck ? l.tasksReleaseStuck : taskDetail(h.d, l, task),
      onTap: () => _openTask(context, task),
    );
  }
}

/// An idea a manager suggests, with the way to start it.
class _ProposalRow extends StatelessWidget {
  const _ProposalRow({required this.h, required this.task, required this.onStart});
  final HomeData h;
  final TaskProgress task;
  final VoidCallback? onStart;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), large = MediaQuery.textScalerOf(context).scale(1) >= 1.5;
    final start = KitButton(l.progressStart, key: Key('start-${task.id}'), small: true, onTap: onStart);
    final row = KitRow(
      key: ValueKey('task-${task.id}'),
      leading: const KitDisc(icon: 'lightbulb'),
      title: plainTitle(task.title),
      sub: kitLine([_project(h, task.project), if (task.openedBy != null) l.progressProposalBy(h.d.who(task.openedBy!).name)]),
      chevron: false,
      onTap: () => _openTask(context, task),
    );
    if (large) return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [row, Padding(padding: const EdgeInsets.only(bottom: 12), child: start)]);
    return Row(children: [Expanded(child: row), const SizedBox(width: 12), start]);
  }
}

void _openTask(BuildContext context, TaskProgress t) {
  StoreScope.read(context).selectedTask = t.id;
  openTaskPage(context, t.id, t);
}

/// Cards in four columns, as wide as the board's.
class _Grid extends StatelessWidget {
  const _Grid({required this.children});
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Column(spacing: 12, children: [
    for (var i = 0; i < children.length; i += 4)
      Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 16, children: [
        for (var j = i; j < i + 4; j++) Expanded(child: j < children.length ? children[j] : const SizedBox.shrink()),
      ]),
  ]);
}

/// The first [limit] of a long group, and "12 more" that opens the rest in place. With [spacing] they are cards;
/// without it, rows of one card.
class _Short extends StatefulWidget {
  const _Short({super.key, required this.children, this.limit = 5, this.spacing});
  final List<Widget> children;
  final int limit;
  final double? spacing;

  @override
  State<_Short> createState() => _ShortState();
}

class _ShortState extends State<_Short> {
  bool _all = false;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), more = widget.children.length - widget.limit;
    final shown = [
      ..._all || more <= 1 ? widget.children : widget.children.take(widget.limit),
      if (more > 1 && !_all)
        KitTap(
          onTap: () => setState(() => _all = true),
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            Text(AppLocalizations.of(context).progressMore(more), style: Kt.strong.copyWith(color: k.text)),
            const SizedBox(width: 4),
            Ic('expand_more', size: 20, color: k.muted),
          ]),
        ),
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: widget.spacing ?? 0,
      children: [for (final (i, c) in shown.indexed) ...[if (i > 0 && widget.spacing == null) Divider(height: 1, thickness: 1, color: k.line), c]],
    );
  }
}
