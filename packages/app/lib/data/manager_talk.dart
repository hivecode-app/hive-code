// Speaking to the main manager from anywhere: hold, speak, and letting go sends it. The recording and its text are the
// dictation's own (dictation.dart); only here does the text go out as a message by itself. Whatever cannot be sent
// whole is not lost: it waits in the conversation, as any dictation does.
import 'dart:async';

import 'package:flutter/foundation.dart';

import '../l10n/ui_copy.dart';
import '../model/models.dart';
import 'dictation.dart';
import 'live_dictation.dart';
import 'store.dart';

/// [held] while his finger is down, [locked] when it goes on without it; [sending] until the message is out.
enum TalkPhase { off, held, locked, sending, sent, waiting, kept, nothing }

class ManagerTalk extends ChangeNotifier {
  static final instance = ManagerTalk();

  /// hq's limit for one live dictation (composer.dart `maxRecSeconds`).
  static const maxSeconds = 13 * 60;
  static const shown = Duration(seconds: 4);

  TalkPhase phase = TalkPhase.off;
  LiveDictation? live;
  int seconds = 0;
  String sentText = '';
  String to = '';
  AppStore? _store;
  Timer? _clock, _hide;
  bool _starting = false, _ready = false;
  int _turn = 0;

  bool get recording => phase == TalkPhase.held || phase == TalkPhase.locked;

  /// The microphone is on, and not only asked for.
  bool get ready => _ready;

  Future<void> start(AppStore store, String managerId, {bool locked = false}) async {
    if (_starting || recording || phase == TalkPhase.sending) return;
    final dict = Dictation.instance;
    if (dict.client == null) return _say(store, UiCopy.copy.dictationUnavailableThis);
    final turn = ++_turn;
    _hide?.cancel();
    _store = store;
    to = managerId;
    seconds = 0;
    sentText = '';
    live = null;
    _ready = false;
    _starting = true;
    _set(locked ? TalkPhase.locked : TalkPhase.held);
    LiveDictation? words;
    try {
      await dict.recorder.start(onAudio: (pcm) => words?.add(pcm));
    } catch (e) {
      if (turn == _turn) _set(TalkPhase.off);
      return _say(store, e is DictationError ? e.message : kMicFailed, fault: e is! DictationError || e.fault);
    } finally {
      _starting = false;
    }
    if (turn != _turn || !recording) return dict.recorder.cancel();
    words = live = dict.live?.call();
    _ready = true;
    _clock = Timer.periodic(const Duration(seconds: 1), (_) {
      if (store.isDisposed) return cancel(); // he signed out
      seconds++;
      if (live?.idle ?? false) {
        unawaited(_finish(idle: true));
      } else if (seconds >= maxSeconds) {
        unawaited(_finish());
      } else {
        notifyListeners();
      }
    });
    notifyListeners();
  }

  void lock() {
    if (phase == TalkPhase.held) _set(TalkPhase.locked);
  }

  /// Before the microphone is on there is nothing to send: the finger went to a permission prompt.
  void send() => unawaited(_ready ? _finish() : Future.sync(cancel));

  void cancel() {
    if (!recording) return;
    _turn++;
    _clock?.cancel();
    if (_ready) unawaited(Dictation.instance.recorder.cancel());
    live?.cancel();
    live = null;
    _set(TalkPhase.off);
  }

  void hide() {
    if (recording || phase == TalkPhase.sending) return;
    _hide?.cancel();
    live = null;
    _set(TalkPhase.off);
  }

  /// [idle]: no words for a while, so he may have forgotten it. It is not sent; what there is waits in the conversation.
  Future<void> _finish({bool idle = false}) async {
    if (!recording) return;
    final dict = Dictation.instance, store = _store!, id = to, words = live;
    _clock?.cancel();
    _ready = false;
    _set(TalkPhase.sending);
    final Uint8List pcm;
    try {
      pcm = await dict.recorder.stop();
      if (pcm.length < kDictateRate * 2 ~/ 4) throw DictationError(UiCopy.copy.recordingTooShort, fault: false);
    } catch (e) {
      final said = words?.text ?? '';
      words?.cancel();
      if (said.isNotEmpty) _toDraft(store, id, said);
      _say(store, e is DictationError ? e.message : kMicFailed, fault: e is! DictationError || e.fault);
      return _end(said.isEmpty ? TalkPhase.off : TalkPhase.kept);
    }
    final job = await dict.jobs.add(id, pcm, live: words, toSend: !idle);
    try {
      await dict.jobs.run(job, dict.client!, live: words, idle: idle);
    } on DictationError catch (e) {
      dict.jobs.toField(job);
      if (e.reason == null && !idle) return _end(TalkPhase.nothing);
      return _end(TalkPhase.kept);
    }
    if (idle) return _end(dict.jobs.pending.contains(job) || words?.silent != true ? TalkPhase.kept : TalkPhase.nothing);
    if (store.isDisposed) return dict.jobs.toField(job);
    sentText = dict.jobs.takeWhole(job);
    final msg = await store.send(id, sentText, Priority.now, dictated: true, clearDraft: false);
    _end(switch (msg.delivery) { Delivery.pendingConnection => TalkPhase.waiting, Delivery.failed => TalkPhase.kept, _ => TalkPhase.sent });
  }

  void _toDraft(AppStore store, String id, String said) {
    final had = store.data?.chats[id]?.draft ?? '';
    store
      ..setDraft(id, had.isEmpty ? said : '$had $said')
      ..markDictated(id);
  }

  void _end(TalkPhase p) {
    _set(p);
    if (p != TalkPhase.off) _hide = Timer(shown, hide);
  }

  void _set(TalkPhase p) {
    phase = p;
    notifyListeners();
  }

  void _say(AppStore store, String message, {bool fault = false}) {
    if (store.isDisposed) return;
    fault ? store.error = message : store.notice(message);
    store.touch();
  }
}
