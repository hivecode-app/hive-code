import '../l10n/ui_copy.dart';
import 'app_preferences.dart';

// App state on top of a Backend: the 3-second undo on every one-tap answer (APP-SPEC §4.2),
// drafts that survive restarts, the durable outbox (§10.1), and the desktop selection.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../model/company_time.dart' as company_time;
import '../model/models.dart';
import '../model/task_progress.dart';
import '../theme/icon_set.dart';
import 'backend.dart';
import 'error_report.dart';
import 'uploads.dart';
import 'upload_files.dart';

/// Where a one-tap answer is: it can still be taken back, on its way, not received yet and going again by itself, or
/// received by hq.
enum AnswerPhase { undo, sending, again, taken }

/// One answer from the tap on. The UI renders its line in place of the buttons, until hq's own data says it is closed.
class PendingAnswer {
  PendingAnswer(this.key, this.to, this.isGo, this.secondsLeft, this.fire, [this.text, String? line]) : _line = line, at = company_time.CompanyTime.now();
  final String key;

  /// A decision's folded line while it can still be taken back ("אישרת"), and when he tapped (#258).
  final String? _line;
  String Function()? lineBuilder;
  String? answerId;
  String? get line => lineBuilder?.call() ?? _line;
  final DateTime at;
  final String to;
  final bool isGo;
  int secondsLeft;
  final Future<CommandResult> Function() fire;
  void Function()? onFailed;
  AnswerPhase phase = AnswerPhase.undo;
  bool get canUndo => phase == AnswerPhase.undo;

  /// Closing the item without an answer: it counts down ("ייסגר בעוד 3 שנ'") while it can be taken back.
  bool get closing => text != null;
  Timer? timer;

  /// Its own line instead of "יישלח ל…" (closing a card: "ייסגר בעוד 3 שנ'").
  final String Function(int secondsLeft)? text;

  String get label => text != null
      ? text!(secondsLeft)
      : isGo
      ? UiCopy.copy.approvalWillSent(toName(to), secondsLeft)
      : UiCopy.copy.willSentS(toName(to), secondsLeft);
}

/// How the conversation list is ordered. [recent] is the data's order (newest message first).
enum ConvSort { recent, working, waiting, name }

class AppStore extends ChangeNotifier {
  AppStore(this.backend, {this.undoSeconds = 3, this.decisionUndoSeconds = 5, this.answerAgainFor = kAnswerAgainFor, this._prefs, UploadFiles? uploadFiles}) {
    // ignore: prefer_initializing_formals
    uploads = MediaUploads(backend, files: uploadFiles);
    uploads.addListener(_mediaChanged);
    backend.addListener(_onBackend);
    preferences.addListener(_languageChanged);
  }

  Locale? _lastLocale;
  void _languageChanged() {
    final current = preferences.locale;
    if (_lastLocale != current) {
      _lastLocale = current;
      UiCopy.configure(current);
      backend.relocalize();
    }
    notifyListeners();
  }

  void _serverDefaults() {
    final d = data;
    if (d == null) return;
    preferences.defaults(d.ownerLanguage);
    preferences.setWorkspace(d.switchOn(CompanyData.kWorkspaceTerm));
  }

  bool _wasOnline = false;
  bool _restoring = true;

  /// Redraw, and when the link comes back, send what waited for it (§10.1). Without this the
  /// outbox was never flushed and a message stayed "ממתינה לחיבור" for good (#55).
  void _onBackend() {
    if (_disposed) return;
    _serverDefaults();
    final on = _online;
    if (on && !_wasOnline && !_restoring) unawaited(flushOutbox());
    _wasOnline = on;
    _takeProgress();
    _applyTaken();
    if (data != null) unawaited(refreshPipeline());
    notifyListeners();
  }

  /// The tasks with their stages (`/api/tasks`), for each chat's third line ("בבדיקה: …"). Read again at most once a
  /// minute, on the backend's own updates; an update inside the minute is read at its end (hq's `tasks.progress`
  /// comes seconds after a read, with the stage the PRs gave). A failed read keeps the last one.
  List<TaskProgress> pipeline = const [];
  DateTime? _pipelineAt;

  /// What the backend read by itself, with the rest of a reload.
  void _takeProgress() {
    final last = backend.lastProgress;
    if (last == null || identical(last, pipeline)) return;
    pipeline = last;
    _pipelineAt = DateTime.now();
  }
  bool _pipelineBusy = false;
  Timer? _pipelineLater;
  // The read at the end of the minute makes hq look at GitHub again, which sends tasks.progress again: an update
  // after that read does not schedule another, or a connected app hidden on the desktop would keep hq reading forever.
  bool _pipelineWasLater = false;
  static const kPipelineEvery = Duration(minutes: 1);

  /// Off in tests (test/flutter_test_config.dart), so a test does not end with the minute's read still pending;
  /// the test of that read turns it on.
  static bool readPipelineLater = true;
  Future<void> refreshPipeline({bool due = false}) async {
    if (_disposed || _pipelineBusy) return;
    final now = DateTime.now();
    final since = _pipelineAt == null ? null : now.difference(_pipelineAt!);
    if (!due && since != null && since < kPipelineEvery) {
      if (readPipelineLater && !_pipelineWasLater) {
        _pipelineLater ??= Timer(kPipelineEvery - since, () {
          _pipelineLater = null;
          unawaited(refreshPipeline(due: true));
        });
      }
      return;
    }
    _pipelineBusy = true;
    _pipelineAt = now;
    _pipelineWasLater = due;
    try {
      final value = await backend.taskProgress();
      if (_disposed) return;
      pipeline = value;
      notifyListeners();
    } catch (_) {
      // Kept as it was: the line falls back to what the worker is doing.
    } finally {
      _pipelineBusy = false;
    }
  }

  /// The task a worker's chat line names, as hq picks `current_task`: one that is on (running first, then resting,
  /// open or interrupted), never queued, a proposal, or cancelled.
  TaskProgress? taskOf(String worker) {
    const on = ['running', 'resting', 'open', 'interrupted'];
    final mine = [
      for (final t in pipeline)
        if (t.worker == worker && t.stage != null && t.stage != TaskStage.released && t.stage != TaskStage.proposal && on.contains(t.state) && t.outcome != 'cancelled') t,
    ];
    int rank(TaskProgress t) => on.indexOf(t.state);
    mine.sort((a, b) => rank(a) != rank(b) ? rank(a).compareTo(rank(b)) : (b.updatedAt ?? b.startedAt ?? DateTime(0)).compareTo(a.updatedAt ?? a.startedAt ?? DateTime(0)));
    return mine.firstOrNull;
  }

