import 'package:agent_company/l10n/ui_copy.dart';

// Domain model of the app. Shapes follow docs/app/chat.md §8 (ChatItem) and the hq DTOs
// in packages/shared (InboxItemDTO, AskDTO, BoardEntry). Rendering never reads hq JSON directly.
import 'dart:typed_data';

enum Gender { f, m }

/// The owner's and the manager's names, as hq reads them from org.yaml (`/api/board` `names`). hq's own
/// texts are built from the same names (packages/shared/src/names.ts), so the app reads them back by them.
class CompanyNames {
  const CompanyNames({
    required this.ownerId,
    required this.owner,
    required this.ownerGender,
    this.placeholder = false,
    required this.managerId,
    required this.manager,
    required this.managerGender,
  });

  /// org.yaml `owner` ("ran"), not the protocol id `owner`.
  final String ownerId;
  final bool placeholder;
  final String owner;
  final Gender ownerGender;
  final String managerId;
  final String manager;
  final Gender managerGender;

  /// Before hq has said (and from an hq too old to say): the defaults of names.ts.
  static CompanyNames get fallback =>
      CompanyNames(ownerId: 'owner', placeholder: true, owner: UiCopy.copy.companyOwner, ownerGender: Gender.m, managerId: 'manager', manager: UiCopy.copy.companyManager, managerGender: Gender.m);

  static CompanyNames fromJson(Object? j) {
    if (j is! Map) return fallback;
    final o = j['owner'], m = j['manager'];
    String str(Object? p, String key, String or) => p is Map && p[key] is String && (p[key] as String).isNotEmpty ? p[key] as String : or;
    Gender gender(Object? p) => p is Map && p['gender'] == 'female' ? Gender.f : Gender.m;
    return CompanyNames(
      ownerId: str(o, 'id', fallback.ownerId),
      owner: str(o, 'name', fallback.owner),
      ownerGender: gender(o),
      managerId: str(m, 'id', fallback.managerId),
      manager: str(m, 'name', fallback.manager),
      managerGender: gender(m),
    );
  }

  /// The owner's form of a word: `o('סגר', 'סגרה')`.
  String o(String male, String female) => ownerGender == Gender.f ? female : male;
  String m(String male, String female) => managerGender == Gender.f ? female : male;
}

/// The names in force: set from every board hq sends (hq_backend.dart).
CompanyNames? _companyNames;
CompanyNames get companyNames => _companyNames ?? CompanyNames.fallback;
set companyNames(CompanyNames value) => _companyNames = value.placeholder ? null : value;

/// Derived status, always shown as icon + word (APP-SPEC §6.2).
enum WorkerStatus { free, working, waiting, blocked, stuck, restarting, resting, done }

class Team {
  const Team({required this.id, required this.name, required this.symbol, this.leadId, this.permanent = true, this.tone});
  final String id;
  final String name;

  /// org.yaml's `tone` (language-v2 §3), the hue on its workers' faces; null = the app gives one (`CompanyData.toneOf`).
  final String? tone;

  /// Material Symbols name (APP-SPEC §6.1 table), e.g. `local_shipping`.
  final String symbol;
  final String? leadId;
  final bool permanent;
}

/// hq itself as a sender: questions and notes from the server (accounts, pairing, failures).
/// Shown by name and with a symbol, never as a worker called "hq" (#55).
const kSystemId = 'hq';
Identity get kSystem => Identity(id: kSystemId, name: UiCopy.copy.system2, title: UiCopy.copy.messageFromServer, teamId: '');

/// "לדנה", and "למערכת" (the article drops after ל).
String toName(String name) => name == kSystem.name ? UiCopy.copy.system3 : UiCopy.copy.to(name);

class Identity {
  const Identity({required this.id, required this.name, required this.title, required this.teamId, this.gender = Gender.m, this.temp = false, this.taskRef, this.project, this.host, String? short})
    : short = short ?? title;
  final String id;
  final String name;
  final String title;

  /// Short title for the narrow desktop list ("ניטור", "כספים").
  final String short;
  final String teamId;
  final Gender gender;

  /// Task-team worker or one-off helper: dashed monogram ring (APP-SPEC §6.1).
  final bool temp;

  /// e.g. `t3711` for a task-team worker ("עידו · מפתח · t3711").
  final String? taskRef;

  /// The project it works for (hq `project`; a task errand: its host's), null for a standing team outside any project.
  final String? project;

  /// The standing team a task errand was opened from (hq `hostTeam`), null for everyone else.
  final String? host;

  String get initial => name.characters.first;

  /// The same worker without its name: the role stands in for it.
  Identity get byRole => Identity(id: id, name: title.isEmpty ? UiCopy.copy.teamMember : title, title: '', teamId: teamId, gender: gender, temp: temp, taskRef: taskRef, project: project, host: host);
}

extension on String {
  Iterable<String> get characters => runes.map(String.fromCharCode);
}

class Presence {
  const Presence({required this.status, this.activity, this.blockedOn, this.shift, this.shiftSince, this.contextPct, this.currentTask, this.queued = 0, this.machine, this.stuckSince, this.finished});
  final WorkerStatus status;

  /// Stuck: since when (hq `stuck_since`), for "תקועה 40 דקות" in its chat row; null when not stuck or unknown.
  final DateTime? stuckSince;

  /// What a task worker finished (hq `finished`); null while its task is open, and from an hq without it.
  final FinishedWork? finished;

  /// The machine its shift runs on (hq `shift.machine`): hq-host, or another server that takes task shifts.
  final String? machine;

  /// The task it is on now (hq `current_task`), for a standing worker on the org tab; null between tasks.
  final String? currentTask;

  /// Tasks handed to it that wait their turn (hq `queued`): a standing worker takes one at a time.
  final int queued;

  /// What the worker is doing right now, in words: "מריץ בדיקות", "כותבת".
  final String? activity;
  final String? blockedOn;
  final int? shift;
  final String? shiftSince;
  final int? contextPct;

  Presence copyWith({WorkerStatus? status, String? activity, bool clearActivity = false}) => Presence(
    status: status ?? this.status,
    activity: clearActivity ? null : (activity ?? this.activity),
    blockedOn: blockedOn,
    shift: shift,
    shiftSince: shiftSince,
    contextPct: contextPct,
    currentTask: currentTask,
    queued: queued,
    machine: machine,
    stuckSince: stuckSince,
    finished: status == null || status == WorkerStatus.done ? finished : null,
  );
}

