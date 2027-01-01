import 'package:agent_company/l10n/ui_copy.dart';

// Composer (chat.md §3), WhatsApp layout: rounded field with attach + camera inside, one round
// button beside it: mic when empty, send when there is text or an image. Tap on send while the
// worker is busy = "after the current step"; long press opens "when to deliver?". Stop is NOT here
// (top bar). Images (attach, camera, paste) wait above the field as a removable preview, and go
// with the next message. On Android the text field itself is native (composer_field.dart).
import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart';
import 'package:file_picker/file_picker.dart';

import '../../l10n/app_localizations.dart';
import '../media/upload_strip.dart';

import '../../data/backend.dart';
import '../../data/dictation.dart';
import '../../data/live_dictation.dart';
import '../../data/manager_talk.dart';
import '../../data/store.dart';
import '../../model/models.dart';
import '../../native/paste.dart';
import '../../native/native_bridge.dart';
import '../../theme/tokens.dart';
import '../common.dart';
import '../kit/kit.dart';
import 'composer_field.dart';
import 'items.dart';

class Composer extends StatefulWidget {
  const Composer({super.key, required this.identityId, required this.controller, required this.focus, this.quote, this.onClearQuote, this.onSent, this.above});
  final String identityId;
  final TextEditingController controller;
  final FocusNode focus;
  final Quote? quote;
  final VoidCallback? onClearQuote;
  final VoidCallback? onSent;

  /// A row at the top of the box: a failure that floats over the chat stands above it too.
  final Widget? above;

  @override
  State<Composer> createState() => _ComposerState();
}

class _ComposerState extends State<Composer> {
  final _portal = OverlayPortalController();
  final _link = LayerLink();

  void _openMenu() => _portal.show();
  void _closeMenu() {
    if (_portal.isShowing) _portal.hide();
  }

  bool _original = false;
  bool _sending = false;
  bool _awaitingWords = false; // a message on its way waits for the end of the dictation
  bool recording = false;
  bool _starting = false;
  bool _wentIdle = false; // the microphone turned off by itself: said until he goes on

  bool _saving = false; // from the stop until its recording is a job

  /// The live text of the recording.
  LiveDictation? _live;
  int recSeconds = 0;
  int _partSeconds = 0; // since the recording was last cut (_cut)
  Timer? _rec;
  Timer? _tick; // the elapsed time while a recording goes out
  int _elapsed = 0;
  final _jobs = Dictation.instance.jobs;
  int _cutAt = 0; // the seconds of this dictation that went into recordings of their own (_cut)

  /// Dictation that failed: one at a time over the chat, above the field, and it goes away by itself. Each is said once.
  final _toast = OverlayPortalController();
  final _failures = <DictationNotice>[];
  bool? _onScreen;

  void _opened() {
    final id = widget.identityId;
    unawaited(Dictation.instance.recover());
    unawaited(_jobs.load().then((_) {
      if (mounted && widget.identityId == id) _tell(_jobs.kept(id));
    }));
  }

  void _tell(List<DictationNotice> failures) {
    if (failures.isEmpty) return;
    for (final f in failures) {
      final at = _failures.indexWhere((n) => identical(f.job, n.job));
      at < 0 ? _failures.add(f) : _failures[at] = f;
    }
    _showFailure();
  }

  void _showFailure() => _failures.isEmpty ? _toast.hide() : _toast.show();

  void _failureGone(DictationNotice notice) {
    _jobs.told(notice.job);
    setState(() => _failures.remove(notice));
    _showFailure();
  }

  /// He goes on, with a new recording or a message: what he saw goes away. What he did not see yet is still said.
  void _endFailures() {
    ManagerTalk.instance.endFailure();
    _failures.removeWhere((n) => n.job.told);
    _showFailure();
  }

  /// Another conversation: what he did not see yet is said later. What can be tried again waits here ([DictationJobs.kept]).
  void _leaveFailures() {
    _jobs.notices.addAll(_failures.where((n) => !n.job.told && (n.deleted || !n.reason.again)));
    _failures.clear();
  }

  /// The finished worker whose messages he sends to its lead instead, until he taps back or leaves the conversation.
  String? _toLead;
  Timer? _cacheEnd; // the line about the whole conversation gives way to the choice on time
  DateTime? _cacheUntil;

  void _watchCache(DateTime? until) {
    if (until == _cacheUntil) return;
    _cacheUntil = until;
    _cacheEnd?.cancel();
    _cacheEnd = until == null ? null : Timer(until.difference(CompanyTime.now()), () {
      if (mounted) setState(() {});
    });
  }

  /// Its whole conversation is still there, until then; null = it answers from its summary, or the message is not for it.
  DateTime? _warmUntil(FinishedWork? work) {
    final until = work?.messagesTo == widget.identityId ? work?.cache?.until : null;
    return until != null && CompanyTime.now().isBefore(until) ? until : null;
  }

  /// Who else can get the message of a finished worker that answers from its summary. Null = there is no choice.
  Identity? _leadChoice(CompanyData d) {
    final work = d.presence[widget.identityId]?.finished;
    final busy = d.chats[widget.identityId]?.live.busy ?? false;
    if (work == null || work.messagesTo != widget.identityId || work.lead == null || busy || _warmUntil(work) != null) return null;
    return d.who(work.lead!);
  }

  /// The recordings of this chat that wait for transcription; the one going out now, if any.
  List<PendingDictation> get _pending => _jobs.of(widget.identityId);
  PendingDictation? get _running => _pending.where((p) => p.running).firstOrNull;
  bool get transcribing => _running != null;

  /// The 25 MB hq takes in one piece (13 min). By then a long dictation is cut and goes on: what there is goes to
  /// transcription, and the microphone does not stop.
  static const maxRecSeconds = 13 * 60;