  bool get _online => status.state == LinkState.online || status.state == LinkState.demo || status.state == LinkState.reconnected;

  late final MediaUploads uploads;
  final _staging = <Attachment, Future<Attachment>>{};
  final _sourcePaths = <Attachment, String>{};
  bool retainsMediaSource(String path) => _sourcePaths.containsValue(path);
  bool staging(Attachment a) => _staging.containsKey(a);
  bool uploadFailed(Attachment a) => a.id == null && (a.transfer?.failed == true || a.transfer == null && !staging(a));
  Future<void> retryUpload(String identityId, Attachment a) async {
    if (staging(a)) return;
    if (a.transfer != null) {
      await uploads.run(a);
    } else {
      await _stageImage(identityId, a);
    }
  }

  Set<String> _mediaReferences() => {
    for (final list in _images.values)
      for (final a in list)
        if (a.transfer != null) a.transfer!.key,
    for (final chat in data?.chats.values ?? <Conversation>[])
      for (final m in chat.items.whereType<UserMsg>())
        if (m.delivery == Delivery.pendingConnection || m.delivery == Delivery.failed || _inFlight.contains(m.id) || m.delivery == Delivery.queued && m.replyTo?.askId != null)
          for (final a in m.attachments)
            if (a.transfer != null) a.transfer!.key,
  };
  void _mediaChanged() {
    if (_disposed) return;
    for (final entry in _images.entries) {
      for (var i = 0; i < entry.value.length; i++) {
        entry.value[i] = uploads.current(entry.value[i]);
      }
      _prefs?.setString(_storageKey('media-draft:${entry.key}'), jsonEncode(entry.value.map((a) => a.toJson()).toList()));
    }
    if (data != null) _rewriteOutbox(data!);
    unawaited(uploads.prune(_mediaReferences()));
    notifyListeners();
  }

  bool get isDisposed => _disposed;
  final Backend backend;
  final preferences = AppPreferences();
  final int undoSeconds;

  /// A GO or a question decided in one tap: the card folds at once, with "ביטול" this long (#258).
  final int decisionUndoSeconds;
  SharedPreferences? _prefs;

  CompanyData? get data => backend.data;
  SystemStatus get status => backend.status;

  final Map<String, PendingAnswer> _pending = {};
  PendingAnswer? pending(String key) => _pending[key];

  /// Desktop: which conversation is open in the main column.
  String? selectedConversation;
  String? taskProject;
  bool taskBoard = false;

  /// On a desktop the new design opens on the board; the current one, by [taskBoard], on the list.
  bool tasksAsList = false;
  bool taskIncludeCompleted = false;
  int? selectedTask;

  /// Desktop: the main column shows the home (the app opens on it); opening a conversation closes it.
  bool homeOpen = true;

  /// Desktop selection with a default: the first conversation with something unread (not muted), else the manager.
  /// The default sticks once data is in: opening it reads it, and the selection must not then jump to the next unread one.
  String get currentConversation {
    final convs = data?.conversations ?? const [];
    final pick = selectedConversation ?? (convs.where((c) => c.unread > 0 && !c.muted).firstOrNull ?? convs.where((c) => c.pinned).firstOrNull ?? convs.firstOrNull)?.identityId;
    if (pick != null && data != null) selectedConversation = pick;
    return pick ?? data?.managerId ?? '';
  }

  /// Last error to show as a dismissable bar ("הבנתי"), never a self-hiding snackbar (design-taste E16).
  /// Every one set here is shown, and so goes to hq by itself (error_report.dart).
  String? Function()? _errorBuilder;
  String? get error => _errorBuilder?.call() ?? _error;
  String? _error;
  set error(String? e) {
    _error = e;
    _errorBuilder = null;
    errorReported = e != null;
    if (e != null) reportShown('bar', e);
  }

  /// The bar's error went to hq ("נשלח לטיפול" under it); not so for a [notice].
  bool errorReported = false;

  /// A command hq refused: on the bar, and sent. One that did not reach hq (no link, hq restarting) or found the item already handled is
  /// shown only: a phone without signal is not a fault, and hq being down is the monitoring's.
  @visibleForTesting
  void noteFailed(CommandResult r) => _failed(r);

  void _failed(CommandResult r) {
    if (r.transient || r.gone) {
      notice(r.error ?? '');
    } else {
      error = r.error;
    }
    _errorBuilder = () => r.error;
  }

  /// The same bar for something that is not a fault (a limit he reached, a recording too short): not sent.
  void notice(String text) {
    _error = text;
    _errorBuilder = null;
    errorReported = false;
  }

  /// [opened]: there is something to show, from the last time; what the server has comes after it.
  Future<void> start({VoidCallback? opened}) async {
    _restoring = true;
    try {
      _prefs ??= await SharedPreferences.getInstance();
    } catch (_) {
      // Tests without a mock store: drafts stay in memory.
    }
    final scope = backend.storageScope;
    final p = _prefs;
    if (scope != null && p != null && p.getString('hq.url') == scope) {
      for (final key
          in p.getKeys().where((k) => k.startsWith('draft:') || k == 'outbox' || k == 'media-uploads' || k.startsWith('media-draft:') || k.startsWith('media-answer:')).toList()) {
        final text = p.getString(key);
        if (text != null && !p.containsKey(_storageKey(key))) await p.setString(_storageKey(key), text);
        await p.remove(key);
      }
    }
    _convSort = ConvSort.values.asNameMap()[_prefs?.getString(kConvSortKey)] ?? ConvSort.recent;
    final seen = _prefs?.getInt(kStatusSeenKey);
    statusSeenAt ??= seen == null ? null : DateTime.fromMillisecondsSinceEpoch(seen);
    final chats = _prefs?.getInt(kChatsSeenKey);
    _chatsSeenLocal ??= chats == null ? null : DateTime.fromMillisecondsSinceEpoch(chats);
    await preferences.load(_prefs);
    UiCopy.configure(preferences.locale);
    await backend.restore();
    final kept = data != null;
    if (!kept) await backend.start();
    _serverDefaults();
    await uploads.load(_prefs);
    for (final key in _prefs?.getKeys().where((k) => k.startsWith(_storageKey('media-draft:'))) ?? <String>{}) {
      _images[key.substring(_storageKey('media-draft:').length)] = [
        for (final raw in jsonDecode(_prefs!.getString(key)!) as List) uploads.restore((raw as Map).cast<String, dynamic>()),
      ];
    }
    _restoreDrafts();
    await uploads.prune(_mediaReferences());
    if (kept) {
      pipeline = backend.lastProgress ?? pipeline;
      final open = {...data!.chats.keys};
      opened?.call();
      await backend.start();
      _serverDefaults();
      _restoreDrafts(open: open);
    }
    _restoring = false;
    for (final list in _images.values) {
      for (final a in list) {
        unawaited(uploads.run(a));
      }
    }
    if (_online) unawaited(flushOutbox()); // came up online: what waited from last time goes now
  }