/// The task a worker finished, and who gets what he writes to it now ([messagesTo], null = nobody). When that is the worker
/// itself, [lead] is who else he can send it to; null = nobody, or an hq that does not offer it.
class FinishedWork {
  const FinishedWork({required this.task, required this.title, this.summary, required this.at, this.messagesTo, this.why, this.lead, this.cache});
  final int task;
  final String title;
  final String? summary;
  final DateTime at;
  final String? messagesTo;

  /// Why it cannot answer itself (hq `why`: codex, other_machine, never_ran); null = it can, or an older hq.
  final String? why;

  final String? lead;

  /// When it answers itself: it goes on with its whole conversation, until `until`. Null = it answers from its summary.
  final ({int tokens, DateTime until})? cache;

  static FinishedWork? parse(Object? o) => o is Map && o['task'] is int && o['at'] is int
      ? FinishedWork(
          task: o['task'] as int,
          title: o['title'] as String? ?? '',
          summary: o['summary'] as String?,
          at: DateTime.fromMillisecondsSinceEpoch(o['at'] as int),
          messagesTo: o['messages_to'] as String?,
          why: o['why'] as String?,
          lead: o['lead'] as String?,
          cache: switch (o['cache']) {
            {'tokens': final int tokens, 'until': final int until} => (tokens: tokens, until: DateTime.fromMillisecondsSinceEpoch(until)),
            _ => null,
          },
        )
      : null;
}

// ───────────────────────────── waiting for you (home) ─────────────────────────────

/// Sort order of APP-SPEC §4.2: urgent prod, blocking ask, GO, login, failure, a finished task to check, soft ask.
/// `awaiting` (#219): a finished task that waits on him to check or verify something; "עובד" or "לא עובד".
enum WaitKind { urgentProd, blockingAsk, go, login, failure, awaiting, softAsk }

enum WaitState { open, pending, answered, notNow }

class AskOption {
  const AskOption({required this.id, required this.label, String? shortLabel, this.primary = false}) : shortLabel = shortLabel ?? label;
  final String id;
  final String label;

  /// Notification label, must keep the meaning ("ניסיון נוסף אחרי 24 ש'").
  final String shortLabel;
  final bool primary;
}

/// Under a decision: the full report, the PR. hq sends them as full links; what it does not have is not shown.
enum WaitLinkKind { report, pr }

class WaitLink {
  const WaitLink(this.kind, this.url);
  final WaitLinkKind kind;
  final String url;
}

class WaitItem {
  WaitItem({
    required this.id,
    required this.kind,
    required this.from,
    required this.time,
    required this.kicker,
    required this.body,
    List<AskOption> options = const [],
    this.askId,
    this.inboxId,
    this.sourceKind,
    this.domain,
    this.link,
    this.links = const [],
    this.doneLine,
    this.state = WaitState.open,
    this._answerLine,
    this.answerLineBuilder,
    this.createdAt,
    this.headline,
    this.action,
    this.ref,
    this.managerNote,
    this.managerNoteBy,
    String? short,
  }) : short = short ?? kicker,
       _options = options; // ignore: prefer_initializing_formals

  /// The first line in his words ("עדכון לאפליקציה: תמונות בצ'אט"); [body] is the details under it.
  /// Null on items from before workers gave one: the body is all there is.
  final String? headline;
  final String? action;

  /// The manager's note on an escalated ask (hq's `manager_note`): its own line under the card, which stays the asker's.
  /// Null when there is none, and from an hq before the field.
  final String? managerNote;
  final String? managerNoteBy;

  /// hq's ref of the inbox item (the ask id, or the request_go op id): his answer message carries it.
  final String? ref;

  /// When it was raised (hq's created_at): where its card sits in the conversation.
  final DateTime? createdAt;

  /// One-line peek for the desktop context column.
  final String short;
  final String id;
  final WaitKind kind;
  final String from;

  /// Display time: "14:02" or "לפני 6 דק'".
  final String time;

  /// The small bold line: "חוסם · עובר ליואב בעוד 7 דק'", "GO לפרודקשן · לומו 1.1.20".
  final String kicker;

  /// Markup (see RichLine): backticks for mono LTR runs.
  final String body;

  /// One-tap answers (asks, GO). GO uses a primary option with id `go`.
  /// A GO's [askId] is `inbox:<id>`: it has no ask behind it, and is answered through the inbox item.
  final List<AskOption> _options;
  List<AskOption> get options => kind == WaitKind.awaiting ? kAwaitingOptions : _options;
  final String? askId;
  final int? inboxId;
  final String? sourceKind;
  final String? domain;

  /// The one-time tab handoff link from hq (B.9); "פתיחה" goes there. Null when hq gave none.
  final String? link;

  /// "הדוח המלא", "ה-PR" (hq's `links`).
  final List<WaitLink> links;

  /// What the collapsed row says after delivery ("GO נשלח · דנה מתחילה פריסה").
  final String? doneLine;
  WaitState state;
  String? _answerLine;
  String? Function()? answerLineBuilder;
  String? get answerLine => answerLineBuilder?.call() ?? _answerLine;
  set answerLine(String? value) {
    _answerLine = value;
    answerLineBuilder = null;
  }

  bool get blocking => kind != WaitKind.softAsk && kind != WaitKind.awaiting;

  /// He tapped "נכשל" on a finished task's card (#219): its folded line gets `close`, not `check`.
  bool failed = false;

  /// The option he tapped on a finished task's card (`done`, `failed`, `irrelevant`), for its folded line's icon.
  String? outcome;
}

/// "עובד" and "לא עובד" on a task he was asked to check (#219). One tap each; "לא עובד" asks for nothing more.
// #297: "לא רלוונטי" takes it off without telling anyone it failed.
List<AskOption> get kAwaitingOptions => [
  AskOption(id: 'done', label: UiCopy.copy.works, primary: true),
  AskOption(id: 'failed', label: UiCopy.copy.notWorking),
  AskOption(id: 'irrelevant', label: UiCopy.copy.noLongerRelevant),
];

class DecisionByManager {
  const DecisionByManager({required this.by, required this.text, required this.time});
  final String by;
  final String text;
  final String time;
}