  void Function()? _stopPaste;
  String? _pasteChat;
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final onScreen = ModalRoute.isCurrentOf(context) ?? true;
    if (_onScreen == false && onScreen) WidgetsBinding.instance.addPostFrameCallback((_) => _jobsChanged());
    _onScreen = onScreen;
    if (ModalRoute.isCurrentOf(context) == false) {
      _stopPaste?.call();
      _stopPaste = null;
      _pasteChat = null;
    } else {
      _bindPaste();
    }
  }

  /// He opened this conversation.
  void _back() {
    if (!mounted) return;
    _opened();
    _jobsChanged();
  }

  void _bindPaste() {
    final id = widget.identityId, store = StoreScope.read(context), labels = AppLocalizations.of(context);
    if (_pasteChat == id && _stopPaste != null) return;
    _stopPaste?.call();
    _pasteChat = id;
    _stopPaste = listenPastedImages((bytes, mime, name, {String? path, int? size}) async {
      if (store.isDisposed) return true;
      if (path != null) {
        await _stagePicked(
          store,
          id,
          XFile(path, name: name, mimeType: mime, length: size),
          mime: mime,
          source: 'paste',
          labels: labels,
        );
        return !store.retainsMediaSource(path);
      } else {
        await _addFile(store, id, bytes, name, mime: mime, source: 'paste', labels: labels);
        return true;
      }
    });
  }

  @override
  void initState() {
    super.initState();
    _open[widget.identityId] = this;
    widget.controller.addListener(_changed);
    _jobs.addListener(_jobsChanged);
    WidgetsBinding.instance.addPostFrameCallback((_) => _back());
  }

  @override
  void didUpdateWidget(Composer old) {
    super.didUpdateWidget(old);
    // The desktop keeps this composer when he picks another chat: that chat's text, its own clock.
    if (old.identityId != widget.identityId) {
      _open.removeWhere((_, c) => identical(c, this));
      _open[widget.identityId] = this;
      _bindPaste();
      _toLead = null;
      _wentIdle = false;
      _tick?.cancel();
      _tick = null;
      _leaveFailures();
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _showFailure();
        _back();
      });
    }
  }

  void _jobsChanged() {
    if (!mounted) return;
    // The text of this chat's recordings goes into the field, wherever they were recorded from.
    for (final (:text, :instead) in _jobs.take(widget.identityId)) {
      _insert(text, instead: instead);
    }
    if (_failures.isNotEmpty) {
      _failures.removeWhere((n) => !n.deleted && (n.job.running || !_jobs.pending.contains(n.job)));
      _showFailure();
    }
    if (_onScreen != false) _tell(_jobs.takeNotices(widget.identityId));
    if (transcribing && _tick == null) {
      _elapsed = CompanyTime.now().difference(_running!.startedAt ?? CompanyTime.now()).inSeconds;
      _tick = Timer.periodic(const Duration(seconds: 1), (_) => setState(() => _elapsed++));
    } else if (!transcribing) {
      _tick?.cancel();
      _tick = null;
    }
    setState(() {});
  }

  @override
  void dispose() {
    _open.removeWhere((_, c) => identical(c, this));
    _stopPaste?.call();
    widget.controller.removeListener(_changed);
    _rec?.cancel();
    _tick?.cancel();
    _cacheEnd?.cancel();
    _leaveFailures();
    _jobs.removeListener(_jobsChanged);
    if (recording) {
      Dictation.instance.release(this);
      Dictation.instance.recorder.cancel();
      _live?.cancel();
    }
    super.dispose();
  }

  void _changed() {
    StoreScope.read(context).setDraft(widget.identityId, widget.controller.text);
    setState(() {});
  }

  /// The composer on screen of each conversation.
  static final _open = <String, _ComposerState>{};

  /// How long a message waits for the last words of a dictation that just stopped.
  static const lastWords = Duration(milliseconds: 1500);

  Future<void> _send(Priority p) async {
    if (_sending) return;
    if (_wentIdle) setState(() => _wentIdle = false);
    final id = widget.identityId, quote = widget.quote;
    final ending = [for (final j in _pending) if (!j.toSend) if (j.live case LiveDictation(reconnecting: false, failed: false)) ?j.finishing];
    if (ending.isNotEmpty) {
      final store = StoreScope.read(context), passOnThen = _toLead == id && _leadChoice(store.data!) != null;
      setState(() => _sending = _awaitingWords = true);
      await Future.wait(ending).timeout(lastWords, onTimeout: () => const []);
      _sending = _awaitingWords = false;
      if (!mounted || widget.identityId != id) {
        // He tapped send and went on to another conversation: it goes out all the same. Back here already, it is in the field.
        if (_open[id]?.mounted ?? false) return;
        final files = store.isDisposed ? const <Attachment>[] : [...store.images(id)];
        var text = store.isDisposed ? '' : store.data!.chats[id]?.draft.trim() ?? '';
        if (text.isEmpty || files.length > AppStore.maxImages || files.any((a) => store.staging(a) || store.uploadFailed(a))) return;
        for (final (text: words, :instead) in _jobs.take(id)) {
          final there = _find(instead, text);
          final rest = there == null ? restOf(words, instead) ?? words : '';
          text = there != null ? text.replaceRange(there.start, there.end, words) : (rest.isEmpty ? text : '$text${_gap(text)}$rest');
        }
        unawaited(store.send(id, text, p, quote: quote, passOn: passOnThen, attachments: files, dictated: store.isDictated(id)));
        for (final a in files) {
          store.removeImage(id, a);
        }
        return;
      }
      setState(() {});
    }
    final draft = widget.controller.text;
    final text = draft.trim();
    _closeMenu();
    final store = StoreScope.read(context), l = AppLocalizations.of(context);
    final files = [...store.images(id)];
    if (files.length > AppStore.maxImages) {
      store.notice(l.mediaLimit);
      store.touch();
      return;
    }
    if (files.any(store.staging)) {
      store.notice(l.mediaLoading);
      store.touch();
      return;
    }
    if (text.isEmpty && files.isEmpty) return;
    _sending = true;
    try {
      for (final a in files.where(store.uploadFailed).toList()) {
        final without = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: Text(l.mediaWithout(a.name)),
            actions: [
              TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(l.mediaRetry)),
              TextButton(onPressed: () => Navigator.pop(ctx, true), child: Text(l.mediaWithoutAction)),
            ],
          ),
        );
        if (without != true) {
          store.retryUpload(id, a);
          return;
        }
        files.remove(a);
        store.removeImage(id, a);
      }
      if (text.isEmpty && files.isEmpty) return;
      if (!mounted || widget.identityId != id || store.isDisposed) return;
      // Register ownership before removing draft references, so pruning cannot lose a source.
      _endFailures();
      final passOn = _toLead == id && _leadChoice(store.data!) != null;
      final delivery = store.send(id, text, p, quote: quote, passOn: passOn, attachments: files, dictated: store.isDictated(id), clearDraft: false);
      if (widget.controller.text == draft) widget.controller.clear();
      for (final a in [...store.images(id)]) {
        if (files.any((sent) => identical(sent, a) || sent.transfer != null && sent.transfer!.key == a.transfer?.key || sent.id != null && sent.id == a.id)) {
          store.removeImage(id, a);
        }
      }
      if (identical(widget.quote, quote)) widget.onClearQuote?.call();
      widget.onSent?.call();
      _sending = false;
      unawaited(delivery);
    } finally {
      _sending = false;
    }
  }

  /// [fault]: sent to hq as well (error_report.dart); his own to fix (a permission, too short) only shown.
  void _fail(String message, {bool fault = true}) => _failOn(StoreScope.read(context), message, fault: fault);

  // Dictation lands in the field for editing (never sent by itself): live while he speaks when that is on, and
  // otherwise, or when it falls, from the recording through dictate-server.
  Future<void> _toggleRecording() async {
    if (_starting || _saving) return;
    final dict = Dictation.instance;
    if (recording) return _stopAndTranscribe();
    if (dict.client == null) return _fail(UiCopy.copy.dictationUnavailableThis, fault: false);
    if (!dict.hold(this)) return _fail(UiCopy.copy.talkBusy, fault: false);
    // Starting waits on the permission prompt; taps meanwhile must not start a second recording.
    _starting = true;
    LiveDictation? live;
    try {
      await dict.recorder.start(onAudio: (pcm) => (_live ?? live)?.add(pcm));
      // After the permission prompt; the first chunk comes later than this line.
      if (mounted) live = dict.live?.call();
    } on DictationError catch (e) {
      dict.release(this);
      if (mounted) _fail(e.message, fault: e.fault);
      return;
    } catch (_) {
      dict.release(this);
      if (mounted) _fail(kMicFailed);
      return;
    } finally {
      _starting = false;
    }
    if (!mounted) {
      dict.release(this);
      return dict.recorder.cancel();
    }
    _rec?.cancel();
    _endFailures();
    setState(() {
      recording = true;
      _wentIdle = false;
      _live = live;
      recSeconds = _partSeconds = _cutAt = 0;
    });
    _rec = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted) return;
      setState(() => recSeconds++);
      _partSeconds++;
      if (_live?.idle ?? false) return _stopIdle();
      // Between two sentences when there is such a moment in the last half minute.
      final live = _live;
      final between = live != null && live.settled.isNotEmpty && live.interim.isEmpty && !live.reconnecting && !live.failed;
      if (_partSeconds >= maxRecSeconds || (between && _partSeconds >= maxRecSeconds - 30)) _cut();
    });
  }

  /// No new words for a while: as if he tapped stop, also when there were none at all, as the first ones may be on their way.
  void _stopIdle() {
    unawaited(_stopAndTranscribe(idle: true));
    setState(() => _wentIdle = true);
  }

  /// A long dictation goes on: what was recorded so far becomes a job of its own.
  void _cut() {
    final dict = Dictation.instance;
    final live = _live;
    final pcm = dict.recorder.take();
    _partSeconds = 0;
    _live = dict.live?.call();
    unawaited(_keep(StoreScope.read(context), widget.identityId, pcm, live));
    _cutAt += pcm.length ~/ (kDictateRate * 2);
  }

  /// The recording is kept, its live text so far is in the field at once, and the rest comes when it is there.
  Future<void> _keep(AppStore store, String id, Uint8List pcm, LiveDictation? live, {bool idle = false}) async {
    final adding = _jobs.add(id, pcm, live: live, offset: _cutAt);
    if (mounted) setState(() => _saving = false);
    await _transcribeOn(store, await adding, live: live, idle: idle);
  }

  // Nothing after the first await reads [context]: he may have left the chat by then, and the
  // recording still goes out; its text waits for this chat's composer (DictationJobs.take).
  Future<void> _stopAndTranscribe({bool idle = false}) async {
    if (!recording) return;
    final dict = Dictation.instance;
    final store = StoreScope.read(context);
    final id = widget.identityId;
    final live = _live;
    _rec?.cancel();
    setState(() {
      recording = false;
      _saving = true;
    });
    final Uint8List pcm;
    try {
      pcm = await dict.recorder.stop();
      if (pcm.length < kDictateRate * 2 ~/ 4) {
        throw DictationError(UiCopy.copy.recordingTooShort, fault: false);
      }
    } catch (e) {
      live?.cancel();
      _live = null;
      _saving = false;
      if (mounted) {
        setState(() {});
        // The words he saw do not go with the recording.
        if (widget.identityId == id && live != null && live.text.isNotEmpty) _insert(live.text);
      }
      return e is DictationError ? _failOn(store, e.message, fault: e.fault) : _failOn(store, kMicFailed);
    } finally {
      dict.release(this);
    }
    _live = null;
    await _keep(store, id, pcm, live, idle: idle);
  }

  /// Sends a kept recording; when it fails the jobs have a notice for [_tell]. [again]: "try again" was tapped, and the
  /// recording goes out once more, on a new live connection when there is one.
  Future<void> _transcribeOn(AppStore store, PendingDictation job, {LiveDictation? live, bool again = false, bool idle = false}) async {
    final client = Dictation.instance.client;
    if (client == null || job.running) return live?.cancel();
    if (again) live = Dictation.instance.live?.call();
    try {
      await _jobs.run(job, client, live: live, again: again, idle: idle);
    } on DictationError catch (e) {
      if (e.reason != null || idle) return; // a notice, or the line above the field said it
      _failOn(store, e.message, fault: e.fault);
    }
  }

  void _failOn(AppStore s, String message, {bool fault = true}) {
    if (fault) {
      s.error = message;
    } else {
      s.notice(message);
    }
    s.touch();
  }

  void _cancelRecording() {
    _rec?.cancel();
    Dictation.instance.release(this);
    Dictation.instance.recorder.cancel();
    _live?.cancel();
    setState(() {
      recording = false;
      _live = null;
    });
  }

  /// What stays before and after a dictated text at the cursor (or the end). Selected words stay too: it goes in after them.
  (String, String) _around() {
    final c = widget.controller;
    final sel = c.selection;
    final before = sel.isValid ? c.text.substring(0, sel.end) : c.text;
    return ('$before${_gap(before)}', sel.isValid ? c.text.substring(sel.end) : '');
  }

  String _gap(String before) => before.isEmpty || before.endsWith(' ') || before.endsWith('\n') ? '' : ' ';

  /// Where [part] still is in the field: once, as whole words, in a draft not emptied since. Anything less certain could
  /// overwrite his own words.
  Match? _where(String part) {
    return StoreScope.read(context).isDictated(widget.identityId) ? _find(part, widget.controller.text) : null;
  }

  static Match? _find(String part, String text) {
    if (part.isEmpty) return null;
    const letter = r'[\p{L}\p{M}\p{N}]';
    final there = RegExp('(?<!$letter)${RegExp.escape(part)}(?!$letter)', unicode: true).allMatches(text).toList();
    return there.length == 1 ? there.single : null;
  }

  /// Puts the dictated text in, ready for editing: at the cursor, or in place of [instead], the part of it that is already
  /// there. A part he sent or edited meanwhile is left alone, and only what comes after it goes in, at the end.
  /// The message it becomes is marked as dictated for the worker.
  void _insert(String text, {String instead = ''}) {
    final c = widget.controller;
    final there = _where(instead);
    if (there != null) {
      final cursor = c.selection.extentOffset;
      final longer = text.length - instead.length;
      c.value = TextEditingValue(
        text: c.text.replaceRange(there.start, there.end, text),
        // Where he is, he stays.
        selection: TextSelection.collapsed(offset: cursor < 0 || cursor >= there.end ? (cursor < 0 ? c.text.length : cursor) + longer : (cursor <= there.start ? cursor : there.start + text.length)),
      );
    } else {
      final rest = instead.isEmpty ? null : restOf(text, instead);
      if (rest != null) {
        if (rest.isEmpty) return;
        final was = c.value, whole = '${was.text}${_gap(was.text)}$rest';
        final editing = was.selection.isValid && was.selection.end < was.text.length;
        c.value = TextEditingValue(text: whole, selection: editing ? was.selection : TextSelection.collapsed(offset: whole.length));
      } else {
        final (before, after) = _around();
        c.value = TextEditingValue(
          text: '$before$text$after',
          selection: TextSelection.collapsed(offset: before.length + text.length),
        );
      }
      if (!recording) widget.focus.requestFocus();
    }
    StoreScope.read(context).markDictated(widget.identityId);
  }

  /// [bar] (the recording), under what the field will hold: the live text in its place, once there is any.
  Widget _withLive(LiveDictation? live, Widget bar) {
    if (live == null) return bar;
    return ListenableBuilder(
      listenable: live,
      builder: (context, _) {
        if (live.text.isEmpty) return bar;
        final (before, after) = _around();
        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _LiveText(before: before, live: live, after: after),
            if ((live.failed || live.reconnecting) && recording)
              Padding(
                padding: const EdgeInsets.fromLTRB(12, 6, 12, 0),
                child: Semantics(liveRegion: true, child: Text(live.reconnecting ? UiCopy.copy.liveTextReconnecting : live.noFallback ? UiCopy.copy.liveTextStoppedNoService : UiCopy.copy.liveTextStopped, style: T.secondary.copyWith(color: context.p.text2))),
              ),
            bar,
          ],
        );
      },
    );
  }

  void _addImage(Uint8List bytes, String name, {String? mime}) {
    if (!mounted) return;
    _addFile(StoreScope.read(context), widget.identityId, bytes, name, mime: mime);
    widget.focus.requestFocus();
  }

  Future<void> _addFile(AppStore store, String id, Uint8List bytes, String name, {String? mime, String? source, bool original = true, AppLocalizations? labels}) async {
    final l = labels ?? AppLocalizations.of(context);
    if (mime == 'too-many') {
      store.notice(l.mediaLimit);
      store.touch();
      return;
    }
    if (mime == 'too-large' || bytes.length > maxImageBytes) {
      store.notice(l.mediaTooLarge(name));
      store.touch();
      return;
    }
    if (bytes.isEmpty) {
      store.notice(l.mediaReadFailed(name));
      store.touch();
      return;
    }
    if (store.images(id).length >= AppStore.maxImages) {
      store.notice(l.mediaLimit);
      store.touch();
      return;
    }
    final kind = imageMime(bytes) ?? (mime?.isNotEmpty == true ? mime! : 'application/octet-stream');
    await store.addImage(id, Attachment(name: name.isEmpty ? 'file' : name, bytes: bytes.length, mime: kind, data: bytes, meta: {'app_source': ?source, 'app_original': original}));
  }

  Future<void> _stagePicked(AppStore store, String id, XFile file, {String? mime, String? source, bool original = true, AppLocalizations? labels}) async {
    final l = labels ?? AppLocalizations.of(context), size = await file.length();
    if (store.isDisposed) return;
    if (size <= 0 || size > maxImageBytes) {
      store.notice(l.mediaTooLarge(file.name));
      store.touch();
      return;
    }
    if (store.images(id).length >= AppStore.maxImages) {
      store.notice(l.mediaLimit);
      store.touch();
      return;
    }
    final prefix = BytesBuilder(copy: false);
    await for (final bytes in file.openRead(0, size.clamp(0, 8192))) {
      prefix.add(bytes);
    }
    if (store.isDisposed) return;
    final kind = imageMime(prefix.takeBytes()) ?? mime ?? 'application/octet-stream';
    await store.addImage(
      id,
      Attachment(name: file.name, bytes: size, mime: kind, meta: {'app_source': ?source, 'app_original': original}),
      sourcePath: file.path,
    );
  }

  static const _maxSide = 2048.0;
  Future<void> _pick(ImageSource source, {bool video = false}) async {
    final store = StoreScope.read(context), id = widget.identityId, l = AppLocalizations.of(context);
    final original = _original;
    try {
      final picker = ImagePicker();
      final files = video
          ? [?await picker.pickVideo(source: source)]
          : source == ImageSource.gallery
          ? await picker.pickMultiImage(maxWidth: original ? null : _maxSide, maxHeight: original ? null : _maxSide, imageQuality: original ? null : 85, limit: AppStore.maxImages)
          : [?await picker.pickImage(source: source, maxWidth: original ? null : _maxSide, maxHeight: original ? null : _maxSide, imageQuality: original ? null : 85)];
      for (final f in files) {
        if (!mounted) return;
        try {
          if (await f.length() > maxImageBytes) {
            store.notice(l.mediaTooLarge(f.name));
            store.touch();
            continue;
          }
          await _stagePicked(store, id, f, mime: f.mimeType, source: source == ImageSource.gallery ? 'gallery' : 'camera', original: original);
        } catch (_) {
          store.notice(l.mediaReadFailed(f.name));
          store.touch();
        }
      }
    } on PlatformException catch (e) {
      final name = source == ImageSource.camera
          ? l.mediaCamera
          : video
          ? l.mediaVideo
          : l.mediaGallery;
      store.notice(RegExp('permission|denied|access', caseSensitive: false).hasMatch(e.code) ? l.mediaPermissionDenied(name) : l.mediaReadFailed(name));
      store.touch();
    } catch (_) {
      store.notice(
        l.mediaReadFailed(
          source == ImageSource.camera
              ? l.mediaCamera
              : video
              ? l.mediaVideo
              : l.mediaGallery,
        ),
      );
      store.touch();
    }
  }

  Future<void> _files() async {
    final store = StoreScope.read(context), id = widget.identityId, l = AppLocalizations.of(context);
    try {
      final result = await FilePicker.pickFiles();
      for (final file in result) {
        if (!mounted) return;
        if (store.images(id).length >= AppStore.maxImages) {
          store.notice(l.mediaLimit);
          store.touch();
          break;
        }
        try {
          if ((await file.length() ?? 0) > maxImageBytes) {
            store.notice(l.mediaTooLarge(file.name));
            store.touch();
            continue;
          }
          await _stagePicked(store, id, file.xFile, source: 'files');
        } catch (_) {
          store.notice(l.mediaReadFailed(file.name));
          store.touch();
        }
      }
    } catch (_) {
      store.notice(l.mediaReadFailed(l.mediaFiles));
      store.touch();
    }
  }

  Future<void> _requestScreenshotAccess() async {
    final store = StoreScope.read(context), id = widget.identityId, labels = AppLocalizations.of(context);
    try {
      final file = await NativeBridge.instance.recentScreenshot(requestPermission: true);
      if (store.isDisposed) return;
      if (file == null) {
        store.notice(await NativeBridge.instance.imageAccessGranted() ? labels.mediaNoRecentScreenshot : labels.mediaPermissionDenied(labels.mediaGallery));
        store.touch();
        return;
      }
      await _stagePicked(
        store,
        id,
        XFile(file.path, name: file.name, mimeType: file.mime, length: file.bytes),
        mime: file.mime,
        source: 'screenshot',
        labels: labels,
      );
    } catch (_) {
      if (!store.isDisposed) {
        store.notice(labels.mediaReadFailed(labels.mediaScreenshot));
        store.touch();
      }
    }
  }

  Future<void> _attach() async {
    final screenshot = await NativeBridge.instance.recentScreenshot(requestPermission: false);
    final access = screenshot != null || await NativeBridge.instance.imageAccessGranted();
    if (!mounted) return;
    final l = AppLocalizations.of(context), p = context.p;
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: p.surface,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, change) => SafeArea(
          child: ConstrainedBox(
            constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(ctx).height * .82),
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  SwitchListTile(title: Text(l.mediaOriginal), subtitle: Text(l.mediaOriginalHint), value: _original, onChanged: (v) => change(() => _original = v)),
                  for (final (icon, label, action) in <(String, String, VoidCallback)>[
                    ('photo_camera', l.mediaCamera, () => _pick(ImageSource.camera)),
                    ('image', l.mediaGallery, () => _pick(ImageSource.gallery)),
                    ('videocam', l.mediaVideo, () => _pick(ImageSource.camera, video: true)),
                    ('folder', l.mediaFiles, _files),
                    if (screenshot != null)
                      (
                        'screenshot',
                        l.mediaScreenshot,
                        () async {
                          final store = StoreScope.read(context), id = widget.identityId;
                          try {
                            await _stagePicked(store, id, XFile(screenshot.path), mime: screenshot.mime, source: 'screenshot');
                          } catch (_) {
                            store.notice(l.mediaReadFailed(screenshot.name));
                            store.touch();
                          }
                        },
                      ),
                  ])
                    ListTile(
                      leading: Ic(icon, color: p.text2),
                      title: Text(label),
                      onTap: () {
                        Navigator.pop(ctx);
                        action();
                      },
                    ),
                  if (screenshot == null && NativeBridge.instance.supported && !access)
                    ListTile(
                      leading: Ic('image', color: p.text2),
                      title: Text(l.mediaPhotoAccess),
                      subtitle: Text(l.mediaScreenshotAccessHint),
                      onTap: () {
                        Navigator.pop(ctx);
                        _requestScreenshotAccess();
                      },
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// Android keyboards (Gboard's clipboard chip, a copied screenshot) hand images over this way.
  void _inserted(KeyboardInsertedContent c) {
    final data = c.data;
    if (data == null || data.isEmpty) return _fail(UiCopy.copy.keyboardDidNot);
    _addImage(data, c.uri.split('/').last, mime: c.mimeType);
  }

  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    final store = StoreScope.of(context);
    final d = store.data!;
    final who = d.who(widget.identityId), goesTo = d.messagesGoTo(widget.identityId);
    final lead = _leadChoice(d), toLead = lead != null && _toLead == widget.identityId;
    final to = toLead ? lead : goesTo ?? who;
    final busy = d.chats[widget.identityId]?.live.busy ?? false;
    final warmUntil = _warmUntil(d.presence[widget.identityId]?.finished);
    _watchCache(warmUntil);
    final images = store.images(widget.identityId);
    // Only while he records: from the stop on, the field and the buttons are his again.
    final dictating = recording || _saving;
    final hasText = !dictating && (widget.controller.text.trim().isNotEmpty || images.isNotEmpty);
    final staging = !dictating && images.any(store.staging);
    final f = who.gender == Gender.f;

    final field = Container(
      constraints: const BoxConstraints(minHeight: 46),
      decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(23), boxShadow: p.hairShadow),
      padding: const EdgeInsets.symmetric(horizontal: 4),
      child: dictating
          ? _withLive(_live, SizedBox(
              height: 46,
              child: Row(
                children: [
                  const SizedBox(width: 12),
                  Ic('mic', size: 20, fill: true, color: p.urgent),
                  const SizedBox(width: 8),
                  Text(
                    _clock(recSeconds),
                    style: T.body.copyWith(color: p.text, fontFeatures: const [FontFeature.tabularFigures()]),
                  ),
                  const Spacer(),
                  TextButton(
                    onPressed: recording ? _cancelRecording : null,
                    child: Text(
                      UiCopy.copy.cancel,
                      style: T.secondary.copyWith(color: p.accent, fontWeight: FontWeight.w700),
                    ),
                  ),
                ],
              ),
            ))
          : Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                Expanded(
                  child: NativeComposerField.available
                      ? NativeComposerField(
                          key: ValueKey((widget.identityId, to.id)), // the native view takes its hint once
                          controller: widget.controller,
                          focus: widget.focus,
                          hint: UiCopy.copy.message(to.name),
                          style: T.body.copyWith(color: p.text, height: 1.45),
                          hintColor: p.text3,
                          accent: p.accent,
                          onImage: (bytes, name, mime) => _addImage(bytes, name, mime: mime),
                          onImageFailed: () => _fail(UiCopy.copy.thisImageCould),
                        )
                      : CallbackShortcuts(
                          bindings: {
                            const SingleActivator(LogicalKeyboardKey.enter): () => _send(Priority.now),
                            const SingleActivator(LogicalKeyboardKey.enter, control: true): () => _send(Priority.now),
                          },
                          // Web and desktop: one direction for the whole field, from its first line.
                          child: TextField(
                            controller: widget.controller,
                            focusNode: widget.focus,
                            minLines: 1,
                            maxLines: 6,
                            keyboardType: TextInputType.multiline,
                            textInputAction: TextInputAction.newline,
                            textDirection: firstStrongDirection(widget.controller.text),
                            style: T.body.copyWith(color: p.text, height: 1.45),
                            cursorColor: p.accent,
                            contentInsertionConfiguration: ContentInsertionConfiguration(onContentInserted: _inserted, allowedMimeTypes: kImageMimes),
                            decoration: InputDecoration(
                              isCollapsed: true,
                              border: InputBorder.none,
                              contentPadding: const EdgeInsets.fromLTRB(4, 12, 4, 12),
                              hintText: UiCopy.copy.message(to.name),
                              hintStyle: T.body.copyWith(color: p.text3),
                            ),
                          ),
                        ),
                ),
                _FieldBtn(icon: 'attach_file', tip: UiCopy.copy.attach2, onTap: _attach),
                // Beside the send button, so he can go on dictating. On a phone in place of the camera, which is in the attach menu too.
                if (hasText)
                  Semantics(
                    button: true,
                    label: UiCopy.copy.dictation,
                    onTap: _toggleRecording,
                    excludeSemantics: true,
                    container: true,
                    child: _FieldBtn(icon: 'mic', tip: UiCopy.copy.dictation, onTap: _toggleRecording),
                  )
                else if (MediaQuery.sizeOf(context).width < 800)
                  _FieldBtn(icon: 'photo_camera', tip: UiCopy.copy.camera, onTap: () => _pick(ImageSource.camera)),
              ],
            ),
    );

    final round = Semantics(
      button: true,
      label: staging
          ? AppLocalizations.of(context).mediaLoading
          : hasText
          ? UiCopy.copy.send2
          : (recording ? UiCopy.copy.stopRecording : UiCopy.copy.dictation),
      child: GestureDetector(
        onLongPress: hasText && busy ? _openMenu : null,
        child: Material(
          color: p.accent,
          shape: const CircleBorder(),
          child: InkWell(
            customBorder: const CircleBorder(),
            onTap: staging || _awaitingWords
                ? null
                : hasText
                ? () => _send(Priority.now)
                : _toggleRecording,
            child: SizedBox(
              width: 46,
              height: 46,
              child: Center(
                child: staging || _awaitingWords
                    ? SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2, color: p.onAccent))
                    : hasText
                    ? Ic('send', fill: true, color: p.onAccent)
                    : Ic(recording ? 'stop_circle' : 'mic', color: p.onAccent, fill: recording),
              ),
            ),
          ),
        ),
      ),
    );

    return Container(
      color: p.chatBg,
      padding: const EdgeInsets.fromLTRB(8, 6, 8, 8),
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          // The failure floats over the chat from here, so the field stays where it is and in sight. Not around the whole
          // box: a portal joins what is in it for a screen reader, the clock with the stop button.
          Positioned(
            top: 0,
            left: 0,
            right: 0,
            height: 0,
            child: OverlayPortal.overlayChildLayoutBuilder(
              controller: _toast,
              overlayChildBuilder: (_, at) {
                // Nothing can be tried again while he records, so its time does not start.
                if (_failures.isEmpty || recording) return const SizedBox.shrink();
                final corner = MatrixUtils.transformPoint(at.childPaintTransform, Offset.zero), notice = _failures.first;
                final failed = _DictationFailed(
                  notice: notice,
                  onRetry: transcribing || dictating ? null : () => _transcribeOn(StoreScope.read(this.context), notice.job, again: true),
                  onClose: () => _failureGone(notice),
                );
                return Stack(
                  children: [
                    Positioned(
                      left: corner.dx,
                      width: at.childSize.width,
                      bottom: at.overlaySize.height - corner.dy + 8,
                      child: Center(
                        heightFactor: 1,
                        child: KitPassing(key: ObjectKey(notice), onSeen: () => _jobs.told(notice.job), onGone: () => _failureGone(notice), child: failed),
                      ),
                    ),
                  ],
                );
              },
              child: const SizedBox.expand(),
            ),
          ),
          Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (widget.above case final row?) Padding(padding: const EdgeInsets.only(bottom: 8), child: row),
              if (images.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: UploadStrip(files: images, onRemove: (a) => store.removeImage(widget.identityId, a)),
                ),
              // The last words usually come within a moment, and the strip would only flash.
              for (final job in _pending.where((j) => j.running && (j.placed.isEmpty || j.live?.failed != false || _elapsed > 0)))
                Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: DecoratedBox(
                    decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(12), boxShadow: p.hairShadow),
                    child: _Transcribing(job: job, elapsed: _elapsed),
                  ),
                ),
              if (_wentIdle)
                Padding(
                  padding: const EdgeInsets.fromLTRB(8, 0, 8, 6),
                  child: Row(
                    children: [
                      Ic('mic_off', size: 16, color: p.text2),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Semantics(
                          liveRegion: true,
                          child: Text(UiCopy.copy.dictationIdle(LiveDictation.wordless.inSeconds), style: T.small.copyWith(color: p.text2)),
                        ),
                      ),
                    ],
                  ),
                ),
              if (goesTo != null || warmUntil != null)
                Padding(
                  padding: const EdgeInsets.fromLTRB(8, 0, 8, 6),
                  child: Row(
                    children: [
                      Ic(goesTo != null ? 'forward' : 'schedule', size: 16, color: p.text2),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          goesTo != null
                              ? UiCopy.copy.messageGoesTo(who.name, who.gender.name, d.presence[widget.identityId]?.finished?.why ?? '', goesTo.name)
                              : UiCopy.copy.remembersUntil(who.gender.name, hm(warmUntil!)),
                          style: T.small.copyWith(color: p.text2),
                        ),
                      ),
                    ],
                  ),
                ),
              if (lead != null)
                Padding(
                  padding: const EdgeInsets.fromLTRB(8, 0, 8, 6),
                  child: Align(
                    alignment: AlignmentDirectional.centerStart,
                    child: Wrap(
                      spacing: 8,
                      children: [
                        for (final (key, label, picked) in [
                          ('send-to-worker', UiCopy.copy.toWorkerFromSummary(who.name), !toLead),
                          ('send-to-lead', UiCopy.copy.toLead(lead.name), toLead),
                        ])
                          ChoiceChip(
                            key: Key(key),
                            label: Text(label),
                            selected: picked,
                            onSelected: (_) => setState(() => _toLead = key == 'send-to-lead' ? widget.identityId : null),
                          ),
                      ],
                    ),
                  ),
                ),
              if (widget.quote != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Container(
                    decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(12)),
                    padding: const EdgeInsets.fromLTRB(8, 2, 2, 2),
                    child: QuoteStrip(quote: widget.quote!, onClose: widget.onClearQuote),
                  ),
                ),
              Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  Expanded(child: field),
                  const SizedBox(width: 6),
                  // The menu floats above the send button in the overlay, so it can leave the composer's box.
                  CompositedTransformTarget(
                    link: _link,
                    child: OverlayPortal(
                      controller: _portal,
                      overlayChildBuilder: (_) => CompositedTransformFollower(
                        link: _link,
                        targetAnchor: AlignmentDirectional.topEnd.resolve(Directionality.of(context)),
                        followerAnchor: AlignmentDirectional.bottomEnd.resolve(Directionality.of(context)),
                        offset: const Offset(0, -16),
                        child: Align(
                          alignment: AlignmentDirectional.bottomEnd.resolve(Directionality.of(context)),
                          child: TapRegion(
                            onTapOutside: (_) => _closeMenu(),
                            child: Directionality(
                              textDirection: Directionality.of(context),
                              child: _PriorityMenu(name: who.name, female: f, onPick: _send),
                            ),
                          ),
                        ),
                      ),
                      child: round,
                    ),
                  ),
                ],
              ),
            ],
          ),
        ],
      ),
    );
  }
}