  @override
  void dispose() {
    _disposed = true;
    for (final source in _sourcePaths.values) {
      unawaited(uploads.files.releaseSource(source));
    }
    _sourcePaths.clear();
    _retryTimer?.cancel();
    _pipelineLater?.cancel();
    for (final p in _pending.values) {
      p.timer?.cancel();
    }
    backend.removeListener(_onBackend);
    preferences.removeListener(_languageChanged);
    preferences.dispose();
    uploads.removeListener(_mediaChanged);
    uploads.dispose();
    super.dispose();
  }

  // ── 3s undo ──────────────────────────────────────────────────────────────

  /// False when an answer to the same item is on its way already: nothing is sent.
  bool startUndo(
    String key,
    String to,
    Future<CommandResult> Function() action, {
    bool isGo = false,
    String Function(int)? text,
    String? line,
    String Function()? lineBuilder,
    String? answerId,
    int? seconds,
    void Function()? onFailed,
  }) {
    // A second tap before the buttons are gone, here or on another screen of the same item: it is answered already.
    if (_pending.containsKey(key)) return false;
    _notTaken.remove(key);
    final p = PendingAnswer(key, to, isGo, seconds ?? undoSeconds, action, text, line)
      ..lineBuilder = lineBuilder
      ..answerId = answerId
      ..onFailed = onFailed;
    _pending[key] = p;
    p.timer = Timer.periodic(const Duration(seconds: 1), (t) {
      p.secondsLeft--;
      if (p.secondsLeft <= 0) {
        unawaited(_fire(p));
      } else {
        notifyListeners();
      }
    });
    notifyListeners();
    return true;
  }

  /// How long an answer hq did not get goes again by itself: longer than hq takes to restart.
  static const kAnswerAgainFor = Duration(seconds: 60);
  final Duration answerAgainFor;

  /// The answer's time to be taken back is over. It holds the buttons' place until hq has it; what never got to hq
  /// (no link, hq restarting) goes again, and what hq did not take brings the buttons back and says so.
  Future<void> _fire(PendingAnswer p) async {
    if (!p.canUndo) return;
    p.timer?.cancel();
    p.phase = AnswerPhase.sending;
    notifyListeners();
    // Counted by tries and not by the clock: a phone asleep in the middle did not try all that time.
    var spent = Duration.zero;
    var tries = 0;
    CommandResult r;
    while (true) {
      final took = Stopwatch()..start();
      try {
        r = await p.fire();
      } catch (_) {
        r = CommandResult.localized(() => UiCopy.copy.serverDidNotAccept);
      }
      if (_disposed) return;
      if (r.ok || !r.transient) break;
      final wait = Duration(seconds: switch (tries++) { 0 => 1, 1 => 2, _ => 4 });
      spent += wait + (took.elapsed < const Duration(seconds: 12) ? took.elapsed : const Duration(seconds: 12));
      if (spent > answerAgainFor) break;
      p.phase = AnswerPhase.again;
      notifyListeners();
      final next = Completer<void>();
      p.timer = Timer(wait, next.complete);
      await next.future;
    }
    if (r.ok) {
      p.phase = AnswerPhase.taken;
      _applyTaken();
    } else {
      _pending.remove(p.key);
      if (!r.gone) _notTaken.add(p.key);
      p.onFailed?.call();
      _failed(r);
    }
    notifyListeners();
  }

  /// The app is going away: what he tapped goes now, since a closed app has no timer to send it later.
  void sendAnswersNow() {
    for (final p in [..._pending.values]) {
      unawaited(_fire(p));
    }
  }

  final _notTaken = <String>{};

  /// His last answer to this item did not get to hq, and its buttons are back.
  bool notTaken(String? askId, String id) => _notTaken.contains(decisionKey(askId, id)) || _notTaken.contains(id);

  /// What hq took is closed in the data on screen, also when that data is from before (a reload that failed because hq
  /// restarted). Forgotten once hq's data no longer has the item.
  void _applyTaken() {
    final d = data;
    if (d == null || _pending.isEmpty && _notTaken.isEmpty) return;
    final here = <String>{};
    for (final w in [...d.waiting, ...d.checks]) {
      final keys = [decisionKey(w.askId, w.id), w.id];
      here.addAll(keys);
      final p = keys.map((k) => _pending[k]).where((p) => p?.phase == AnswerPhase.taken).firstOrNull;
      if (p == null || w.state == WaitState.answered) continue;
      w.state = WaitState.answered;
      w.failed = p.answerId == 'failed';
      w.outcome ??= p.answerId;
      w.answerLineBuilder ??= () => p.line ?? UiCopy.copy.sent;
    }
    _pending.removeWhere((k, p) => p.phase == AnswerPhase.taken && !here.contains(k));
    _notTaken.removeWhere((k) => !here.contains(k));
  }

  /// False when it is too late: the answer is on its way.
  bool cancelUndo(String key, {bool notify = true}) {
    final can = _pending[key]?.canUndo ?? false;
    if (can) _pending.remove(key)?.timer?.cancel();
    if (notify) notifyListeners();
    return can;
  }

  String nameOf(String id) => data?.who(id).name ?? id;

  /// One undo per decision, wherever he tapped it ("מחכה לך" or the card in the conversation): the
  /// same question shows the same folded line and the same "ביטול" in both (#258).
  /// A task to check is `check:<n>` on its card and `inbox:<n>` in the lists.
  static String decisionKey(String? askId, String id) {
    final k = askId ?? id;
    return 'decide:${k.startsWith('check:') ? 'inbox:${k.substring(6)}' : k}';
  }

  /// The decision he took on this question, if any, until hq's data has it too.
  PendingAnswer? decision(String? askId, String id) => _pending[decisionKey(askId, id)];

  /// The folded line of a decision: "אישרת" for a GO, "ענית: X" for an answer.
  static String decidedLine(AskOption option) => option.id == 'go' ? UiCopy.copy.approved2('') : UiCopy.copy.answered2('', option.label);

  static String _lineOf(AskOption option, {required bool check}) => check ? kAwaitingOptions.firstWhere((o) => o.id == option.id).label : decidedLine(option);

