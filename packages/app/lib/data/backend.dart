import '../model/task_progress.dart';
import '../model/tickets.dart';
import 'package:agent_company/l10n/ui_copy.dart';

import 'search.dart';

// The one interface between the UI and a company backend.
// FakeBackend (mockup content) and HqBackend (packages/hq HTTP+WS) both implement it;
// lib/data/backend_select.dart picks one, and that is the only line that changes.
import 'package:flutter/foundation.dart';

import '../model/home_recipe.dart';
import '../model/models.dart';
import '../theme/tokens.dart';
import '../model/map_day.dart';
import '../model/resources.dart';

class CompanyData {
  CompanyData({
    required this.teams,
    required this.identities,
    required this.presence,
    required this.waiting,
    required this.decisions,
    required this.digest,
    required this.digestSince,
    required this.activity,
    required this.conversations,
    required this.chats,
    required this.tickets,
    required this.ticketDetails,
    required this.boardSubtitle,
    required this.orgTeams,
    required this.orgSubtitle,
    required this.capacity,
    required this.automations,
    this.projects = const [],
    this.focus = false,
    this.night,
    this.awaiting = const [],
    this.checks = const [],
    this.asked = const [],
    this.home,
    this.managerId = '',
    this.ownerLanguage = 'en',
    this.ownerName = '',
    this._openTasks,
  });

  /// The company's manager (hq's `manager`, from org.yaml): pinned first in the conversations. '' = an hq that does not say.
  final String managerId;
  final String ownerLanguage;
  final String ownerName;

  final Map<String, Team> teams;
  final Map<String, Identity> identities;
  final Map<String, Presence> presence;

  /// What is blocked on him and only on him (task 986): a question, a GO, a sign-in. The rest is the manager's.
  final List<WaitItem> waiting;

  /// Tasks he is asked to check: cards in their worker's conversation ("עובד" / "לא עובד"), never counted as waiting.
  final List<WaitItem> checks;
  final List<DecisionByManager> decisions;

  /// Yoav's digest lines since the last visit (markup), max 5 on home.
  final List<String> digest;
  final String digestSince;
  final List<TeamActivity> activity;
  final List<ConversationSummary> conversations;
  final Map<String, Conversation> chats;
  final List<Ticket> tickets;
  final Map<String, TicketDetail> ticketDetails;
  final String boardSubtitle;
  final List<OrgTeam> orgTeams;
  final String orgSubtitle;
  final List<Capacity> capacity;
  final List<Automation> automations;

  /// org.yaml's projects with their real status (hq `/api/board`). Empty: the board derives them from the tickets.
  final List<ProjectInfo> projects;
  bool focus;

  /// "לילה · 3/3 משבצות · 7 בתור · 2 דולגו" when night mode runs.
  String? night;

  /// "מה לבדוק" (#108): finished tasks that wait for a deploy or for him to check, newest first.
  List<AwaitingTask> awaiting;

  /// "ביקשת" (#118): his requests to workers whose answer he hasn't read, newest first.
  List<AskedRequest> asked;

  /// "בעבודה ובתור" (#128): every task not done, running first, then what waits for him, the queue in its order, the blocked.
  List<OpenTask> get openTasks => _openTasks ?? OpenTask.fromTickets(tickets, leadOf: {for (final p in projects) p.id: teams[p.teamId ?? p.id]?.leadId});

  set openTasks(List<OpenTask> v) => _openTasks = v;

  /// What each task was promised to take (`GET /api/estimates`), by task id; empty from an hq without it.
  Map<int, Estimate> estimates = {};

  /// hq's list; null from an hq before it (and the mockup): derived from the tickets as they are now.
  List<OpenTask>? _openTasks;

  /// The open tasks [identityId] opened: what its row in the conversations shows ("מה פתוח אצלי").
  List<OpenTask> openedBy(String identityId) => [
    for (final t in openTasks)
      if (t.openedBy == identityId) t,
  ];

  /// The head of the conversations screen (GET /api/home); null from an hq without it (the screen draws hq's default shape itself).
  HomeRecipe? home;

  /// His latest messages both ways (hq: the last 200), newest first: what v2's search reads for content.
  List<RecentLine> recent = [];