String _clock(int s) => '${s ~/ 60}:${(s % 60).toString().padLeft(2, '0')}';

/// The field while he dictates: what was in it, and the text as it comes. Read-only until it ends, and the last
/// words are always in sight. The words that may still change are lighter.
class _LiveText extends StatelessWidget {
  const _LiveText({required this.before, required this.live, required this.after});
  final String before;
  final LiveDictation live;
  final String after;
  @override
  Widget build(BuildContext context) {
    final p = context.p;
    final style = T.body.copyWith(color: p.text, height: 1.45);
    final gap = live.settled.isEmpty || live.interim.isEmpty ? '' : ' ';
    return ConstrainedBox(
      // Six lines, as the field itself.
      constraints: BoxConstraints(maxHeight: MediaQuery.textScalerOf(context).scale(style.fontSize!) * 1.45 * 6 + 12),
      child: SingleChildScrollView(
        reverse: true,
        padding: const EdgeInsets.fromLTRB(12, 12, 12, 0),
        child: Text.rich(
          TextSpan(
            style: style,
            children: [
              TextSpan(text: '$before${live.settled}$gap'),
              TextSpan(text: live.interim, style: TextStyle(color: live.failed ? p.text : p.text2)),
              TextSpan(text: after),
            ],
          ),
          textDirection: firstStrongDirection('$before${live.text}'),
        ),
      ),
    );
  }
}