  /// [onFailed]: it did not get to hq, and waits for him again.
  bool answerWait(WaitItem item, AskOption option, {void Function()? onFailed}) {
    final to = nameOf(item.from), at = company_time.CompanyTime.now();
    final check = item.kind == WaitKind.awaiting, go = !check && option.id == 'go';
    return startUndo(
      decisionKey(item.askId, item.id),
      to,
      () async {
        final r = check
            ? await backend.awaitingOutcome(item, option.id)
            : go
            ? await backend.go(item)
            : await backend.answerAsk(item.askId ?? item.id, option, from: item.from);
        if (r.gone) {
          item.state = WaitState.answered;
          item.answerLineBuilder = () => r.error ?? UiCopy.copy.handled2;
        }
        if (!r.ok) return r;
        // The item he tapped: a screen can still hold it when the data has a newer copy.
        item.state = WaitState.answered;
        if (check) {
          // "עובד", "לא עובד" or "לא רלוונטי" (#219, #297).
          item.failed = option.id == 'failed';
          item.outcome = option.id;
        }
        item.answerLineBuilder = () => check
            ? _lineOf(option, check: true)
            : go
            ? UiCopy.copy.approvalSent
            : UiCopy.copy.answeredContinues(option.label, to);
        _closeCard(_cardOf(item.from, check ? checkAskId(item) : item.askId), go ? 'GO' : option.label, at);
        return r;
      },
      isGo: go,
      lineBuilder: () => _lineOf(option, check: check),
      answerId: check ? option.id : null,
      seconds: decisionUndoSeconds,
      onFailed: onFailed,
    );
  }

  void answerCard(AskCard card, AskOption option) {
    final check = card is CheckCard;
    final w = check ? data?.checks.where((w) => checkAskId(w) == card.askId).firstOrNull : data?.waiting.where((w) => w.askId != null && w.askId == card.askId).firstOrNull;
    if (w != null) {
      answerWait(w, option);
      return;
    }
    if (check) return;
    final at = company_time.CompanyTime.now();
    startUndo(
      decisionKey(card.askId, card.id),
      nameOf(card.from),
      () async {
        final r = await backend.answerAsk(card.askId ?? card.id, option, from: card.from);
        if (r.ok) _closeCard(_cardOf(card.from, card.askId) ?? card, option.id == 'go' ? 'GO' : option.label, at);
        return r;
      },
      isGo: option.id == 'go',
      lineBuilder: () => decidedLine(option),
      seconds: decisionUndoSeconds,
    );
  }

  AskCard? _cardOf(String from, String? askId) => askId == null ? null : data?.chats[from]?.items.whereType<AskCard>().where((c) => c.askId == askId).lastOrNull;

  static void _closeCard(AskCard? card, String answer, DateTime at) {
    if (card == null) return;
    card.state = AskState.answered;
    card.answer = answer;
    card.answeredAt = at;
  }

  Future<void> notNow(WaitItem item) async => _check(await backend.notNow(item));

  /// "סיימתי" on a browser request: true only when hq took it (the worker is woken). Otherwise the error shows
  /// and the card keeps its buttons: "בוצע" over a worker still waiting would be a lie.
  Future<bool> handoffDone(WaitItem item) async {
    final r = await backend.handoffDone(item);
    await _check(r);
    return r.ok;
  }

  /// "בדקתי" on "מה לבדוק" (#108): off the list now; back, with the error, when the server didn't take it.
  Future<void> checked(AwaitingTask t) async => _check(await backend.checked(t));
  Future<void> resume(WaitItem item) async => _check(await backend.resume(item));

  /// Closing is for good and wakes the worker: it waits the same 3 seconds as any one-tap answer.
  bool dismiss(WaitItem item, {void Function()? onFailed}) =>
      startUndo(decisionKey(item.askId, item.id), nameOf(item.from), () => backend.dismiss(item), text: (s) => UiCopy.copy.closesS(s), lineBuilder: () => UiCopy.copy.closed, onFailed: onFailed);

  Future<void> _check(CommandResult r) async {
    if (!r.ok) {
      _failed(r);
      notifyListeners();
    }
  }

  /// Local UI-only change (e.g. an undo of "לא עכשיו") that screens must redraw for. A no-op once
  /// disposed (a chat leaving the screen during sign-out asks for one).
  void touch() {
    if (!_disposed) notifyListeners();
  }

  bool _disposed = false;

  void clearError() {
    _errorBuilder = null;
    error = null;
    notifyListeners();
  }

  // ── messages ─────────────────────────────────────────────────────────────

  int _n = 0;

  // ── images waiting in the composer (WhatsApp: a preview, removable, sent with the next message) ──

  /// At most this many per message, like hq (mailbox.ts).
  static const maxImages = 20;

  final Map<String, List<Attachment>> _images = {};
  List<Attachment> images(String identityId) => _images[identityId] ?? const [];

  Future<bool> addImage(String identityId, Attachment a, {String? sourcePath}) async {
    if (_disposed) return false;
    if (a.bytes <= 0 || a.bytes > maxImageBytes) {
      notice(UiCopy.copy.mediaTooLarge(a.name));
      notifyListeners();
      return false;
    }
    final list = _images.putIfAbsent(identityId, () => []);
    if (list.length >= maxImages) {
      notice(UiCopy.copy.youCanAttach(maxImages));
      notifyListeners();
      return false;
    }
    list.add(a);
    notifyListeners();
    if (sourcePath != null) _sourcePaths[a] = sourcePath;
    return _stageImage(identityId, a);
  }

  Future<bool> _stageImage(String identityId, Attachment a) async {
    final list = _images.putIfAbsent(identityId, () => []);
    final future = uploads.keep(a, sourcePath: _sourcePaths[a]);
    _staging[a] = future;
    try {
      final kept = await future;
      final at = list.indexOf(a);
      if (at >= 0) list[at] = kept;
      _mediaChanged();
      final source = _sourcePaths.remove(a);
      if (source != null) unawaited(uploads.files.releaseSource(source));
      if (!_disposed && at >= 0) unawaited(uploads.run(kept));
      return !_disposed && at >= 0;
    } catch (_) {
      if (!_disposed && list.contains(a)) {
        notice(UiCopy.copy.mediaReadFailed(a.name));
        notifyListeners();
      }
      return false;
    } finally {
      _staging.remove(a);
      _mediaChanged();
    }
  }

  void removeImage(String identityId, Attachment a) {
    _images[identityId]?.remove(a);
    final source = _sourcePaths.remove(a);
    if (source != null) unawaited(uploads.files.releaseSource(source));
    _mediaChanged();
  }

  String newMessageId() => 'm-${company_time.CompanyTime.now().millisecondsSinceEpoch}-${_n++}';

