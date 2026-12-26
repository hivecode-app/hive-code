// What the tasks page of the new design shows, on top of what the home already knows. Only what hq sends: a step it
// does not tell apart yet (research, design, testing) is not shown as one.
import '../../model/models.dart';
import '../../model/task_progress.dart';
import '../kit/kit.dart';
import '../workspace/home_data.dart';

class TasksData {
  TasksData(this.h);
  final HomeData h;

  bool _here(TaskProgress t) => h.project == null || t.project == h.project;

  /// What he answered "not now": still his, below what waits.
  late final List<HomeWait> putOff = [
    for (final w in h.d.waiting)
      if (w.state == WaitState.notNow && !h.d.superseded(w))
        if (h.waitOf(w) case final wait when h.project == null || wait.project == h.project) wait,
  ];

  late final List<HomeWait> _shown = [...h.waits, ...putOff];

  /// A request about it is already on the page.
  bool _asked(TaskProgress t) => _shown.any((w) => w.item.ref == 'task-${t.id}' || t.requests.any((r) => r.id == w.item.inboxId));

  bool _onPage(int id) {
    final t = h.progress(id);
    return t != null && _asked(t);
  }

  /// Finished, and he has something to check himself, with no request about it.
  late final List<TaskProgress> toCheck = [
    for (final t in h.pipeline)
      if (_here(t) && t.outcome != 'cancelled' && (t.awaiting == 'check' || t.awaiting == 'verify') && !_asked(t)) t,
  ];

  /// In the code and waiting for the release: the ones stuck on it first, then the oldest.
  late final List<TaskProgress> _releasing = [
    for (final t in h.pipeline)
      if (_here(t) && t.outcome != 'cancelled' && t.stage == TaskStage.approval && t.awaiting != 'check' && t.awaiting != 'verify' && !_asked(t) && !h.active.any((a) => a.id == t.id)) t,
  ]..sort((a, b) => _at(a).compareTo(_at(b)));
  static DateTime _at(TaskProgress t) => t.awaitingAt ?? t.updatedAt ?? DateTime(9999);
  late final List<TaskProgress> stuckReleases = [for (final t in _releasing) if (t.releaseStuck) t];
  late final List<TaskProgress> releasing = [for (final t in _releasing) if (!t.releaseStuck) t];

  /// Someone is on it, and nothing above already says it. The stuck ones are in [HomeData.stuck].
  late final List<OpenTask> working = [
    for (final t in h.rest)
      if (!(h.stateOf(t) == KitState.you && putOff.any((w) => w.item.from == t.worker)) && !_onPage(t.id)) t,
  ];

  /// The board's columns: stuck first. A task whose step is not known yet is in development, as hq lists it.
  List<OpenTask> column(KitStage stage) => [
    for (final t in [...h.stuck, ...working])
      if ((h.progress(t.id)?.stage == TaskStage.review) == (stage == KitStage.review)) t,
  ];

  List<OpenTask> _idle(OpenTaskState state) => [
    for (final t in h.d.openTasks)
      if (t.worker == null && t.state == state && (h.project == null || t.project == h.project)) t,
  ];
  late final List<OpenTask> queued = _idle(OpenTaskState.queued);
  late final List<OpenTask> undecided = _idle(OpenTaskState.blocked);

  late final List<TaskProgress> proposals = [for (final t in h.pipeline) if (_here(t) && t.canStart && t.outcome == null) t];

  int get waitsCount => h.waits.length + toCheck.length;
  int get stuckCount => h.stuck.length + h.stuckPeople.length + stuckReleases.length;
}