  /// What asks him now: the one source for "מחכה לך" (the chip, each chat's third line, the counts, the badge). An
  /// answered one, or a GO a newer one replaced, leaves all of them at once.
  List<WaitItem> get needsYou => [for (final w in waiting) if ((w.state == WaitState.open || w.state == WaitState.pending) && !superseded(w)) w];
  int get waitingCount => needsYou.length;

  /// A GO request with a newer one open from the same worker (#258): only the newest asks him; the older
  /// ones fold to "הוחלפה בבקשה חדשה" and leave "מחכה לך".
  bool superseded(WaitItem w) {
    if (w.kind != WaitKind.go) return false;
    bool open(WaitItem x) => x.state == WaitState.open || x.state == WaitState.pending || x.state == WaitState.notNow;
    return waiting.any((x) => !identical(x, w) && x.kind == WaitKind.go && x.from == w.from && open(x) && _newer(x, w));
  }

  /// Raised after: by hq's time, else by its inbox id, else by its place in the list.
  bool _newer(WaitItem a, WaitItem b) {
    if (a.createdAt != null && b.createdAt != null && a.createdAt != b.createdAt) return a.createdAt!.isAfter(b.createdAt!);
    if (a.inboxId != null && b.inboxId != null) return a.inboxId! > b.inboxId!;
    return waiting.indexOf(a) > waiting.indexOf(b);
  }

  /// The number on "שיחות" and the app icon: unread messages, muted conversations left out (as in WhatsApp).
  int get unreadCount => conversations.fold(0, (n, c) => c.muted ? n : n + c.unread);

  ConversationSummary? conversation(String identityId) => conversations.where((c) => c.identityId == identityId).firstOrNull;

  /// The switches of the new design (hq's `toggles`). Each is read where it applies, so turning one off brings back
  /// today's screens with no data to convert.
  static const kWorkspaceTerm = 'workspace-term', kNamesManagersOnly = 'names-managers-only', kTalkManagersOnly = 'talk-managers-only', kNewDesign = 'new-design';

  bool switchOn(String key) => automations.any((a) => a.key == key && a.enabled);

  /// The company's manager and every team's lead.
  bool isManager(String id) => id == managerId || teams.values.any((t) => t.leadId == id);

  /// A worker as it is shown: under [kNamesManagersOnly], whoever is not a manager goes by the role alone.
  Identity who(String id) {
    final known = identities[id] ?? (id == kSystemId ? kSystem : Identity(id: id, name: id, title: '', teamId: ''));
    return id == kSystemId || id == 'owner' || !switchOn(kNamesManagersOnly) || isManager(id) ? known : known.byRole;
  }

  /// [who] for a row of the organization tree, which has its own names.
  OrgPerson shown(OrgPerson p) => !switchOn(kNamesManagersOnly) || isManager(p.id)
      ? p
      : OrgPerson(id: p.id, name: p.title.isEmpty ? UiCopy.copy.teamMember : p.title, title: '', manager: p.manager, project: p.project, active: p.active, tasks: p.tasks);

  Iterable<Identity> get people => identities.keys.map(who);

  /// Who he writes to about [id]'s work under [kTalkManagersOnly]: its project's lead, else its team's, else the
  /// company's manager. Null: to [id] itself (the switch is off, it is a manager, or there is no manager to name).
  Identity? talksThrough(String id) => switchOn(kTalkManagersOnly) ? _managerFor(id) : null;

  /// [talksThrough] for the Android layer, which answers from a notification without Flutter: worker -> manager (a
  /// manager -> itself), and under '' the manager of a worker that is not here yet.
  Map<String, String> get replyManagers => {
    for (final id in identities.keys) id: _managerFor(id)?.id ?? id,
    '': ?_managerFor('')?.id,
  };

  Identity? _managerFor(String id) {
    if (id == kSystemId || isManager(id)) return null;
    final project = projectOf(id), known = identities[id];
    final teamIds = [if (project != null) ...[projects.where((p) => p.id == project).firstOrNull?.teamId, project], known?.teamId, known?.host];
    final lead = teamIds.map((t) => teams[t]?.leadId).nonNulls.firstOrNull ?? (managerId.isEmpty ? null : managerId);
    return lead == null || !identities.containsKey(lead) ? null : who(lead);
  }

  /// A worker the owner can talk to. hq itself (the accounts manager, pairing, failures) is not:
  /// it has no conversation, and a message to it reaches no one (#55).
  bool canChat(String id) => id != kSystemId;