  Future<UserMsg> send(String identityId, String text, Priority priority, {Quote? quote, String? ref, bool passOn = false, List<Attachment> attachments = const [], bool dictated = false, bool clearDraft = true}) async {
    final msg = UserMsg(
      id: newMessageId(),
      ts: company_time.CompanyTime.now(),
      text: text,
      priority: priority,
      replyTo: quote,
      ref: ref,
      passOn: passOn,
      delivery: Delivery.queued,
      dictated: dictated,
      attachments: [...attachments],
    );
    if (clearDraft) setDraft(identityId, '');
    // Capture recipient, text and quote before awaiting any local or network operation.
    for (var i = 0; i < msg.attachments.length; i++) {
      final a = msg.attachments[i];
      if (a.id != null || a.transfer != null) continue;
      try {
        msg.attachments[i] = await (_staging[a] ?? uploads.keep(a));
      } catch (_) {
        msg.delivery = Delivery.failed;
        data?.chats[identityId]?.items.add(msg);
        if (data != null) _rewriteOutbox(data!);
        notifyListeners();
        return msg;
      }
    }
    if (quote?.askId == null && msg.attachments.any((a) => a.id == null)) _wait(identityId, msg);
    if (quote?.askId != null) return _answer(identityId, msg, quote!.askId!);
    return _deliver(identityId, msg);
  }

  /// "ניסיון נוסף" on a message that was not delivered: the same message, with the same id, so hq
  /// takes it once even if the first try did get there.
  Future<UserMsg> resend(String identityId, UserMsg msg) async {
    if (_inFlight.contains(msg.id)) return msg;
    msg.delivery = Delivery.queued;
    msg.storedId = null; // a new try: its own result counts, not the copy that failed
    if (msg.replyTo?.askId == null && msg.attachments.any((a) => a.id == null)) _wait(identityId, msg);
    if (msg.replyTo?.askId != null) return _answer(identityId, msg, msg.replyTo!.askId!);
    return _deliver(identityId, msg);
  }

  /// Messages on their way to hq right now (one send at a time per message).
  final _inFlight = <String>{};

  Future<CommandResult> _try(String identityId, UserMsg msg) async {
    _inFlight.add(msg.id);
    try {
      for (var i = 0; i < msg.attachments.length; i++) {
        final a = msg.attachments[i];
        if (a.id != null) {
          msg.attachments[i] = uploads.current(a);
          continue;
        }
        final up = await uploads.run(a);
        if (msg.cancelled || _disposed) return const CommandResult.ok();
        if (up == null) return CommandResult.localized(() => UiCopy.copy.filesCouldNot, transient: a.transfer?.retryable ?? false);
        msg.attachments[i] = up;
      }
      if (msg.cancelled || _disposed) return const CommandResult.ok();
      if (msg.attachments.isNotEmpty) {
        msg.submitted = true;
        if (data != null) _rewriteOutbox(data!);
      }
      if (msg.replyTo?.askId != null) return await backend.freeAnswer(msg.replyTo!.askId!, msg.text, attachments: msg.attachments, dictated: msg.dictated);
      return await backend.send(identityId, msg);
    } finally {
      _inFlight.remove(msg.id);
    }
  }

  Future<UserMsg> _deliver(String identityId, UserMsg msg) async {
    // Behind one that waits or is on its way, a new message waits its turn.
    final waiting =
        data?.chats[identityId]?.items.any((i) => i is UserMsg && !identical(i, msg) && (i.delivery == Delivery.pendingConnection || _inFlight.contains(i.id))) ?? false;
    if (!_online || waiting) {
      // Durable outbox: shown with a clock and "ממתינה לחיבור" until the link is back. Behind a
      // message that waits it waits too, so it does not arrive first.
      _wait(identityId, msg);
      if (_online) unawaited(flushOutbox());
      notifyListeners();
      return msg;
    }
    final r = await _try(identityId, msg);
    if (_disposed) return msg;
    if (data != null) _rewriteOutbox(data!);
    if (!r.ok && r.transient) {
      // It did not reach hq (the link fell, hq restarting): it waits and goes again by itself. The
      // id goes with it, so a try that did get there is not taken twice.
      _wait(identityId, msg);
    } else {
      if (!r.ok) {
        msg.delivery = Delivery.failed;
        _failed(r);
      }
      // Its answer is in (taken or refused): what waited behind it goes now.
      if (!_disposed && (data?.chats[identityId]?.items.any((i) => i is UserMsg && i.delivery == Delivery.pendingConnection) ?? false)) {
        unawaited(flushOutbox());
      }
    }
    if (!(data?.chats.values.any((c) => c.items.any((i) => i is UserMsg && i.delivery == Delivery.pendingConnection)) ?? false)) {
      _retryTimer?.cancel();
      _retryTimer = null;
      _retryStep = 0;
    }
    _mediaChanged();
    return msg;
  }

  /// Into the outbox: on screen as "ממתינה לחיבור", saved on the device, and tried again.
  void _wait(String identityId, UserMsg msg) {
    msg.delivery = Delivery.pendingConnection;
    final items = data?.chats[identityId]?.items;
    if (items != null && !items.contains(msg)) items.add(msg);
    final d = data;
    if (d != null) _rewriteOutbox(d);
    _scheduleRetry();
    notifyListeners();
  }

  /// A reply that quotes a question answers it. Never queued: an answer to a question that may be
  /// gone by then needs a yes or no now, and a refusal says why (#55).
  Future<UserMsg> _answer(String identityId, UserMsg msg, String askId) async {
    final chat = data?.chats[identityId];
    if (chat != null && !chat.items.contains(msg)) chat.items.add(msg);
    notifyListeners();
    if (msg.attachments.isNotEmpty) await _prefs?.setString(_storageKey('media-answer:${msg.id}'), jsonEncode(_outboxEntry(identityId, msg)));
    if (_disposed) return msg;
    final r = await _try(identityId, msg);
    if (msg.cancelled || _disposed) return msg;
    // hq's own copy of it may have come before the reply to the request (or instead of it): then its state is the one.
    if (r.ok || msg.storedId != null) {
      _prefs?.remove(_storageKey('media-answer:${msg.id}'));
      if (msg.storedId == null) msg.delivery = Delivery.delivered;
      final said = msg.text.isEmpty && msg.attachments.isNotEmpty ? UiCopy.copy.image : msg.text;
      for (final c in chat?.items.whereType<AskCard>() ?? const <AskCard>[]) {
        if (c.askId == askId) {
          c.state = AskState.answered;
          c.answer = said;
        }
      }
      for (final w in data?.waiting.where((w) => w.askId == askId) ?? const <WaitItem>[]) {
        w.state = WaitState.answered;
        w.answerLineBuilder = () => UiCopy.copy.answered3(msg.text.isEmpty && msg.attachments.isNotEmpty ? UiCopy.copy.image : msg.text);
      }
    } else {
      msg.delivery = Delivery.failed;
      _failed(r);
    }
    if (!(data?.chats.values.any((c) => c.items.any((i) => i is UserMsg && i.delivery == Delivery.pendingConnection)) ?? false)) {
      _retryTimer?.cancel();
      _retryTimer = null;
    }
    _mediaChanged();
    return msg;
  }