class TeamActivity {
  const TeamActivity({required this.symbol, required this.team, required this.line, this.dormant = false});
  final String symbol;
  final String team;
  final String line;
  final bool dormant;
}

// ───────────────────────────── conversations ─────────────────────────────

class ConversationSummary {
  const ConversationSummary({
    required this.identityId,
    required this.lastLine,
    required this.time,
    this.lastIsMine = false,
    this.unread = 0,
    this.diffStat,
    this.extra,
    this.pinned = false,
    this.muted = false,
    this.at,
    this.delivery,
    this.text,
    this.msgId,
  });
  final String identityId;
  final String lastLine;
  final String time;

  /// When the last message was sent, his or theirs (v2: "שעה היום, אתמול, או תאריך"); null from older data.
  final DateTime? at;

  /// He wrote last: how far that message got (v2: `schedule`, `done`, `done_all` before "אתה: "). Null: they did.
  final Delivery? delivery;

  /// The last line without the "את/ה: " the v1 row puts before his own (v2 says it with the ticks).
  final String? text;

  /// hq's id of that message, so a later delivery state moves the ticks on the row too.
  final String? msgId;

  /// The last line is from the worker (bold-ish) or the system (muted). Mockup: `.t2` vs `.t2.m`.
  final bool lastIsMine;
  final int unread;

  /// "+48 −11" when there are open code changes.
  final String? diffStat;

  /// Extra text after the status ("· יואב פתח לו עוזר").
  final String? extra;
  final bool pinned;

  /// Muted (hq `muted_until`): its count shows, but it alerts nothing and stays out of the total.
  final bool muted;

  ConversationSummary copyWith({int? unread, bool? muted, Delivery? delivery}) => ConversationSummary(
    identityId: identityId,
    lastLine: lastLine,
    time: time,
    lastIsMine: lastIsMine,
    unread: unread ?? this.unread,
    diffStat: diffStat,
    extra: extra,
    pinned: pinned,
    muted: muted ?? this.muted,
    at: at,
    delivery: delivery ?? this.delivery,
    text: text,
    msgId: msgId,
  );
}

/// How long "השתקה" lasts (hq `POST /api/conversations/:id/mute {for}`); [off] is "ביטול השתקה".
enum MuteFor {
  hours8('8h'),
  week('week'),
  always('always'),
  off('off');

  const MuteFor(this.wire);
  final String wire;
  String get label => switch (this) {
    hours8 => UiCopy.copy.n8Hours,
    week => UiCopy.copy.oneWeek,
    always => UiCopy.copy.always,
    off => UiCopy.copy.unmute2,
  };
}

// ───────────────────────────── chat items (chat.md §2, §8) ─────────────────────────────

/// [forwarded]: its worker had finished, and someone else has it ([UserMsg.forwarded]). [failed]: nobody has it.
enum Delivery { pendingConnection, queued, delivered, read, handled, forwarded, failed }

/// Who has a message its worker was no longer there to get: the copy's id in the conversation with [to], and the first
/// answer to it there (hq `forwarded`).
typedef ForwardedTo = ({String to, String id, String? reply});

/// `choose`: hq asks him. `wait`: he said it waits for the worker. `failed`: there was room, but the worker did not come up.
enum BusyState { choose, wait, failed }

/// [lead]: who can take it instead, null = nobody
/// (hq `waiting_on.busy`).
typedef ServerBusy = ({BusyState state, String? lead});

enum Priority { now, next, later }

enum Outcome { ok, error, interrupted, running }

sealed class ChatItem {
  ChatItem({required this.id, required this.ts, this.seq = 0});
  final String id;
  final DateTime ts;
  int seq;
}

class UserMsg extends ChatItem {
  UserMsg({
    required super.id,
    required super.ts,
    required this.text,
    this.delivery = Delivery.delivered,
    this.priority = Priority.next,
    this.replyTo,
    this.ref,
    this.passOn = false,
    this.attachments = const [],
    this.waitingOn,
    this.forwarded,
    this.serverBusy,
    this.submitted = false,
    this.dictated = false,
    super.seq,
  });
  bool cancelled = false;
  bool submitted;

  /// He dictated it, all or part: hq tells the worker some words may be misheard. Not shown in the chat.
  final bool dictated;
  String text;
  Delivery delivery;
  Priority priority;
  Quote? replyTo;

  /// hq's id for it when hq kept it under another one: words sent while a question is open are stored as the answer to it.
  String? storedId;

  /// What it is about, for hq (`task-<id>`): sent from a task's page, it belongs to that task, not to whatever the worker does now.
  final String? ref;

  /// To a finished worker: he chose whoever is responsible for its task instead of it (hq `pass_on`).
  final bool passOn;

  /// His `now` waits for this running tool (one that is not safe to stop), until the worker reads it.
  WaitingOn? waitingOn;

  ForwardedTo? forwarded;

  /// The server is too busy for its finished worker to answer now: hq keeps it, and he chooses.
  ServerBusy? serverBusy;

  /// Images sent with the message. Replaced by the uploaded ones (with hq ids) once they are up.
  List<Attachment> attachments;
}

/// The tool a message waits for (hq `waiting_on`): the bubble says what, and for how long.
class WaitingOn {
  const WaitingOn({required this.tool, this.command, required this.since});
  final String tool;

  /// Bash: the command line.
  final String? command;
  final DateTime since;

  static WaitingOn? parse(Object? o) {
    if (o is! Map) return null;
    final since = DateTime.tryParse('${o['since']}');
    final tool = o['tool'];
    if (since == null || tool is! String) return null;
    final cmd = o['command'];
    return WaitingOn(tool: tool, command: cmd is String ? cmd : null, since: since);
  }
}

class Quote {
  const Quote({required this.author, required this.text, this.itemId, this.askId, this.go = false});

  /// Answering a GO request (its askId is `inbox:<id>`).
  final bool go;
  final String author;
  final String text;
  final String? itemId;

  /// Quoting a question: the reply is its answer (POST /api/asks/:id/answer), not a new message (#55).
  final String? askId;
}

class Attachment {
  // Public id stays stable for DTO callers; the local transfer can finish later.
  // ignore: prefer_initializing_formals
  const Attachment({required this.name, required this.bytes, required this.mime, String? id, this.data, this.transfer, this.meta = const {}}) : _id = id;
  final String name;
  final int bytes;
  final String mime;