/// A recording on its way: which piece, how much of it has left the phone, and for how long.
class _Transcribing extends StatelessWidget {
  const _Transcribing({required this.job, required this.elapsed});
  final PendingDictation job;
  final int elapsed;
  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    final waiting = job.live?.failed == false; // for the end of the live text, which does not go in pieces
    final piece = job.pieces > 1 && !waiting ? UiCopy.copy.part2(job.piece + 1, job.pieces) : '';
    final step = job.sent < 1 && !waiting ? UiCopy.copy.sending((job.sent * 100).floor()) : (job.placed.isEmpty ? UiCopy.copy.transcribing : UiCopy.copy.dictationFinishing);
    // Of the whole recording: pieces done, plus the share of this one that has gone out.
    final done = job.texts.where((t) => t != null).length;
    final share = ((done + job.sent * 0.9) / job.pieces).clamp(0.0, 1.0);
    return SizedBox(
      height: 46,
      child: Row(
        children: [
          const SizedBox(width: 12),
          SizedBox(
            width: 18,
            height: 18,
            child: CircularProgressIndicator(strokeWidth: 2, value: waiting ? null : share, color: p.accent, backgroundColor: p.line),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              '$piece$step',
              style: T.body.copyWith(color: p.text2, fontFeatures: const [FontFeature.tabularFigures()]),
              overflow: TextOverflow.ellipsis,
            ),
          ),
          Text(
            _clock(elapsed),
            style: T.secondary.copyWith(color: p.text3, fontFeatures: const [FontFeature.tabularFigures()]),
          ),
          const SizedBox(width: 12),
        ],
      ),
    );
  }
}