  Future<void> omitFailedFile(UserMsg msg, Attachment file) async {
    if (_inFlight.contains(msg.id) || msg.delivery != Delivery.failed && msg.delivery != Delivery.pendingConnection) return;
    final chat = data?.chats.entries.where((e) => e.value.items.contains(msg)).firstOrNull;
    if (chat == null) return;
    msg.attachments.remove(file);
    if (msg.text.trim().isEmpty && msg.attachments.isEmpty) {
      msg.cancelled = true;
      chat.value.items.remove(msg);
      if (msg.replyTo?.askId != null) await _prefs?.remove(_storageKey('media-answer:${msg.id}'));
      _mediaChanged();
      return;
    }
    await resend(chat.key, msg);
  }

  /// Free text typed as the answer to [item] (home row, or a question without options).
  Future<CommandResult> answerText(WaitItem item, String text) async {
    final askId = item.askId;
    if (askId == null) return CommandResult.localized(() => UiCopy.copy.thereNoQuestion);
    final r = await backend.freeAnswer(askId, text);
    if (r.ok) {
      for (final w in {item, ...?data?.waiting.where((w) => w.askId == askId)}) {
        w.state = WaitState.answered;
        w.answerLineBuilder = () => UiCopy.copy.answered3(text);
      }
    } else {
      _failed(r);
    }
    notifyListeners();
    return r;
  }

  /// "משיכה חזרה": the text goes back to the composer (chat.md §2.1).
  String _restoreMediaDraft(String identityId, UserMsg msg) {
    if (msg.replyTo?.askId != null) _prefs?.remove(_storageKey('media-answer:${msg.id}'));
    final current = data?.chats[identityId]?.draft ?? '';
    final text = current.isEmpty || current == msg.text
        ? msg.text
        : msg.text.isEmpty
        ? current
        : '$current\n${msg.text}';
    final list = _images.putIfAbsent(identityId, () => []);
    for (final a in msg.attachments) {
      if (!list.any((b) => identical(a, b) || a.id != null && a.id == b.id || a.transfer != null && a.transfer!.key == b.transfer?.key)) list.add(a);
    }
    setDraft(identityId, text);
    if (msg.dictated) markDictated(identityId);
    _mediaChanged();
    return text;
  }

  Future<void> chooseBusy(String identityId, UserMsg msg, {required bool toLead}) async {
    final r = await backend.chooseBusy(identityId, msg, toLead: toLead);
    if (!r.ok) _failed(r);
    notifyListeners();
  }

  Future<String?> retract(String identityId, UserMsg msg) async {
    if (msg.attachments.isNotEmpty && msg.submitted && msg.delivery == Delivery.pendingConnection) {
      notice(UiCopy.copy.thisMessageAlready);
      notifyListeners();
      return null;
    }
    if (_inFlight.contains(msg.id) && msg.attachments.any((a) => a.id == null)) {
      msg.cancelled = true;
      data?.chats[identityId]?.items.remove(msg);
      final restored = _restoreMediaDraft(identityId, msg);
      if (data != null) _rewriteOutbox(data!);
      notifyListeners();
      return restored;
    }
    if (_inFlight.contains(msg.id)) {
      // Already on its way: hq may have it, so it is not taken off here as if it never went.
      notice(UiCopy.copy.thisMessageAlready);
      notifyListeners();
      return null;
    }
    if (msg.delivery == Delivery.failed && (msg.replyTo?.askId != null || msg.attachments.any((a) => a.id == null))) {
      data?.chats[identityId]?.items.remove(msg);
      msg.cancelled = true;
      return _restoreMediaDraft(identityId, msg);
    }
    if (msg.delivery == Delivery.pendingConnection) {
      // Still on this device: it comes out of the outbox, and hq never hears of it.
      data?.chats[identityId]?.items.remove(msg);
      final d = data;
      if (d != null) _rewriteOutbox(d);
      msg.cancelled = true;
      final restored = _restoreMediaDraft(identityId, msg);
      notifyListeners();
      return restored;
    }
    final r = await backend.retract(identityId, msg.id);
    if (!r.ok) {
      _failed(r);
      notifyListeners();
      return null;
    }
    setDraft(identityId, msg.text);
    if (msg.dictated) markDictated(identityId);
    return msg.text;
  }

  Future<void> stop(String identityId) async => _check(await backend.stop(identityId));

  Future<void> mute(String identityId, MuteFor duration) async {
    _check(await backend.mute(identityId, duration));
    notifyListeners();
  }

  Future<void> toggleAutomation(Automation a) async {
    final on = !a.enabled;
    final hm = company_time.hm(company_time.CompanyTime.now());
    if (!on) {
      a.prevMeta = a.meta;
      a.meta = UiCopy.copy.disabledManually(hm);
    } else {
      a.meta = a.prevMeta ?? UiCopy.copy.enabled2(hm);
    }
    a.enabled = on;
    notifyListeners();
    final r = await backend.setAutomation(a.key, on);
    if (!r.ok) {
      // The list may have been read again while waiting.
      for (final x in {a, ...?data?.automations.where((x) => x.key == a.key)}) {
        x.enabled = !on;
      }
      _serverDefaults();
      _failed(r);
      notifyListeners();
    }
  }

  Future<void> toggleFocus() async {
    final d = data;
    if (d == null) return;
    _check(await backend.setFocus(!d.focus));
  }

  // ── conversation list order, kept on this device ─────────────────────────

  static const kConvSortKey = 'convs.sort';
  ConvSort _convSort = ConvSort.recent;
  ConvSort get convSort => _convSort;

  void setConvSort(ConvSort s) {
    if (s == _convSort) return;
    _convSort = s;
    _prefs?.setString(kConvSortKey, s.name);
    notifyListeners();
  }

  // ── the status screen's "since your last visit", kept on this device ─────

  static const kStatusSeenKey = 'status.seen';

  /// When he last left the status screen: what finished after it is "מאז הביקור הקודם".
  DateTime? statusSeenAt;