  /// hq's upload id (`GET /api/uploads/:id`); null until the image is uploaded.
  final String? _id;
  String? get id => _id ?? transfer?.id;
  final UploadTransfer? transfer;
  final Map<String, dynamic> meta;

  /// The bytes on this device: the preview before sending, and the bubble without a round trip.
  final Uint8List? data;

  bool get isImage => mime.startsWith('image/');

  Attachment uploaded(String id) => Attachment(name: name, bytes: bytes, mime: mime, id: id, data: data, meta: meta, transfer: transfer);

  Map<String, dynamic> toJson() => {'name': name, 'bytes': bytes, 'mime': mime, 'id': id, if (meta.isNotEmpty) 'meta': meta, if (transfer != null) 'local': transfer!.key};
  factory Attachment.fromJson(Map<String, dynamic> a, {Uint8List? data, UploadTransfer? transfer}) => Attachment(
    name: a['name'] as String? ?? '',
    bytes: (a['bytes'] as num?)?.toInt() ?? 0,
    mime: a['mime'] as String? ?? 'application/octet-stream',
    id: a['id'] as String?,
    meta: {
      ...(a['meta'] as Map?)?.cast<String, dynamic>() ?? const {},
      if (a['chat'] is String || a['identity'] is String) 'source_chat': a['chat'] ?? a['identity'],
      if (a['message'] is String) 'source_message': a['message'],
      if (a['sender'] is String) 'source_sender': a['sender'],
    },
    data: data,
    transfer: transfer,
  );
}

/// Shared by a draft and its immutable send snapshot. Persisted after every accepted part.
class UploadTransfer {
  UploadTransfer(this.key, {this.session, this.id});
  final String key;
  String? session;
  String? id;
  Future<Uint8List?> Function()? read;
  Future<Uint8List?> Function(int start, int end)? readRange;
  double progress = 0;
  bool running = false;
  bool failed = false;
  bool retryable = true;
}

/// The formats hq takes (packages/hq/src/uploads.ts), and what a keyboard may hand over.
const kImageMimes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/// hq's limit (uploads.ts UPLOAD_MAX_BYTES).
const maxImageBytes = 200 * 1024 * 1024;

