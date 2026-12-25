// Live dictation: the words come back while he speaks. The sound goes to hq as it is recorded
// (WS <hq>/api/dictate/live with this device's token) and hq passes it on; the protocol is in
// packages/hq/src/dictate-live.ts.
//
// An addition to the recording, never instead of it: the recording is kept whole as always, and anything
// that goes wrong here (switched off, no connection, cut in the middle, no answer) only means that its text
// comes from the recording. One try per dictation, and no error of its own. When he taps "try again" on a kept
// recording, it goes out on a connection of its own ([LiveDictation.replay]), once per tap.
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
  LiveDictation([Future<LiveLink> Function() connect = connectLive]) {
    unawaited(_open(connect));
  }

  /// After [finish], nothing heard for this long: the connection is gone.
  static const silence = Duration(seconds: 6);

  /// The same for a kept recording: hq says it is receiving, and then waits up to 34 s for the text of 13 minutes.
  static const replaySilence = Duration(seconds: 45);
  Duration _patience = silence;

  /// What will not change any more, and what still may.
  String settled = '';
  String interim = '';
  String get text => [settled, interim].where((t) => t.isNotEmpty).join(' ');

  /// It fell: the text comes from the recording. [text] stays as it was, to be shown until then.
  bool failed = false;

  /// This hq has nothing to transcribe a recording with: when this falls, [text] is all there will be.
  bool noFallback = false;

  /// The service listened to the end and heard no words.
  bool silent = false;

  LiveLink? _link;
  StreamSubscription<dynamic>? _events;
  final _waiting = <Uint8List>[];
  final _result = Completer<String?>();
  bool _ending = false;
  Timer? _timer;

  Future<void> _open(Future<LiveLink> Function() connect) async {
    final LiveLink link;
    try {
      link = await connect();
    } catch (_) {
      return _over(null);
    }
    if (_result.isCompleted) return link.close();
    _link = link;
    _events = link.events.listen(_heard, onError: (_) => _over(null), onDone: () => _over(null));
    for (final pcm in _waiting) {
      link.send(pcm);
    }
    _waiting.clear();
    if (_ending) _end();
  }

  void add(Uint8List pcm) {
    if (_result.isCompleted || _ending) return;
    final link = _link;
    link == null ? _waiting.add(pcm) : link.send(pcm);
  }

  /// Sends a kept recording, all of it at once; [finish] brings its text.
  void replay(Uint8List pcm) {
    _patience = replaySilence;
    const slice = 32 * 1024;
    for (var at = 0; at < pcm.length; at += slice) {
      add(Uint8List.sublistView(pcm, at, at + slice < pcm.length ? at + slice : pcm.length));
    }
  }

  /// The recording ended: the whole text, or null to take it from the recording.
  Future<String?> finish() {
    if (!_ending && !_result.isCompleted) {
      _ending = true;
      _arm();
      if (_link != null) _end();
    }
    return _result.future;
  }

  void cancel() => _over(null);

  void _end() => _link!.send(jsonEncode({'type': 'end'}));

  void _arm() {
    _timer?.cancel();
    _timer = Timer(_patience, () => _over(null));
  }

  void _heard(dynamic raw) {
    if (_result.isCompleted) return;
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
    } else if (m['type'] == 'text') {
      settled = word('settled');
      interim = word('interim');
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
    _timer?.cancel();
    _waiting.clear();
    unawaited(_events?.cancel());
    _link?.close();
    notifyListeners();
  }
}