  void markStatusSeen([DateTime? at]) {
    statusSeenAt = at ?? company_time.CompanyTime.now();
    _prefs?.setInt(kStatusSeenKey, statusSeenAt!.millisecondsSinceEpoch);
  }

  // ── the chats screen's "מאז שהיית פה", kept in hq for every device ──────

  static const kChatsSeenKey = 'chats.seen';
  DateTime? _chatsSeenLocal;

  /// When he last left the chats screen (another tab, the app to the background): the head's "מאז שהיית פה"
  /// is what finished after it. hq's value, shared by his devices; this device's own until hq has one.
  DateTime? get chatsSeenAt {
    final a = backend.seenAt('chats'), b = _chatsSeenLocal;
    if (a == null || b == null) return a ?? b;
    return a.isAfter(b) ? a : b;
  }

  void markChatsSeen([DateTime? at]) {
    final t = at ?? company_time.CompanyTime.now();
    _chatsSeenLocal = t;
    _prefs?.setInt(kChatsSeenKey, t.millisecondsSinceEpoch);
    unawaited(backend.markSeen('chats', t));
    touch();
  }

  // ── drafts and outbox, persisted ─────────────────────────────────────────

  String _storageKey(String key) => backend.storageScope == null ? key : 'company:${backend.storageScope}:$key';

  void setDraft(String identityId, String text) {
    final c = data?.chats[identityId];
    if (c == null) return;
    c.draft = text;
    _prefs?.setString(_storageKey('draft:$identityId'), text);
    if (text.isEmpty && _dictated.remove(identityId)) _prefs?.remove(_storageKey('$_kDictated$identityId'));
  }

  /// The drafts with dictated words in them, until they are emptied (sent, or erased).
  final _dictated = <String>{};
  static const _kDictated = 'draft-dictated:';
  bool isDictated(String identityId) => _dictated.contains(identityId);
  void markDictated(String identityId) {
    if (_dictated.add(identityId)) _prefs?.setBool(_storageKey('$_kDictated$identityId'), true);
  }

  /// [open]: conversations he may be writing in by now.
  void _restoreDrafts({Set<String> open = const {}}) {
    final p = _prefs;
    final d = data;
    if (p == null || d == null) return;
    for (final c in d.chats.values) {
      if (open.contains(c.identityId)) continue;
      final saved = p.getString(_storageKey('draft:${c.identityId}'));
      if (saved != null) c.draft = saved;
    }
    final spoken = _storageKey(_kDictated);
    _dictated.addAll([for (final k in p.getKeys()) if (k.startsWith(spoken)) k.substring(spoken.length)]);
    final raw = p.getString(_storageKey('outbox'));
    if (raw != null) {
      for (final e in (jsonDecode(raw) as List).cast<Map<String, dynamic>>()) {
        final to = e['to'] as String;
        final c = d.chats.putIfAbsent(to, () => Conversation(identityId: to, items: [], draft: p.getString(_storageKey('draft:$to')) ?? ''));
        if (e['quote'] is Map && e['quote']['askId'] != null) p.setString(_storageKey('media-answer:${e['id']}'), jsonEncode(e));
        if (c.items.any((i) => i.id == e['id'])) continue;
        c.items.add(
          UserMsg(
            id: e['id'],
            ts: DateTime.fromMillisecondsSinceEpoch(e['ts']),
            text: e['text'],
            priority: Priority.values.asNameMap()[e['priority']] ?? Priority.next,
            submitted: e['submitted'] == true,
            dictated: e['dictated'] == true,
            delivery: e['failed'] == true || e['quote'] is Map && e['quote']['askId'] != null ? Delivery.failed : Delivery.pendingConnection,
            replyTo: e['quote'] is Map
                ? Quote(author: e['quote']['author'], text: e['quote']['text'], itemId: e['quote']['itemId'], askId: e['quote']['askId'], go: e['quote']['go'] == true)
                : null,
            ref: e['ref'] as String?,
            passOn: e['passOn'] == true,
            attachments: [for (final a in (e['attachments'] as List? ?? const []).cast<Map<String, dynamic>>()) uploads.restore(a)],
          ),
        );
      }
    }
    for (final key in p.getKeys().where((key) => key.startsWith(_storageKey('media-answer:')))) {
      final e = (jsonDecode(p.getString(key)!) as Map).cast<String, dynamic>();
      final to = e['to'] as String;
      final chat = d.chats.putIfAbsent(to, () => Conversation(identityId: to, items: []));
      if (chat.items.any((m) => m.id == e['id'])) continue;
      final q = e['quote'] as Map;
      chat.items.add(
        UserMsg(
          id: e['id'],
          ts: DateTime.fromMillisecondsSinceEpoch(e['ts']),
          text: e['text'],
          priority: Priority.values.asNameMap()[e['priority']] ?? Priority.next,
          delivery: Delivery.failed,
          dictated: e['dictated'] == true,
          replyTo: Quote(author: q['author'], text: q['text'], itemId: q['itemId'], askId: q['askId'], go: q['go'] == true),
          attachments: [for (final a in e['attachments'] as List? ?? const []) uploads.restore((a as Map).cast<String, dynamic>())],
        ),
      );
    }
    _rewriteOutbox(d);
    notifyListeners();
  }

  /// A waiting message as the device keeps it. Images go with their upload ids; one that is not up
  /// yet has only its bytes, which are not kept, so that message waits in memory only (null).
  static Map<String, dynamic>? _outboxEntry(String to, UserMsg m) {
    return {
      'to': to,
      'id': m.id,
      'ts': m.ts.millisecondsSinceEpoch,
      'text': m.text,
      'priority': m.priority.name,
      if (m.delivery == Delivery.failed) 'failed': true,
      if (m.submitted) 'submitted': true,
      if (m.dictated) 'dictated': true,
      if (m.ref != null) 'ref': m.ref,
      if (m.passOn) 'passOn': true,
      if (m.replyTo != null) 'quote': {'author': m.replyTo!.author, 'text': m.replyTo!.text, 'itemId': m.replyTo!.itemId, 'askId': m.replyTo!.askId, 'go': m.replyTo!.go},
      if (m.attachments.isNotEmpty) 'attachments': [for (final a in m.attachments) a.toJson()],
    };
  }

  bool _flushing = false;

  /// Tries again while something waits: 2s, 4s, 8s... up to a minute. A link that comes back
  /// sends at once as well (_onBackend); this covers hq restarting under a link that looked up.
  Timer? _retryTimer;
  int _retryStep = 0;

  void _scheduleRetry() {
    if (_disposed || _retryTimer != null) return;
    final secs = [2, 4, 8, 15, 30, 60][_retryStep.clamp(0, 5)];
    _retryStep++;
    _retryTimer = Timer(Duration(seconds: secs), () {
      _retryTimer = null;
      unawaited(flushOutbox());
    });
  }