  /// The conversations he can add something new to: not one that goes through a manager.
  List<String> get writable => [for (final c in conversations) if (canChat(c.identityId) && talksThrough(c.identityId) == null) c.identityId];
  Team? teamOf(String identityId) => teams[identities[identityId]?.teamId];

  /// "מפתחת · voice-bot": the title, then the team or project the worker belongs to, wherever a worker is
  /// shown (#40). The team is left out when the title already names it ("מנכ"לית החברה").
  String roleLine(String identityId, {bool short = false}) {
    final who = this.who(identityId);
    final title = short ? who.short : who.title;
    final team = teamOf(identityId);
    if (team == null || team.name.isEmpty) return title;
    if (title.contains(team.name) || title.contains(team.id)) return title;
    // A Latin name ("voice-bot") is isolated, so its hyphen stays inside it in the RTL line.
    final name = RegExp(r'[\u0590-\u05FF]').hasMatch(team.name) ? team.name : ltr(team.name);
    return title.isEmpty ? name : '$title · $name';
  }

  /// The projects he goes in by (org.yaml `projects`, active ones, in its order). An hq without them (and the
  /// mockup company) has project teams instead: each is a project by its team's name. Never the task teams:
  /// every task worker has a team of its own, named after its host ("החברה" sixteen times, app-gap §1).
  List<ProjectInfo> get activeProjects {
    if (projects.isNotEmpty) return [for (final p in projects) if (p.active) p];
    return [for (final t in teams.values) if (!t.permanent && identities.values.any((i) => i.teamId == t.id && !i.temp)) ProjectInfo(id: t.id, name: t.name, active: true, teamId: t.id, symbol: t.symbol)];
  }

  /// A project id as he calls it: org.yaml's name, else its team's, else the id itself ("lumo" → "האפליקציה לומו").
  String projectName(String id) => projects.where((p) => p.id == id).firstOrNull?.name ?? teams[id]?.name ?? id;

  ProjectInfo? project(String? id) => id == null ? null : activeProjects.where((p) => p.id == id).firstOrNull;

  /// The project [identityId] works for: its own (hq), else the project its team belongs to; null for a standing team.
  String? projectOf(String identityId) {
    final who = identities[identityId];
    if (who == null) return null;
    if (who.project != null) return who.project;
    return activeProjects.where((p) => (p.teamId ?? p.id) == who.teamId).firstOrNull?.id;
  }

  /// The tones projects without their own in org.yaml get, by their place there: the first six are the furthest apart. A
  /// standing team never takes one of these, so adding a team moves no project's colour.
  static const kProjectTones = ['blue', 'clay', 'green', 'violet', 'plum', 'sky', 'navy', 'brown', 'olive'];

  /// The main manager's, and everyone's outside the projects.
  static const kManagerTone = 'yellow', kCompanyTone = 'teal';

  /// With the paused ones, which keep their place, so pausing one moves no other's colour.
  List<ProjectInfo> get _placed => projects.isNotEmpty ? projects : activeProjects;

  String? projectTone(String projectId) {
    final list = _placed;
    final i = list.indexWhere((p) => p.id == projectId);
    if (i < 0) return null;
    return teams[list[i].teamId ?? projectId]?.tone ?? kProjectTones[i % kProjectTones.length];
  }

  /// A team's hue: its project's, else its own in org.yaml, else the main manager's or the company's.
  String? teamTone(String teamId) {
    final project = _placed.where((p) => (p.teamId ?? p.id) == teamId).firstOrNull;
    if (project != null) return projectTone(project.id);
    final team = teams[teamId];
    return team?.tone ?? (teamId == identities[managerId]?.teamId ? kManagerTone : team?.permanent == true ? kCompanyTone : null);
  }

  /// The hue of [identityId]'s face: its project's, else its team's (an errand's worker: the team it works for). The
  /// manager's own is his alone.
  String? toneOf(String identityId) {
    final project = projectOf(identityId), who = identities[identityId];
    if (project != null) return projectTone(project);
    if (who == null) return null;
    return toneIn(identityId, who.host ?? who.teamId);
  }

