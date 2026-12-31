// Live dictation: the words come back while he speaks. The sound goes to hq as it is recorded
// (WS <hq>/api/dictate/live with this device's token) and hq passes it on; the protocol is in
// packages/hq/src/dictate-live.ts.
//
// An addition to the recording, never instead of it: the recording is kept whole as always, and anything
// that goes wrong here (switched off, no connection, cut in the middle, no answer) only means that its text
// comes from the recording, and [LiveDictation.why] says what happened. A connection that falls after it was open is opened again
// and gets the sound from its start, so no word is lost between the two; the words shown stay until it caught up. When he
// taps "try again" on a kept recording, it goes out on a connection of its own ([LiveDictation.replay]), once per tap.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import '../l10n/ui_copy.dart';
import 'backend_select.dart';

/// Why a recording has no text, or not all of it.
enum DictationReason {
  noConnection(fault: false),
  noAnswer,
  service,
  noText(fault: false),
  unknown,
  refused(again: false),
  noService(again: false, fault: false),
  signedOut(again: false, fault: false),
  missing(again: false, fault: false);

  const DictationReason({this.again = true, this.fault = true});

  /// Another try may help.
  final bool again;

  /// Ours or the service's, so it goes to hq (error_report.dart).
  final bool fault;

  String get message => switch (this) {
        noConnection => UiCopy.copy.dictationNoConnection,
        noAnswer => UiCopy.copy.dictationNoAnswer,
        service => UiCopy.copy.dictationServiceError,
        noText => UiCopy.copy.dictationNoText,
        unknown => UiCopy.copy.dictationUnknownFault,
        refused => UiCopy.copy.dictationRefused,
        noService => UiCopy.copy.noRecordingService,
        signedOut => UiCopy.copy.thisDeviceDisconnected,
        missing => UiCopy.copy.thisRecordingNo,
      };
}

/// hq answered, and the answer is no: asking again now gives the same.
class LiveRefused implements Exception {
  const LiveRefused(this.reason);
  final DictationReason reason;
}

/// An open connection to hq. The tests bring their own.
class LiveLink {
  const LiveLink({required this.events, required this.send, required this.close});
  final Stream<dynamic> events;
  final void Function(Object frame) send;
  final void Function() close;
}

const _connectTimeout = Duration(seconds: 5);

/// To the hq this device is signed in to. Throws when there is none, and [LiveRefused] when hq says no (switched off: 503).
/// A browser does not tell the two apart.
Future<LiveLink> connectLive() async {
  final s = await savedSession();
  if (s == null) throw StateError('not signed in');
  final hq = Uri.parse(s.baseUrl.endsWith('/') ? s.baseUrl.substring(0, s.baseUrl.length - 1) : s.baseUrl);
  // The token goes as a protocol, not in the address: addresses are logged on the way.
  final ws = WebSocketChannel.connect(
    hq.replace(scheme: hq.scheme == 'https' ? 'wss' : 'ws', path: '${hq.path}/api/dictate/live'),
    protocols: ['dictation', 'token.${s.token}'],
  );
  void close() => unawaited(ws.sink.close().then<void>((_) {}, onError: (_) {}));
  try {
    await ws.ready.timeout(_connectTimeout);
  } catch (e) {
    close();
    switch (_status(e)) {
      case 401 || 403:
        throw const LiveRefused(DictationReason.signedOut);
      case 503:
        throw const LiveRefused(DictationReason.service);
    }
    rethrow;
  }
  return LiveLink(events: ws.stream, send: ws.sink.add, close: close);
}

/// The HTTP status hq refused with. Read by name: the type is dart:io's, which the web does not have.
int? _status(Object e) {
  try {
    return ((e as WebSocketChannelException).inner as dynamic).httpStatusCode as int?;
  } catch (_) {
    return null;
  }
}

/// One dictation. Connects at once, beside the start of the recording; what is recorded until then waits.
class LiveDictation extends ChangeNotifier {
  LiveDictation([this._connect = connectLive]) {
    unawaited(_open());
  }
  final Future<LiveLink> Function() _connect;

  /// How many times one dictation may reach the speech service.
  static const maxOpens = 5;

