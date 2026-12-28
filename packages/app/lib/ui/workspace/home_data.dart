// What the home of the new design shows, from what the server already gives. Nothing here is guessed: a part of the
// design the server has no data for (the decisions log, live services, autopilot, what starts next) is left out.
import '../../data/backend.dart';
import '../../model/company_time.dart';
import '../../model/models.dart';
import '../../model/task_progress.dart';
import '../kit/kit.dart';

/// Something that waits for him: the item, the task it is about when known, and the project it belongs to.
typedef HomeWait = ({WaitItem item, String? task, String? project});

/// Something that happened while he was not here.
typedef HomeEvent = ({KitState kind, String title, String? project, DateTime at, int? task, String? who, WaitItem? wait});

class HomeData {
  HomeData(this.d, this.pipeline, {String? project}) : project = d.activeProjects.any((p) => p.id == project) ? project : null;

  final CompanyData d;
  final List<TaskProgress> pipeline;

  /// The project he filters by; null for all of them.
  final String? project;

  late final Map<int, TaskProgress> _progress = {for (final t in pipeline) t.id: t};
  TaskProgress? progress(int id) => _progress[id];

  late final List<HomeWait> allWaits = [for (final w in d.needsYou) waitOf(w)];
  List<HomeWait> waitsOf(String? project) => project == null ? allWaits : [for (final w in allWaits) if (w.project == project) w];
  late final List<HomeWait> waits = waitsOf(project);

  /// The first thing that waits for him outside the project he filters by.
  HomeWait? get elsewhere => project == null ? null : allWaits.where((w) => w.project != project).firstOrNull;

  HomeWait waitOf(WaitItem w) {
    final asked = w.inboxId == null ? null : pipeline.where((t) => t.requests.any((r) => r.id == w.inboxId)).firstOrNull;
    final open = asked != null ? null : d.openTasks.where((t) => t.worker == w.from && t.state == OpenTaskState.waitingForYou).firstOrNull;
    return (item: w, task: asked == null ? open?.title : plainTitle(asked.title), project: _known(asked?.project ?? open?.project) ?? d.projectOf(w.from));
  }

  static String? _known(String? project) => project == null || project.isEmpty ? null : project;

  /// Every task someone is on. One in the queue, or put aside until a decision, has no worker.
  late final List<OpenTask> _active = [for (final t in d.openTasks) if (t.worker != null) t];
  List<OpenTask> activeOf(String? project) => project == null ? _active : [for (final t in _active) if (t.project == project) t];
  late final List<OpenTask> active = activeOf(project);
  int queuedOf(String project) => _idle(project, OpenTaskState.queued);
  int undecidedOf(String project) => _idle(project, OpenTaskState.blocked);
  int _idle(String project, OpenTaskState state) => d.openTasks.where((t) => t.project == project && t.worker == null && t.state == state).length;

  /// Started tasks of no project on the list: of none at all, or of one that is not active.
  late final List<OpenTask> homeless = [for (final t in _active) if (d.project(t.project) == null) t];

  int get projectsInProgress => {for (final t in _active) if (d.project(t.project) != null) t.project}.length;

  KitState stateOf(OpenTask t) {
    if (t.state == OpenTaskState.waitingForYou) return KitState.you;
    if (_isStuck(t.worker)) return KitState.stuck;
    return t.state == OpenTaskState.running ? KitState.work : KitState.wait;
  }

  bool _isStuck(String? worker) => worker != null && d.presence[worker]?.status == WorkerStatus.stuck;

  /// Since when it is in the state it shows.
  DateTime? sinceOf(OpenTask t) => stateOf(t) == KitState.stuck ? d.presence[t.worker]?.stuckSince ?? t.since : t.since;

  List<OpenTask> stuckOf(String? project) => [for (final t in activeOf(project)) if (stateOf(t) == KitState.stuck) t];
  late final List<OpenTask> stuck = stuckOf(project);

  /// Stuck, with no open task to show it on.
  late final List<String> stuckPeople = [
    for (final id in d.identities.keys)
      if (_isStuck(id) && (project == null || d.projectOf(id) == project) && !_active.any((t) => t.worker == id) && !d.needsYou.any((w) => w.from == id)) id,
  ];

  /// In progress and not already above: a card or the stuck list has the rest.
  late final List<OpenTask> rest = [
    for (final t in active)
      if (stateOf(t) != KitState.stuck && !(stateOf(t) == KitState.you && waits.any((w) => w.item.from == t.worker))) t,
  ];

  List<HomeEvent> since(DateTime from) => [
    for (final w in waits)
      if (w.item.createdAt case final at? when at.isAfter(from)) (kind: KitState.you, title: w.item.headline ?? w.task ?? w.item.short, project: w.project, at: at, task: null, who: null, wait: w.item),
    for (final t in stuck)
      if (sinceOf(t) case final at? when at.isAfter(from)) (kind: KitState.stuck, title: t.title, project: t.project, at: at, task: t.id, who: t.worker, wait: null),
    ...finished(from),
  ]..sort((a, b) => b.at.compareTo(a.at));

  List<HomeEvent> finished(DateTime from) => [
    for (final t in d.tickets)
      if (t.doneAt != null && !t.doneAt!.isBefore(from) && (project == null || t.project == project))
        (kind: KitState.done, title: t.doneLine, project: t.project, at: t.doneAt!, task: _id(t), who: t.assigneeId, wait: null),
  ]..sort((a, b) => b.at.compareTo(a.at));

  late final List<HomeEvent> today = finished(dayStart(CompanyTime.now()));

  static int? _id(Ticket t) => int.tryParse(t.number.replaceFirst(RegExp(r'^\D+'), ''));
}