  /// The hue of [identityId] as a worker of [teamId], also when it is no longer in the company (an earlier day of the map).
  String? toneIn(String identityId, String teamId) =>
      identityId != managerId && teamId == identities[managerId]?.teamId ? kCompanyTone : teamTone(teamId);

  /// The active project [identityId] leads; null for the main manager and anyone who leads none.
  String? leads(String identityId) => identityId == managerId
      ? null
      : activeProjects.where((p) => teams[p.teamId ?? p.id]?.leadId == identityId).firstOrNull?.id;

  /// A finished task worker (APP-SPEC §4.3): its conversation shows "סיים" and goes below the live ones.
  bool isDone(String identityId) => who(identityId).temp && presence[identityId]?.status == WorkerStatus.done;

  /// Who gets what he writes to [identityId], when it finished and that is someone else; null = it does.
  Identity? messagesGoTo(String identityId) {
    final to = presence[identityId]?.finished?.messagesTo;
    return to == null || to == identityId ? null : who(to);
  }
}

/// One message from [CompanyData.recent]: whose conversation, its first line, when, and whether he wrote it.
typedef RecentLine = ({String id, String text, DateTime at, bool mine});

/// Result of a command that reaches the server. Failure text is one plain sentence (design-taste §7).
class CommandResult {
  const CommandResult.ok() : ok = true, _error = null, _copy = null, transient = false, gone = false;
  const CommandResult.fail(String? error, {this.transient = false, this.gone = false}) : _error = error, _copy = null, ok = false; // ignore: prefer_initializing_formals
  const CommandResult.localized(String Function() copy, {this.transient = false, this.gone = false}) : _copy = copy, _error = null, ok = false; // ignore: prefer_initializing_formals
  final bool ok;
  final String? _error;
  /// Worded in his language when read, so a language switch also changes a failure already shown.
  final String Function()? _copy;
  String? get error => _copy?.call() ?? _error;

  /// It never got an answer from hq (no link, a timeout, the proxy while hq restarts): the same
  /// request may go again later. A refusal (4xx) is not transient.
  final bool transient;

  /// hq answered that the item is already handled or gone (404/409): a race with another device or a
  /// worker, not a fault. Shown, not sent as an error.
  final bool gone;
}

/// One Claude account as the switch button in settings shows it (B.7).
class AccountInfo {
  const AccountInfo({required this.name, required this.label, required this.usable, this.room, this.note, this.blocked = false});
  final String name;
  final String label;
  final bool usable;
  final bool blocked;

  /// Percent left in the tighter window (5 hours / week), when known.
  final num? room;
  final String? note;
}

class AccountsView {
  const AccountsView({required this.accounts, this.pinned, this.active});
  final List<AccountInfo> accounts;

  /// "כולם ל-X"; null = automatic.
  final String? pinned;
  final String? active;
}

abstract class Backend extends ChangeNotifier {
  /// Stable company boundary for drafts and uploaded attachment ids.
  String? get storageScope => null;
  CompanyData? get data;
  SystemStatus get status;

  /// Short label shown in settings: "הדגמה" or the server host.
  String get label;

  /// What this device kept from last time is in [data], before anything is asked of the server. [start] does it when it
  /// was not done.
  Future<void> restore() async {}
  Future<void> start();

  /// What is on screen is from before, and is being read again now.
  final updating = ValueNotifier<bool>(false);

  /// The last answer to [taskProgress], also from before the app closed.
  List<TaskProgress>? get lastProgress => null;

  /// Reformat client-derived labels from retained input, without changing worker content.
  void relocalize() {}

  Future<List<TaskProgress>> taskProgress() async => [for (final t in data?.openTasks ?? <OpenTask>[]) TaskProgress(
    id: t.id, title: t.title, project: t.project, worker: t.worker, openedBy: t.openedBy,
    stage: null, state: t.state.name)];
  Future<TaskProgress?> taskDetail(int id) async => (await taskProgress()).where((t) => t.id == id).firstOrNull;
  Future<TaskActivity> taskActivity(int id) async => const TaskActivity();
  Future<List<OrgPerson>> organization() async => [for (final p in data?.identities.values ?? <Identity>[]) OrgPerson(
    id: p.id, name: p.name, title: p.title, manager: data?.teamOf(p.id)?.leadId == p.id ? (data?.managerId.isNotEmpty == true ? data?.managerId : null) : data?.teamOf(p.id)?.leadId)];
  Future<CommandResult> startTask(int id) async => const CommandResult.fail(null);
  /// Open on GitHub and not started. [refresh]: he asked to read GitHub again now.
  Future<List<ProjectTickets>> tickets({bool refresh = false}) async => [for (final p in data?.activeProjects ?? <ProjectInfo>[]) ProjectTickets(project: p.id, connected: false)];
  Future<TicketStart> startTicket(String project, int number) async => TicketStart.failed;
  Future<bool> revealMessage(String identity, String message) async => data?.chats[identity]?.items.any((m) => m.id == message || m.id == 'msg:$message') ?? false;