  /// How many times in a row it looks for hq after the recording ended. While he records it goes on looking.
  /// After the end there is also only one more connection, and the shortest pause: he is waiting.
  static const maxMisses = 2;

  /// Before another connection, longer each time. More than the 1.5 s hq waits to learn that the service refused (dictate-live.ts `codeMs`).
  static Duration pause(int tries) => Duration(seconds: tries < 4 ? 2 << tries : 16);

  /// After the end of the sound, nothing heard for this long: the connection is gone. Longer than hq waits for the service
  /// (8 s, and 2 s for each minute of sound that arrived faster than it was spoken: [burst] bytes). hq says meanwhile that it
  /// is receiving, and that the service opened late, and every word that comes starts the wait again.
  static Duration patience(int burst) => Duration(seconds: 12 + burst ~/ (_bytesPerSecond * 30));

  /// While he records: sound goes out, and hq does not say that it receives.
  static const lost = Duration(seconds: 20);
  static const _bytesPerSecond = 16000 * 2;

  /// This long without a new word and the microphone turns off, as in Claude Code's tap mode:
  /// https://code.claude.com/docs/en/voice-dictation
  static const wordless = Duration(seconds: 60);

  /// How much sound one `received` of hq stands for (dictate-live.ts `RECEIVED_EVERY`).
  static const _receivedEvery = 64 * 1024;

  /// What will not change any more, and what still may.
  String settled = '';
  String interim = '';
  String get text => [settled, interim].where((t) => t.isNotEmpty).join(' ');

  /// It fell: the text comes from the recording. [text] stays as it was, to be shown until then.
  bool failed = false;

  /// What the last connection fell on.
  DictationReason? why;

  /// About how many seconds of the recording [text] covers; null: not known. Known only on the first connection, where the
  /// sound goes out as it is spoken: on the next ones it arrives ahead of its words.
  int? heardTo;

  /// The connection fell, and the next one did not catch up with [text] yet.
  bool reconnecting = false;

  /// This hq has nothing to transcribe a recording with: when this falls, [text] is all there will be.
  bool noFallback = false;

  /// The service listened to the end and heard no words.
  bool silent = false;

  /// The service listened to [wordless] of sound and heard no new word in it. Counted in sound that hq confirmed, and not by
  /// the clock: a slow link, or none, only means that the words are late. Every connection counts from its start.
  bool get idle => _link != null && !_ending && _received - _wordsAt >= wordless.inSeconds * _bytesPerSecond;

  LiveLink? _link;
  StreamSubscription<dynamic>? _events;
  final _sound = <Uint8List>[];
  int _bytes = 0;
  final _result = Completer<String?>();
  bool _ending = false;
  bool _once = false;
  bool _confirms = false; // this hq says when it receives
  int _opens = 0, _misses = 0;
  int _opensAtEnd = 0;
  int _burst = 0; // the sound this connection gets at once, and not as it is spoken
  DictationReason? _said; // what hq said before it closed this connection
  int _received = 0; // how much of the sound hq has, on this connection
  int _wordsAt = 0; // how much there was when the last new word came, or when this connection opened
  String _last = ''; // the text as this connection last sent it
  Timer? _timer;
  Timer? _lost;

  Future<void> _open() async {
    final LiveLink link;
    try {
      link = await _connect();
    } on LiveRefused catch (e) {
      return _fell(e.reason, true);
    } catch (_) {
      _misses++;
      return _fell();
    }
    if (_result.isCompleted) return link.close();
    _link = link;
    _opens++;
    _misses = 0;
    _received = 0;
    _wordsAt = _bytes;
    _burst = _bytes;
    _last = '';
    _events = link.events.listen(_heard, onError: (_) => _fell(), onDone: _fell);
    _sound.forEach(link.send);
    if (_ending) _end();
  }

  void add(Uint8List pcm) {
    if (_result.isCompleted || _ending) return;
    _sound.add(pcm);
    _bytes += pcm.length;
    final link = _link;
    if (link == null) return;
    link.send(pcm);
    if (_confirms) _lost ??= Timer(lost, _fell);
  }