/// Dictation that failed: what is missing from the text, why, and "try again" while the recording is kept and that may help.
class _DictationFailed extends StatelessWidget {
  const _DictationFailed({required this.notice, required this.onRetry, required this.onClose});
  final DictationNotice notice;
  final VoidCallback? onRetry;
  final VoidCallback onClose;

  String get _missing {
    final job = notice.job, copy = UiCopy.copy;
    final end = _clock(job.offset + job.seconds), from = job.heardTo;
    if (from == 0) return copy.dictationMissingAll(_clock(job.offset), end);
    if (from == null || from >= job.seconds) return copy.dictationMissingEnd(_clock(job.seconds));
    return copy.dictationMissingPart(_clock(job.offset + from), end);
  }

  /// [_missing] in one line of a phone.
  String get _short {
    final job = notice.job, copy = UiCopy.copy, from = job.heardTo;
    final missing = from == 0
        ? copy.dictationFailedAll
        : (from == null || from >= job.seconds ? copy.dictationFailedEnd : copy.dictationFailedPart(_clock(job.offset + from), _clock(job.offset + job.seconds)));
    return notice.deleted ? '$missing. ${copy.dictationDeleted}' : missing;
  }

  /// When it was recorded, unless that was just now.
  String? get _when {
    final at = notice.job.at, now = CompanyTime.now(), ago = daysAgo(at, now);
    if (now.difference(at) < const Duration(minutes: 5)) return null;
    return UiCopy.copy.dictationRecordedAt(ago == 0 ? hm(at) : (ago == 1 ? UiCopy.copy.yesterday3(hm(at)) : '${dm(at)}, ${hm(at)}'));
  }

  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    final small = T.secondary.copyWith(color: p.text2, fontFeatures: const [FontFeature.tabularFigures()]);
    final retry = !notice.deleted && notice.reason.again;
    if (StoreScope.of(context).data?.switchOn(CompanyData.kNewDesign) ?? false) {
      return KitToast(
        icon: 'mic_off',
        text: _short,
        detail: [notice.reason.message, ?_when].join(' '),
        action: retry ? UiCopy.copy.tryAgain : null,
        onAction: onRetry,
        onClose: onClose,
      );
    }
    return Material(
      color: p.surface2,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12), side: BorderSide(color: p.text3)),
      child: Padding(
        padding: EdgeInsetsDirectional.fromSTEB(12, 10, 12, retry ? 2 : 10),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.only(top: 2),
                  child: Ic('mic_off', size: 20, color: p.text2),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: MergeSemantics(
                    child: Semantics(
                      liveRegion: true,
                      onDismiss: onClose,
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(_missing, style: T.body.copyWith(color: p.text, fontWeight: FontWeight.w500, fontFeatures: const [FontFeature.tabularFigures()])),
                          Text([notice.reason.message, if (notice.deleted && notice.reason != DictationReason.missing) UiCopy.copy.dictationDeleted].join(' '), style: small),
                          if (_when case final at?) Text(at, style: small),
                        ],
                      ),
                    ),
                  ),
                ),
              ],
            ),
            if (retry)
              Align(
                alignment: AlignmentDirectional.centerEnd,
                child: TextButton(
                  onPressed: onRetry,
                  style: TextButton.styleFrom(
                    foregroundColor: p.accent,
                    disabledForegroundColor: p.text3,
                    textStyle: T.secondary.copyWith(fontWeight: FontWeight.w700),
                  ),
                  child: Text(UiCopy.copy.tryAgain),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// What waits to go with the next message: a thumbnail each, with an × to take it out (WhatsApp).
class _FieldBtn extends StatelessWidget {
  const _FieldBtn({required this.icon, required this.tip, required this.onTap});
  final String icon;
  final String tip;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    return Tooltip(
      message: tip,
      child: InkWell(
        customBorder: const CircleBorder(),
        onTap: onTap,
        child: SizedBox(
          width: 40,
          height: 46,
          child: Center(
            child: Ic(icon, color: context.p.text2, semantic: tip),
          ),
        ),
      ),
    );
  }
}

/// `.pmenu`: when to deliver to a busy worker.
class _PriorityMenu extends StatelessWidget {
  const _PriorityMenu({required this.name, required this.female, required this.onPick});
  final String name;
  final bool female;
  final void Function(Priority) onPick;
  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    Widget opt(Priority pr, String t, String s, {bool sel = false}) => Material(
      color: sel ? p.surface2 : Colors.transparent,
      borderRadius: BorderRadius.circular(8),
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        onTap: () => onPick(pr),
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                t,
                style: TextStyle(fontFamily: kFont, fontSize: 14.5, height: 1.4, fontWeight: FontWeight.w700, color: p.text),
              ),
              Text(
                s,
                style: TextStyle(fontFamily: kFont, fontSize: 12.5, height: 1.4, color: p.text2),
              ),
            ],
          ),
        ),
      ),
    );
    return Container(
      width: 254,
      padding: const EdgeInsets.all(6),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: p.line),
        boxShadow: const [BoxShadow(color: Color(0x29000000), blurRadius: 28, offset: Offset(0, 8))],
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 6, 12, 4),
            child: Text(
              UiCopy.copy.workingWhenShould(name),
              style: TextStyle(fontFamily: kFont, fontSize: 12.5, color: p.text2),
            ),
          ),
          opt(Priority.now, UiCopy.copy.now, UiCopy.copy.interruptsWhenSafe(female ? UiCopy.copy.them : UiCopy.copy.them2), sel: true),
          opt(Priority.next, UiCopy.copy.afterCurrentStep, UiCopy.copy.stepThenReads(female ? UiCopy.copy.finishes : UiCopy.copy.finishes2, female ? UiCopy.copy.text : '')),
          opt(Priority.later, UiCopy.copy.endQueue, UiCopy.copy.afterEverythingAlready(female ? UiCopy.copy.them3 : UiCopy.copy.them4)),
        ],
      ),
    );
  }
}