  Future<List<SearchHit>> search(String query) async => searchLocal(data, query);

  Future<CommandResult> answerAsk(String askId, AskOption option, {String? from});

  /// Free text (and images, [UserMsg.attachments] style) as the answer to a question.
  Future<CommandResult> freeAnswer(String askId, String text, {List<Attachment> attachments = const [], bool dictated = false});
  Future<CommandResult> go(WaitItem item);

  /// "לא עכשיו": the item stays open, below the rest, on every device and after a refresh.
  Future<CommandResult> notNow(WaitItem item);

  /// Takes back a "לא עכשיו" (its "ביטול").
  Future<CommandResult> resume(WaitItem item);

  /// "בוצע" (`done`), "נכשל" (`failed`) or "לא רלוונטי" (`irrelevant`, #297) on a finished task's card (#219): it
  /// leaves "מחכה לך" and "מה לבדוק", and on the last two whoever opened the task is told which.
  Future<CommandResult> awaitingOutcome(WaitItem item, String outcome) async {
    item.state = WaitState.answered;
    final d = data;
    final task = int.tryParse(item.ref?.replaceFirst('task-', '') ?? '');
    if (d != null && task != null) {
      d.awaiting = [
        for (final x in d.awaiting)
          if (x.id != task) x,
      ];
    }
    notifyListeners();
    return const CommandResult.ok();
  }

  /// Closes the item without doing it; the worker who asked is told.
  Future<CommandResult> dismiss(WaitItem item);
  Future<CommandResult> retry(WaitItem item);

  /// Sends a message; the backend updates [UserMsg.delivery] as acks come in.
  Future<CommandResult> send(String identityId, UserMsg msg);

  /// The bytes of an attached image the server holds (`GET /api/uploads/:id`); null when it can't.
  Future<Uint8List?> attachmentData(String id) async => null;
  final artifactRevision = ValueNotifier<int>(0);
  Future<Map<String, dynamic>?> artifact(String id) async => null;
  Future<Map<String, dynamic>> openArtifact(String id, int version) async => throw StateError('artifact unavailable');
  Future<bool> keepArtifact(String id) async => false;

  /// A document (ui/media/document.dart): its text, and what he marked and wrote on it.
  Future<Map<String, dynamic>> document(String id, int version) async => throw StateError('document unavailable');
  Future<Uint8List?> documentImage(String id, int version, String src) async => null;

  /// [choice] null takes the mark off. Nothing reaches the worker until [sendDocumentChoices].
  Future<CommandResult> markDocument(String id, int version, String section, String? choice) async => const CommandResult.fail(null);
  Future<CommandResult> sendDocumentChoices(String id, int version, {required String msgId, required String to}) async => const CommandResult.fail(null);
  Future<CommandResult> noteOnDocument(String id, int version, String text, {required String msgId, required String to, String? section, bool dictated = false}) async => const CommandResult.fail(null);

  /// A signed link to an HTML attachment on the sandboxed artifact origin (`POST /api/uploads/:id/open`).
  Future<String> openHtmlAttachment(String id) async => throw StateError('html unavailable');
  Future<Uint8List?> artifactThumb(String id) async => null;
  @override
  void dispose() {
    artifactRevision.dispose();
    super.dispose();
  }

  ({Uri url, Map<String, String> headers})? mediaSource(String id) => null;
  Future<String?> attachmentTranscript(String id) async => null;
  Future<Uint8List?> attachmentPreview(String id) async => null;
  Future<List<String>> archiveEntries(String id) async => [];
  Future<Uint8List?> archiveEntry(String id, String name) async => null;
  Future<Uint8List?> attachmentThumb(String id) => attachmentData(id);
  Future<Attachment?> uploadAttachment(Attachment a, {Future<void> Function()? changed}) async => a.uploaded('demo-${a.name}');
  Future<List<Map<String, dynamic>>> files({String? chat, int? task, String? kind}) async => [];