  /// The saved outbox = what still waits in memory, plus entries for conversations not loaded yet.
  void _rewriteOutbox(CompanyData d) {
    final p = _prefs;
    if (p == null) return;
    final kept = (jsonDecode(p.getString(_storageKey('outbox')) ?? '[]') as List).cast<Map<String, dynamic>>().where((e) => !d.chats.containsKey(e['to']));
    final waiting = [
      for (final c in d.chats.values)
        for (final m in c.items.whereType<UserMsg>().where(
          (m) => m.replyTo?.askId == null && (m.delivery == Delivery.pendingConnection || m.delivery == Delivery.failed && m.attachments.isNotEmpty),
        ))
          ?_outboxEntry(c.identityId, m),
    ];
    final all = [...kept, ...waiting];
    if (all.isEmpty) {
      p.remove(_storageKey('outbox'));
    } else {
      p.setString(_storageKey('outbox'), jsonEncode(all));
    }
  }

  /// Called when the link comes back, and by the retry timer: flush the outbox in order. A message
  /// hq refuses is marked failed with the reason on screen; one that still does not reach it waits
  /// again, and so does everything after it (the order stays).
  Future<void> flushOutbox() async {
    final d = data;
    if (d == null || _flushing) return;
    _flushing = true;
    var waiting = false;
    try {
      for (final c in d.chats.values.toList()) {
        // One already on its way here goes first; what comes after it waits for its answer.
        if (c.items.any((i) => _inFlight.contains(i.id))) continue;
        for (final m in c.items.whereType<UserMsg>().where((m) => m.delivery == Delivery.pendingConnection).toList()) {
          if (waiting) break;
          // Pulled back ("משיכה חזרה") while the ones before it went: it does not go.
          if (!(d.chats[c.identityId]?.items.contains(m) ?? false) || m.delivery != Delivery.pendingConnection) continue;
          final r = await _try(c.identityId, m);
          if (r.ok) {
            _retryStep = 0;
          } else {
            m.delivery = r.transient ? Delivery.pendingConnection : Delivery.failed;
            if (r.transient) waiting = true;
            if (!r.transient) _failed(r);
          }
        }
        if (waiting) break;
      }
      _rewriteOutbox(d);
    } finally {
      _flushing = false;
    }
    // A conversation with a send still on its way is left to that send: its answer carries on.
    final more = d.chats.values.any((c) => !c.items.any((i) => _inFlight.contains(i.id)) && c.items.any((i) => i is UserMsg && i.delivery == Delivery.pendingConnection));
    if (waiting) {
      _scheduleRetry();
    } else if (more && !_disposed) {
      // Added while this ran, and hq answers: it goes now, not on the next timer.
      unawaited(flushOutbox());
    } else {
      _retryStep = 0;
    }
    if (!_disposed) notifyListeners();
  }
}

/// The store for everything below, with a version that ticks on every change. Widgets that call
/// [of] rebuild when the version they see changes.
class StoreScope extends InheritedWidget {
  const StoreScope({super.key, required this.store, required this.version, required super.child});
  final AppStore store;
  final int version;

  static AppStore of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<StoreScope>()!.store;
  static AppStore read(BuildContext context) => context.getInheritedWidgetOfExactType<StoreScope>()!.store;

  static AppStore? maybeRead(BuildContext context) => context.getInheritedWidgetOfExactType<StoreScope>()?.store;

  /// Null on screens that come before there is a store (sign-in, devices).
  static AppStore? maybeOf(BuildContext context) => context.dependOnInheritedWidgetOfExactType<StoreScope>()?.store;

  @override
  bool updateShouldNotify(StoreScope old) => old.version != version || old.store != store;
}

/// Root of the app: listens to the store and publishes a new version per change. Several changes in
/// one frame (a burst of WebSocket events, tokens) cost one rebuild.
class StoreHost extends StatefulWidget {
  const StoreHost({super.key, required this.store, required this.child});
  final AppStore store;
  final Widget child;
  @override
  State<StoreHost> createState() => _StoreHostState();
}

class _StoreHostState extends State<StoreHost> {
  int _version = 0;

  @override
  void initState() {
    super.initState();
    widget.store.addListener(_changed);
  }

  @override
  void didUpdateWidget(StoreHost old) {
    super.didUpdateWidget(old);
    if (old.store != widget.store) {
      old.store.removeListener(_changed);
      widget.store.addListener(_changed);
    }
  }

  @override
  void dispose() {
    widget.store.removeListener(_changed);
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() => _version++);
  }

  @override
  Widget build(BuildContext context) => StoreScope(
    store: widget.store,
    version: _version,
    child: IconSet(fresh: widget.store.data?.switchOn(CompanyData.kNewDesign) ?? false, child: widget.child),
  );
}

/// Holds store updates back from a part of the screen nobody can see: a tab that is not showing,
/// or the screen under a page (a chat) pushed over it. While it is hidden the widgets below keep the
/// version they last saw and do not rebuild; when it shows again they catch up in one rebuild.
/// Without it every streaming token rebuilt all four tabs under the open chat. Dialogs, menus and
/// sheets don't count as covering: what is behind them stays visible, so it stays live.
class StoreGate extends StatefulWidget {
  const StoreGate({super.key, this.active, required this.child});

  /// Null: active unless this widget's route is fully covered by another page.
  final bool? active;
  final Widget child;
  @override
  State<StoreGate> createState() => _StoreGateState();
}

class _StoreGateState extends State<StoreGate> {
  int? _shown;

  @override
  Widget build(BuildContext context) {
    final outer = context.dependOnInheritedWidgetOfExactType<StoreScope>()!;
    final active = widget.active ?? !_covered(ModalRoute.of(context));
    if (active || _shown == null) _shown = outer.version;
    return StoreScope(store: outer.store, version: _shown!, child: widget.child);
  }

  /// A page route pushed over ours runs our secondary animation to the end; a dialog, menu or
  /// sheet doesn't (they are not page transitions), so the screen behind them stays live.
  bool _covered(ModalRoute<Object?>? route) {
    if (route == null || route.isCurrent) return false;
    final s = route.secondaryAnimation;
    if (s == null) return false;
    if (!_listening) {
      _listening = true;
      s.addStatusListener(_coverChanged);
      _secondary = s;
    }
    return s.status == AnimationStatus.completed;
  }

  bool _listening = false;
  Animation<double>? _secondary;
  void _coverChanged(AnimationStatus _) {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _secondary?.removeStatusListener(_coverChanged);
    super.dispose();
  }
}