  /// Sends a kept recording, all of it at once and on one connection; [finish] brings its text.
  void replay(Uint8List pcm) {
    _once = true;
    const slice = 32 * 1024;
    for (var at = 0; at < pcm.length; at += slice) {
      add(Uint8List.sublistView(pcm, at, at + slice < pcm.length ? at + slice : pcm.length));
    }
    _burst = _bytes;
  }

  /// The recording ended: the whole text, or null to take it from the recording.
  Future<String?> finish() {
    if (!_ending && !_result.isCompleted) {
      _ending = true;
      _misses = 0;
      _opensAtEnd = _opens > 0 ? _opens : 1;
      _lost?.cancel();
      if (_link != null) {
        _end();
      } else if (_opens > 0 && !noFallback) {
        _over(null);
      } else if (_timer?.isActive ?? false) {
        _timer!.cancel();
        _timer = Timer(pause(0), _open);
      }
    }
    return _result.future;
  }

  void cancel() => _over(null);

  void _end() {
    _link!.send(jsonEncode({'type': 'end'}));
    _arm();
  }

  void _arm() {
    _timer?.cancel();
    _timer = Timer(patience(_burst), () => _fell(DictationReason.noAnswer));
  }

  /// The connection is gone, or did not open. Another one, unless there never was one, the recording has a better way, or
  /// it was enough. [sure]: another one cannot help.
  void _fell([DictationReason reason = DictationReason.noConnection, bool sure = false]) {
    if (_result.isCompleted) return;
    _drop();
    why = _said ?? reason;
    _said = null;
    if (sure || _once || _opens == 0 || _opens >= maxOpens || (_ending && (!noFallback || _misses >= maxMisses || _opens > _opensAtEnd))) return _over(null);
    reconnecting = true;
    _timer = Timer(pause(_ending ? 0 : _opens - 1 + _misses), _open);
    notifyListeners();
  }

  void _drop() {
    _timer?.cancel();
    _lost?.cancel();
    _lost = null;
    unawaited(_events?.cancel());
    _events = null;
    _link?.close();
    _link = null;
  }

  void _heard(dynamic raw) {
    if (_result.isCompleted) return;
    _lost?.cancel();
    _lost = null;
    if (_ending) _arm();
    final Map<dynamic, dynamic> m;
    try {
      m = jsonDecode(raw as String) as Map;
    } catch (_) {
      return;
    }
    String word(String key) => m[key] is String ? (m[key] as String).trim() : '';
    if (m['type'] == 'no-fallback') {
      noFallback = true;
    } else if (m['type'] == 'received') {
      _confirms = true;
      _received += _receivedEvery;
    } else if (m['type'] == 'text') {
      final (sure, maybe) = (word('settled'), word('interim'));
      final now = '$sure $maybe'.trim();
      final isNew = now != _last;
      if (isNew) _wordsAt = _bytes;
      _last = now;
      if (reconnecting && sure.length + maybe.length < settled.length + interim.length) return;
      reconnecting = false;
      settled = sure;
      interim = maybe;
      if (isNew) heardTo = _opens == 1 && !_once && !_ending && _confirms ? _received ~/ _bytesPerSecond : null;
      notifyListeners();
    } else if (m['type'] == 'failed') {
      _said = switch (m['why']) {
        'refused' => DictationReason.refused,
        'timeout' => DictationReason.noAnswer,
        _ => DictationReason.service,
      };
      // While he records the service may be back in a moment; a refusal is not asked again. A service that went quiet
      // gets the sound once more after the end too: a new connection usually answers.
      _fell(_said!, _said == DictationReason.refused || (_ending && _said != DictationReason.noAnswer));
    } else if (m['type'] == 'done') {
      final whole = word('text');
      if (whole.isNotEmpty) {
        settled = whole;
        interim = '';
      }
      silent = _ending && text.isEmpty;
      // Nothing was heard: the recording has the last word on that.
      _over(whole.isEmpty || !_ending ? null : whole);
    }
  }

  void _over(String? result) {
    if (_result.isCompleted) return;
    _result.complete(result);
    failed = result == null;
    reconnecting = false;
    _drop();
    _sound.clear();
    notifyListeners();
  }
}
