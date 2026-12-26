// Live dictation: the words come back while he speaks. The sound goes to hq as it is recorded
// (WS <hq>/api/dictate/live with this device's token) and hq passes it on; the protocol is in
// packages/hq/src/dictate-live.ts.
//
// An addition to the recording, never instead of it: the recording is kept whole as always, and anything
// that goes wrong here (switched off, no connection, cut in the middle, no answer) only means that its text
// comes from the recording, and there is no error of its own. A connection that falls after it was open is opened again
// and gets the sound from its start, so no word is lost between the two; the words shown stay until it caught up. When he
// taps "try again" on a kept recording, it goes out on a connection of its own ([LiveDictation.replay]), once per tap.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import 'backend_select.dart';

/// An open connection to hq. The tests bring their own.
class LiveLink {
  const LiveLink({required this.events, required this.send, required this.close});
  final Stream<dynamic> events;
  final void Function(Object frame) send;
  final void Function() close;
}

const _connectTimeout = Duration(seconds: 5);

/// To the hq this device is signed in to. Throws when there is none, or when hq refuses (switched off: 503).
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
  } catch (_) {
    close();
    rethrow;
  }
  return LiveLink(events: ws.stream, send: ws.sink.add, close: close);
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
  static const maxMisses = 3;

  /// Before another connection, longer each time. More than the 1.5 s hq waits to learn that the service refused (dictate-live.ts `codeMs`).
  static Duration pause(int tries) => Duration(seconds: tries < 4 ? 2 << tries : 16);

  /// After the end of the sound, nothing heard for this long: the connection is gone. Longer than hq waits for the
  /// service (8 s, and 2 s for each minute of sound); on a slow link hq says meanwhile that it is receiving.
  static Duration patience(int bytes) => Duration(seconds: 15 + bytes ~/ (_bytesPerSecond * 30));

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
  int _received = 0; // how much of the sound hq has, on this connection
  int _wordsAt = 0; // how much there was when the last new word came, or when this connection opened
  String _last = ''; // the text as this connection last sent it
  Timer? _timer;
  Timer? _lost;

  Future<void> _open() async {
    final LiveLink link;
    try {
      link = await _connect();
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
  }

  /// The recording ended: the whole text, or null to take it from the recording.
  Future<String?> finish() {
    if (!_ending && !_result.isCompleted) {
      _ending = true;
      _misses = 0;
      _lost?.cancel();
      if (_link != null) {
        _end();
      } else if (_opens > 0 && !noFallback) {
        _over(null);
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
    _timer = Timer(patience(_bytes), _fell);
  }

  /// The connection is gone, or did not open. Another one, unless there never was one, the recording has a better way, or
  /// it was enough.
  void _fell() {
    if (_result.isCompleted) return;
    _drop();
    if (_once || _opens == 0 || _opens >= maxOpens || (_ending && (!noFallback || _misses >= maxMisses))) return _over(null);
    reconnecting = true;
    _timer = Timer(pause(_opens - 1 + _misses), _open);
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
      if (now != _last) _wordsAt = _bytes;
      _last = now;
      if (reconnecting && sure.length + maybe.length < settled.length + interim.length) return;
      reconnecting = false;
      settled = sure;
      interim = maybe;
      notifyListeners();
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