  /// His choice for a message the busy server keeps ([UserMsg.serverBusy]): to wait for the worker, or to send it to the lead now.
  Future<CommandResult> chooseBusy(String identityId, UserMsg msg, {required bool toLead}) async => const CommandResult.fail(null);

  Future<CommandResult> retract(String identityId, String msgId);
  Future<CommandResult> stop(String identityId);
  Future<CommandResult> setAutomation(String key, bool enabled);
  Future<CommandResult> setFocus(bool on);

  /// The icon in a project's circle, a Lucide name; null for the letter of its name.
  Future<CommandResult> setProjectIcon(String project, String? icon) async => const CommandResult.fail(null);

  /// Icons for [text], best first; null when they did not come. With a project's id as [key], hq adds what its charter says.
  Future<List<String>?> suggestIcons(String key, String text) async => null;
  Future<CommandResult> wake(String teamId);
  Future<CommandResult> handoffDone(WaitItem item);

  /// B.7 accounts for the switch button; null when this backend has none (the demo).
  Future<AccountsView?> accounts() async => null;

  /// "כולם ל-X": new shifts go to [name], live ones move at their next turn boundary. null = automatic.
  Future<CommandResult> pinAccount(String? name) async => CommandResult.localized(() => UiCopy.copy.accountsUnavailableDemo);

  /// Called when a conversation opens (hq: replay events for that identity).
  Future<void> openConversation(String identityId) async {}

  /// A chat screen for [identityId] is now on screen (pushed, or switched to on desktop). Paired
  /// with [closeConversation]; the most recent one still on screen is the open conversation.
  void showConversation(String identityId) {}

  /// That screen left: what arrives for it from now on is not "read" (unless another screen for
  /// the same worker is still showing).
  void closeConversation(String identityId) {}

  /// The app came to the front or went to the background: an open conversation is read only while he sees it,
  /// and a message there alerts him only when he doesn't.
  void setVisible(bool visible) => looking.value = visible;

  /// The app is in front, as [setVisible] last said.
  final looking = ValueNotifier(true);

  /// [shown] are on screen in [identityId]'s conversation now (none: something else changed). He reads a message when it
  /// appears, not when its conversation opens. A screen may say this on every frame: it costs a request only when he read on.
  void messagesInView(String identityId, List<TextMsg> shown) {}

  /// The app went to the background ([AppForeground]) or came back: in the background no socket, no polling, no
  /// timers (alerts come through FCM); back in front it connects again and catches up on what happened meanwhile.
  void setForeground(bool foreground) {}

  /// When he last left [screen] ("chats"), as the server keeps it for all his devices; null when it has none.
  DateTime? seenAt(String screen) => null;

  /// He left [screen] at [at]: what happens after it is "מאז שהיית פה" next time, on every device.
  Future<void> markSeen(String screen, DateTime at) async {}

  /// "בדקתי" (#108): [t] leaves "מה לבדוק" at once, on every device; it comes back when the server didn't take it.
  Future<CommandResult> checked(AwaitingTask t) async {
    final d = data;
    if (d != null) {
      d.awaiting = [
        for (final x in d.awaiting)
          if (x.id != t.id) x,
      ];
      notifyListeners();
    }
    return const CommandResult.ok();
  }

  /// One day of the company for the map ("2026-10-21"); null when it can't be had. Every message is a line without its text.
  Future<MapDay?> companyDay(String date) async => null;

  /// The machines, who holds them by project and who waits for room (`GET /api/resources`); null when it can't be had.
  Future<ResourcesView?> resources() async => null;

  /// The text of one of that day's messages, when he touches its line.
  Future<MapBody?> companyMessage(String id) async => null;

  /// "השתקה" for 8 hours, a week or always, or its undo; kept on the server, the same on every device.
  Future<CommandResult> mute(String identityId, MuteFor duration) async => CommandResult.localized(() => UiCopy.copy.mutingUnavailableHere);
}

class UploadFailure implements Exception {
  UploadFailure(this.status);
  final int status;
  bool get transient => status == 408 || status == 429 || status >= 502 && status <= 504;
}