/// The image type by its first bytes, the way hq decides; null when it is not one hq takes.
String? imageMime(Uint8List b) {
  bool at(int i, List<int> sig) => b.length >= i + sig.length && Iterable<int>.generate(sig.length).every((k) => b[i + k] == sig[k]);
  if (at(0, const [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (at(0, const [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at(0, 'GIF87a'.codeUnits) || at(0, 'GIF89a'.codeUnits)) return 'image/gif';
  if (at(0, 'RIFF'.codeUnits) && at(8, 'WEBP'.codeUnits)) return 'image/webp';
  return null;
}

/// Why, and how many tokens.
typedef CacheMiss = ({String reason, int tokens});

class TextMsg extends ChatItem {
  TextMsg({required super.id, required super.ts, required this.text, this.streaming = false, this.author, this.artifact, this.attachments = const [], this.cacheMiss, this.sentAt, super.seq});

  Map<String, dynamic>? artifact;

  /// hq's time of the stored message to him that ends in this bubble: what `read_at` is compared with. Null while it
  /// streams, for the earlier texts of a turn, and for a `note`, which hq does not count either.
  DateTime? sentAt;

  /// The first bubble of that message, when its turn wrote it in several.
  String? firstId;

  /// Writing it loaded the conversation again instead of reading it from the prompt cache (hq `cache_miss`).
  CacheMiss? cacheMiss;

  /// Markdown (subset): paragraphs, lists, **bold**, `code`, ``` blocks ```, > quotes.
  String text;
  bool streaming;

  /// Images the worker sent with the message (hq ids). Added to a streamed bubble when its stored copy lands.
  List<Attachment> attachments;

  /// Set only when another participant writes (e.g. יואב joins).
  final String? author;
}

/// One tool call as it happened, for its details screen: what went in, what came back, when, and what the
/// worker wrote just before it ("למה").
class ToolCall {
  const ToolCall({required this.name, this.input = const {}, required this.started, this.ended, this.preview, this.isError = false, this.why});
  final String name;
  final Map<String, dynamic> input;
  final DateTime started;
  final DateTime? ended;

  /// The start of the result, as hq keeps it (the adapter's 400 characters, then "…").
  final String? preview;
  final bool isError;
  final String? why;

  ToolCall done({required DateTime at, String? preview, required bool isError}) =>
      ToolCall(name: name, input: input, started: started, ended: at, preview: preview, isError: isError, why: why);
}

class ToolLine {
  const ToolLine({required this.icon, required String label, this.labelBuilder, this.trail, this.outcome = Outcome.ok, this.name, this.call})
    : _label = label; // ignore: prefer_initializing_formals
  final String icon;

  /// LTR detail: a path, a search, a command.
  final String _label;
  final String Function()? labelBuilder;
  String get label => labelBuilder?.call() ?? _label;

  /// Small trailing info: "1–220", "7".
  final String? trail;
  final Outcome outcome;
  final String? name;

  /// Null on rows built without the event (the demo data): those do not open.
  final ToolCall? call;
}

class ToolGroup extends ChatItem {
  ToolGroup({required super.id, required super.ts, required this._summary, required this.tools, this.outcome = Outcome.ok, String? liveLabel, this.elapsed, super.seq})
    : _liveLabel = liveLabel; // ignore: prefer_initializing_formals

  /// The Hebrew sentence (built by hq's summarizeTools; locally until hq ships it).
  String _summary;
  String Function()? summaryBuilder;
  String get summary => summaryBuilder?.call() ?? _summary;
  set summary(String value) {
    _summary = value;
    summaryBuilder = null;
  }

  final List<ToolLine> tools;
  Outcome outcome;

  /// While running, the live tool in bold: "מריץ בדיקות".
  String? _liveLabel;
  String? Function()? liveLabelBuilder;
  String? get liveLabel => liveLabelBuilder?.call() ?? _liveLabel;
  set liveLabel(String? value) {
    _liveLabel = value;
    liveLabelBuilder = null;
  }

  String? elapsed;
}

enum DiffLineKind { ctx, add, del }

class DiffLine {
  const DiffLine(this.kind, this.no, this.text, {this.marks = const []});
  final DiffLineKind kind;
  final int no;
  final String text;

  /// Changed words inside the line, shown bold + underlined.
  final List<String> marks;
}

class DiffHunk {
  const DiffHunk(this.header, this.lines);
  final String header;
  final List<DiffLine> lines;
}

class DiffFile {
  const DiffFile({required this.path, required this.add, required this.del, this.hunks = const []});
  final String path;
  final int add;
  final int del;
  final List<DiffHunk> hunks;
}

class DiffCard extends ChatItem {
  DiffCard({required super.id, required super.ts, required this.files, this.note, this.prRef, super.seq});
  final List<DiffFile> files;
  final String? note;
  final String? prRef;
}

class TestFailure {
  const TestFailure(this.name, this.location, this.why);
  final String name;
  final String location;
  final String why;
}

class TestResultCard extends ChatItem {
  TestResultCard({required super.id, required super.ts, required this.passed, this.failed = 0, this.skipped = 0, this.seconds, this.failures = const [], super.seq});
  final int passed;
  final int failed;
  final int skipped;
  final int? seconds;
  final List<TestFailure> failures;
}

class TerminalCard extends ChatItem {
  TerminalCard({required super.id, required super.ts, required this.command, required this.tail, this.totalLines, this.exitCode = 0, this.footer, super.seq});
  final String command;
  final List<String> tail;
  final int? totalLines;
  final int exitCode;

  /// "בדיקות · 144 עברו" under the output.
  final String? footer;
}

enum PrState { open, merged, closed }

enum Check { none, running, ok, failed }

class PrCard extends ChatItem {
  PrCard({
    required super.id,
    required super.ts,
    required this.number,
    required this.title,
    this.state = PrState.open,
    this.ci = Check.none,
    this.review = Check.none,
    this.add = 0,
    this.del = 0,
    this.files = 0,
    this.fileList = const [],
    super.seq,
  });
  final int number;
  final String title;
  PrState state;
  Check ci;
  Check review;
  final int add;
  final int del;
  final int files;

  /// Per-file stats for the desktop context column.
  final List<DiffFile> fileList;
}

enum AskState { open, pending, answered, decidedByManager, expired }

class AskCard extends ChatItem {
  AskCard({
    required super.id,
    required super.ts,
    required this.from,
    required this.question,
    required this.options,
    this.headline,
    this.blocking = true,
    this.escalation,
    this.state = AskState.open,
    this.answer,
    this.askId,
    String? ref,
    super.seq,
  }) : ref = ref ?? askId;
  final String from;

  /// What his answer message points at (ref): the ask id, or the request_go op id of a GO.
  final String? ref;

  /// The first line, in his words. The [question] folds under it as the details. Null: the question is all.
  final String? headline;
  final String question;
  final List<AskOption> options;
  final bool blocking;

  /// "עוברת ליואב בעוד 7 דק'".
  final String? escalation;
  AskState state;
  String? answer;

  /// When it was answered, for its folded line ("אישרת ב-01:58"); null when the app didn't see it (#258).
  DateTime? answeredAt;
  final String? askId;
}

class GoCard extends AskCard {
  final String? action;
  GoCard({
    this.action,
    required super.id,
    required super.ts,
    required super.from,
    super.headline,
    required String details,
    super.state,
    super.answer,
    super.askId,
    super.ref,
    super.seq,
  }) : super(
         question: details,
         options: [
           AskOption(id: 'go', label: UiCopy.copy.approve2, primary: true),
           AskOption(id: 'not_now', label: UiCopy.copy.notNow2),
         ],
       );
}

/// A task he is asked to check (task 986), in its worker's conversation: "עובד" or "לא עובד". Its askId is `check:<inbox id>`.
class CheckCard extends AskCard {
  @override
  List<AskOption> get options => kCheckOptions;
  CheckCard({required super.id, required super.ts, required super.from, super.headline, required String details, super.state, super.answer, super.askId, super.seq})
    : super(question: details, blocking: false, options: kCheckOptions);
}

/// The answers on a task to check: it works, it doesn't, or it isn't relevant any more (#297).
List<AskOption> get kCheckOptions => kAwaitingOptions;

/// The card's id for a task to check.
String checkAskId(WaitItem w) => 'check:${w.inboxId}';

enum PermissionState { open, allowed, denied, allowedForTask }

class PermissionCard extends ChatItem {
  PermissionCard({required super.id, required super.ts, required this.from, required this.command, this.state = PermissionState.open, super.seq});
  final String from;
  final String command;
  PermissionState state;
}

class DecidedCard extends ChatItem {
  DecidedCard({required super.id, required super.ts, required this.by, required this.text, required this.time, super.seq});
  final String by;
  final String text;
  final String time;
}

class FileMsg extends ChatItem {
  FileMsg({required super.id, required super.ts, required this.name, required this.bytes, required this.mime, super.seq});
  final String name;
  final int bytes;
  final String mime;
}

class ShiftMarker extends ChatItem {
  ShiftMarker({required super.id, required super.ts, required this.shift, required this.from, super.seq});
  final int shift;
  final int from;
}

class EventLine extends ChatItem {
  EventLine({required super.id, required super.ts, required String text, this.textBuilder, this.icon, this.strong = false, this.keep = false, super.seq}) : _text = text; // ignore: prefer_initializing_formals
  final String _text;
  final String Function()? textBuilder;
  String get text => textBuilder?.call() ?? _text;
  final String? icon;

  /// Stays a line of its own, not folded into "system updates".
  final bool keep;

  /// "2 הודעות חדשות" divider is strong.
  final bool strong;
}

/// A message from one worker to another, seen in either one's conversation (dir: "הודעות פנימיות"). Its own kind:
/// a full-width line, never a bubble, so it does not read as a conversation with him. A tap opens it whole.
class InternalMsg extends ChatItem {
  InternalMsg({required super.id, required super.ts, required this.from, required this.to, required this.body, this.ref, super.seq});
  final String from;
  final String to;
  final String body;

  /// The message it answers, when it answers one.
  final String? ref;

  /// The id hq stores it by (the item's id without the "msg:" it carries in a conversation).
  String get messageId => id.startsWith('msg:') ? id.substring(4) : id;
}

/// A worker's `browser_ask_user` (B.9): what it needs from him in the server's browser, acted on from the
/// conversation. The live link and the site come from his "מחכה לך" item; the card stays when it is gone.
class HandoffCard extends ChatItem {
  HandoffCard({required super.id, required super.ts, this.domain = '', this.expires = '', this.what = '', this.done = false, super.seq});
  final String domain;
  final String expires;

  /// What the worker asked him to do, in its words.
  final String what;
  bool done;

  /// The call came back: nothing is waiting on this card any more (the item, if still open, still is).
  bool ended = false;

  /// The call failed before he was asked (hq refused the link): the worker got the error.
  bool failed = false;
}

class ErrorLine extends ChatItem {
  ErrorLine({required super.id, required super.ts, required String text, this.textBuilder, super.seq}) : _text = text; // ignore: prefer_initializing_formals
  final String _text;
  final String Function()? textBuilder;
  String get text => textBuilder?.call() ?? _text;
}

class UnknownItem extends ChatItem {
  UnknownItem({required super.id, required super.ts, required this.kind, super.seq});
  final String kind;
}

/// What the worker is doing at the end of the list (chat.md §2.2).
enum LivePhase { idle, starting, thinking, writing, tool, compacting, stopped }

class LiveState {
  const LiveState({this.phase = LivePhase.idle, String? label, this.labelBuilder, this.seconds, this.runningCommand, this.stoppedAt})
    : _label = label; // ignore: prefer_initializing_formals
  final LivePhase phase;
  final String? _label;
  final String? Function()? labelBuilder;
  String? get label => labelBuilder?.call() ?? _label;
  final int? seconds;

  /// A Bash command in flight: stop asks first (chat.md §3).
  final String? runningCommand;
  final String? stoppedAt;
  bool get busy => phase != LivePhase.idle && phase != LivePhase.stopped;
}

class Conversation {
  Conversation({required this.identityId, required this.items, this.live = const LiveState(), this.draft = '', Map<String, RefMessage>? refs}) : refs = refs ?? {};
  final String identityId;
  final List<ChatItem> items;

  /// The messages to and from this worker by id, so a `tell` with a `ref` can quote the one it answers.
  final Map<String, RefMessage> refs;
  LiveState live;
  String draft;

  /// He has read every message to him up to here, on any device (hq `read_at`). Null: not known yet, so nothing counts.
  DateTime? readAt;
  final _appeared = <String>{};

  /// The messages to him after [readAt], oldest first: the ones hq counts.
  List<TextMsg> get unread {
    final from = readAt;
    if (from == null) return const [];
    return [
      for (final m in items)
        if (m is TextMsg && m.sentAt != null && m.sentAt!.isAfter(from)) m,
    ]..sort((a, b) => a.sentAt!.compareTo(b.sentAt!));
  }

  /// The finished texts that have not been on his screen and may still count, now or once hq stores them.
  Iterable<TextMsg> get unseen => items.whereType<TextMsg>().where(
    (m) => !m.streaming && !_appeared.contains(m.id) && (m.sentAt == null || readAt != null && m.sentAt!.isAfter(readAt!)),
  );

  /// [shown] were on his screen. [readAt] moves up to the last message before the first one that was not, so a message
  /// he jumped over stays unread. True when it moved.
  bool appeared(Iterable<TextMsg> shown) {
    _appeared.addAll(shown.map((m) => m.id));
    final left = unread;
    final stop = left.where((m) => !_appeared.contains(m.id)).firstOrNull?.sentAt;
    final to = left.where((m) => stop == null || m.sentAt!.isBefore(stop)).lastOrNull?.sentAt;
    return to != null && readTo(to);
  }

  /// Never back.
  bool readTo(DateTime at) {
    if (readAt != null && !at.isAfter(readAt!)) return false;
    readAt = at;
    return true;
  }

  /// A fresh copy of [old] was loaded: what he has seen in it stays seen.
  void continueFrom(Conversation old) {
    _appeared.addAll(old._appeared);
    if (old.readAt != null) readTo(old.readAt!);
  }
}

class RefMessage {
  const RefMessage({required this.from, this.to = '', required this.body, required this.ts, this.textRef});
  final String from;
  final String to;
  final String body;
  final DateTime ts;

  /// hq `text_ref`: it is on screen as the streamed bubbles, and this is the last of them (`t:<textRef>`).
  final String? textRef;
}

// ───────────────────────────── board / ticket ─────────────────────────────

enum TicketGroup { waiting, attention, working, doneToday, queued }

class Ticket {
  const Ticket({
    required this.number,
    required this.title,
    required this.project,
    required this.projectName,
    required this.group,
    required this.assignee,
    this.sub,
    required this.status,
    this.endLine,
    this.diffStat,
    this.assigneeId,
    this.startedAt,
    this.doneAt,
    this.summary,
    this.openedBy,
  });
  final String number;
  final String title;
  final String project;
  final String projectName;
  final TicketGroup group;
  final String assignee;

  /// After the assignee: "GO לפרודקשן", "מחכה לגישה ל-k8s".
  final String? sub;
  final WorkerStatus status;
  final String? endLine;
  final String? diffStat;

  /// The worker on it (a task worker too); null while it waits in the queue.
  final String? assigneeId;
  final DateTime? startedAt;

  /// When it finished; null while it is open.
  final DateTime? doneAt;

  /// What it did, one line in his words (hq `tasks.summary`, written at status done / close_team).
  final String? summary;

  /// Who opened it (`opened-by:` label): its lead on the main screen when it has no project.
  final String? openedBy;

  /// The line "מה הסתיים" shows: the summary, or the title without its area prefix.
  String get doneLine => summary?.trim().isNotEmpty == true ? summary!.trim() : plainTitle(title);
}

/// "מה לבדוק" (hq `awaiting`, #108): a finished task that still waits on him. `deploy` = merged, waits for a GO
/// or a deploy (a deploy that includes it clears it); `check` = live, he has to check something himself.
enum AwaitingKind { deploy, check }

class AwaitingTask {
  const AwaitingTask({required this.id, required this.kind, required this.title, required this.at, this.project = '', this.summary, this.note, this.identity, this.pr});
  final int id;
  final AwaitingKind kind;
  final String title;
  final String project;

  /// What it did, in his words (`tasks.summary`); the title when none.
  final String? summary;

  /// One line in his words: what waits, or what to check (`awaiting_note`).
  final String? note;

  /// The worker who did it: its conversation is where a tap goes.
  final String? identity;
  final String? pr;
  final DateTime at;

  String get line => summary?.trim().isNotEmpty == true ? summary!.trim() : plainTitle(title);

  /// From `/api/board`'s `awaiting`; null for a kind this app does not know.
  static AwaitingTask? fromHq(Map<String, dynamic> j) {
    final kind = AwaitingKind.values.asNameMap()[j['awaiting']];
    if (kind == null || j['id'] is! num) return null;
    return AwaitingTask(
      id: (j['id'] as num).toInt(),
      kind: kind,
      title: j['title'] as String? ?? '',
      project: j['project'] as String? ?? '',
      summary: j['summary'] as String?,
      note: j['awaiting_note'] as String?,
      identity: j['identity'] as String?,
      pr: j['pr'] as String?,
      at: DateTime.fromMillisecondsSinceEpoch(((j['awaiting_at'] as num?) ?? 0).toInt()),
    );
  }
}

/// "ביקשת" (hq `asked`, #118): a request of his to a worker that still has no answer he read. `open` = no
/// answer yet; `answered` = the worker answered and he hasn't read it (hq drops it once he does).
enum AskedState { open, answered }

/// "בעבודה ובתור" (hq `open_tasks`, #128): a task that is not done. running: a worker is on it · queued: waits
/// its turn · waitingForYou: its worker waits for him · blocked: waits for a decision.
enum OpenTaskState { running, queued, waitingForYou, blocked }

/// What a worker promised for a task (hq `GET /api/estimates`, one row): the app shows it next to the task.
class Estimate {
  const Estimate({
    required this.task,
    required this.identity,
    required this.createdAt,
    required this.dueAt,
    required this.estimatedMin,
    this.messageId,
    this.closedAt,
    this.actualMin,
    this.overdueSwept = false,
  });
  final int task;

  /// The worker who promised.
  final String identity;

  /// The message it was promised in; a tap on an overdue one opens the conversation there.
  final String? messageId;
  final DateTime createdAt, dueAt;
  final int estimatedMin;

  /// Closed with "בוצע": when, and the minutes it really took.
  final DateTime? closedAt;
  final int? actualMin;

  /// hq already swept it as past due while open.
  final bool overdueSwept;

  /// One row of `/api/estimates`; null for a row the app shows nothing for: no task, a cancelled one (the task
  /// ended or a newer estimate replaced it), or one closed other than by "בוצע".
  static Estimate? fromHq(Map<String, dynamic> j) {
    final task = j['task'], state = j['state'], created = j['created_at'], due = j['due_at'];
    if (task is! num || created is! num || due is! num) return null;
    final closed = j['closed_at'];
    if (state == 'cancelled' || (state == 'missed' && closed != null)) return null;
    if (state != 'open' && state != 'missed' && state != 'done') return null;
    DateTime t(num ms) => DateTime.fromMillisecondsSinceEpoch(ms.toInt());
    return Estimate(
      task: task.toInt(),
      identity: j['identity'] as String? ?? '',
      messageId: j['message_id'] as String?,
      createdAt: t(created),
      dueAt: t(due),
      estimatedMin: (j['estimated_min'] as num?)?.round() ?? ((due - created) / 60000).round(),
      closedAt: closed is num && state == 'done' ? t(closed) : null,
      actualMin: state == 'done' ? (j['actual_min'] as num?)?.round() : null,
      overdueSwept: state == 'missed',
    );
  }

  /// The estimate each task shows, from hq's rows (newest first): the newest of a task decides, so a cancelled
  /// newest leaves it without one.
  static Map<int, Estimate> byTask(Iterable<Map<String, dynamic>> rows) {
    final out = <int, Estimate>{};
    final seen = <int>{};
    for (final r in rows) {
      final task = r['task'];
      if (task is! num || !seen.add(task.toInt())) continue;
      final e = fromHq(r);
      if (e != null) out[e.task] = e;
    }
    return out;
  }
}

class OpenTask {
  const OpenTask({required this.id, required this.title, required this.state, this.project = '', this.openedBy, this.worker, this.position, this.reason, this.since});
  final int id;

  /// In his words: hq sends it without the area prefix and numbers; [plainTitle] again for a fallback from tickets.
  final String title;
  final String project;

  /// Who opened it (`opened-by:`, else the project's lead): the conversation it shows under.
  final String? openedBy;

  /// The worker on it; null while it waits for a slot.
  final String? worker;
  final OpenTaskState state;

  /// Its place in the queue, from 1.
  final int? position;

  /// Why it waits ("מחכה למשבצת").
  final String? reason;
  final DateTime? since;

  static const _states = {'running': OpenTaskState.running, 'queued': OpenTaskState.queued, 'waiting_for_you': OpenTaskState.waitingForYou, 'blocked': OpenTaskState.blocked};

  /// From `/api/board`'s `open_tasks`; null for a state this app does not know.
  static OpenTask? fromHq(Map<String, dynamic> j) {
    final state = _states[j['state']];
    if (state == null || j['id'] is! num) return null;
    return OpenTask(
      id: (j['id'] as num).toInt(),
      title: plainTitle(j['title'] as String? ?? ''),
      project: j['project'] as String? ?? '',
      openedBy: j['opened_by'] as String?,
      worker: j['worker'] as String?,
      state: state,
      position: (j['position'] as num?)?.toInt(),
      reason: j['reason'] as String?,
      since: j['since'] is num ? DateTime.fromMillisecondsSinceEpoch((j['since'] as num).toInt()) : null,
    );
  }

  /// An hq from before `open_tasks` (and the mockup): the same list from the tickets, without a reason. No
  /// opener: the project's lead ([leadOf]), as hq does.
  static List<OpenTask> fromTickets(List<Ticket> tickets, {Map<String, String?> leadOf = const {}}) {
    var place = 0;
    final out = <OpenTask>[];
    for (final t in tickets) {
      if (t.doneAt != null) continue;
      final queued = t.group == TicketGroup.queued;
      out.add(
        OpenTask(
          id: int.tryParse(t.number.replaceFirst(RegExp(r'^\D+'), '')) ?? 0,
          title: plainTitle(t.title),
          project: t.project,
          openedBy: t.openedBy ?? leadOf[t.project],
          worker: queued ? null : t.assigneeId,
          state: queued ? OpenTaskState.queued : (t.group == TicketGroup.waiting ? OpenTaskState.waitingForYou : OpenTaskState.running),
          position: queued ? ++place : null,
          since: t.startedAt,
        ),
      );
    }
    const rank = {OpenTaskState.running: 0, OpenTaskState.waitingForYou: 1, OpenTaskState.queued: 2, OpenTaskState.blocked: 3};
    return out..sort((a, b) => rank[a.state]! - rank[b.state]!);
  }
}

/// The worker's answer to a request: its message id, its start (hq cuts it at 300), when.
class AskedReply {
  const AskedReply({required this.id, required this.body, required this.at});
  final String id;
  final String body;
  final DateTime at;
}

class AskedRequest {
  const AskedRequest({required this.id, required this.identity, required this.body, required this.at, this.count = 1, this.state = AskedState.open, this.reply});

  /// His message id (the first of the ones this row stands for).
  final String id;

  /// The worker he asked.
  final String identity;

  /// His message, cut at 300.
  final String body;
  final DateTime at;

  /// How many of his messages to the worker this row stands for.
  final int count;
  final AskedState state;
  final AskedReply? reply;

  /// From `/api/board`'s `asked`; null for a state this app does not know or a row without its ids.
  static AskedRequest? fromHq(Map<String, dynamic> j) {
    final state = AskedState.values.asNameMap()[j['state']];
    if (state == null || j['id'] is! String || j['identity'] is! String) return null;
    final r = j['reply'];
    return AskedRequest(
      id: j['id'] as String,
      identity: j['identity'] as String,
      body: j['body'] as String? ?? '',
      at: DateTime.fromMillisecondsSinceEpoch(((j['created_at'] as num?) ?? 0).toInt()),
      count: ((j['count'] as num?) ?? 1).toInt().clamp(1, 1 << 20),
      state: state,
      reply: r is Map && r['id'] is String
          ? AskedReply(id: r['id'] as String, body: r['body'] as String? ?? '', at: DateTime.fromMillisecondsSinceEpoch(((r['created_at'] as num?) ?? 0).toInt()))
          : null,
    );
  }
}

/// A project from org.yaml (`projects:`) with its charter's status; the board's filter chips.
class ProjectInfo {
  const ProjectInfo({required this.id, required this.active, String? name, this.teamId, this.icon, this.iconSaved = false, this.symbol}) : name = name ?? id;
  final String id;
  final String name;

  /// The project's standing team (org.yaml `projects[].team`): its lead is the project's team lead.
  final String? teamId;

  /// The Lucide icon in its circle. Null with [iconSaved]: the letter, by his choice.
  final String? icon;
  final bool iconSaved;

  /// Its team's `symbol` in org.yaml, when it has one that the app can draw: what the circle shows until an icon is saved.
  final String? symbol;

  /// The charter says `active`. A dormant project has no workers yet (it moves to the company later).
  final bool active;
}

class TimelineEntry {
  const TimelineEntry({required this.icon, required this.text, required this.time, this.link, this.filled = false});
  final String icon;
  final String text;
  final String time;
  final String? link;
  final bool filled;
}

class TicketDetail {
  const TicketDetail({required this.ticket, required this.statusLine, required this.pairs, required this.timeline});
  final Ticket ticket;
  final String statusLine;
  final List<(String, String)> pairs;
  final List<TimelineEntry> timeline;
}

// ───────────────────────────── org / automations ─────────────────────────────

class OrgMember {
  const OrgMember({required this.identityId, required this.line, this.group, this.sub = false});
  final String identityId;

  /// "מנכ"לית לומו · משמרת 7".
  final String line;

  /// Group header before this member: "צוות משימה t3711 · תשלומים נכשלים".
  final String? group;
  final bool sub;
}

class OrgTeam {
  const OrgTeam({required this.teamId, required this.line, required this.statusIcon, required this.statusWord, this.bold = false, this.members = const [], this.canWake = false});
  final String teamId;
  final String line;
  final String statusIcon;
  final String statusWord;
  final bool bold;
  final List<OrgMember> members;
  final bool canWake;
}

class Capacity {
  const Capacity(this.host, this.value, {this.off = false, this.mono = true});
  final String host;
  final String value;
  final bool off;
  final bool mono;
}

class Automation {
  Automation({required this.key, required this.team, required this.sentence, required this.meta, this.enabled = true});
  final String key;
  final String team;
  final String sentence;
  String meta;
  bool enabled;
  String? prevMeta;
}

// ───────────────────────────── system status (APP-SPEC §4.1) ─────────────────────────────

enum LinkState { demo, connecting, offline, online, reconnected }

class SystemStatus {
  const SystemStatus(this.state, {this.since, this.updated = 0});
  final LinkState state;
  final String? since;
  final int updated;
}

/// A chat row's preview (mockup a-he-home-phone): the line as he would read it, without markdown marks
/// (`**bold**`, `` `code` ``, `## `, `- `, `[text](url)`) and without a priority prefix ("p0: ", "[p1] ").
String previewLine(String line) {
  final t = line.trim()
      .replaceFirst(RegExp(r'^(#{1,6}|>|[-*+]|\d+[.)])\s+'), '')
      .replaceAllMapped(RegExp(r'!?\[([^\]]*)\]\([^)]*\)'), (m) => m[1]!)
      .replaceAllMapped(RegExp(r'(\*\*|__|~~)(\S(?:.*?\S)?)\1'), (m) => m[2]!)
      .replaceAllMapped(RegExp(r'`+([^`]+)`+'), (m) => m[1]!)
      .replaceFirst(RegExp(r'^(\[p[0-3]\]|p[0-3]\s*[:·])\s*', caseSensitive: false), '')
      .trim();
  return t.isEmpty ? line : t;
}

/// A task title as one line for him: without the area prefix ("אפליקציה: ", "hq: ") and the issue number.
String plainTitle(String title) {
  // PR and ticket numbers are ours, not his (status summary rules): "סיום PR #43: X" reads "סיום: X".
  var t = title.trim().replaceAll(RegExp(r'\s*\(#\d+\)'), '').replaceAll(RegExp(r'\s*\bPR\s*#\d+'), '').replaceFirst(RegExp(r'^#\d+\s+'), '').replaceAll(RegExp(r'\s+#\d+\b'), '');
  final m = RegExp(r'^([^:]{1,14}):\s+').firstMatch(t);
  if (m != null) t = t.substring(m.end);
  return t.isEmpty ? title : t;
}
