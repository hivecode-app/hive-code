import 'package:agent_company/l10n/ui_copy.dart';
// Dictation through dictate-server (the owner's Hebrew transcription service, ~/projects/dictate-server).
// API: POST <base>/transcribe, multipart `audio` (16 kHz mono 16-bit WAV) + `engine`,
// `Authorization: Bearer <token>` -> {"text", "ms", "engine"}. 401 on a bad token, 502 when the
// upstream model fails.
//
// Where the app reaches it:
//   1. DICTATE_URL (+ DICTATE_TOKEN) baked in at build time: straight to the service.
//   2. Otherwise through hq: POST <hq>/api/dictate/transcribe with this device's own token (#54).
//      hq checks it like on every route and forwards to dictate-server with its own credential, so no
//      dictate-server token ships inside the app and a device that is not paired gets 401.
// While he speaks, the text comes through live_dictation.dart when it is on; this is what it falls back to.
// The text lands in the composer for editing; nothing here sends a message.
//
// A recording is not lost to a failed transcription (DictationJobs): it is saved on the device
// before anything goes out, and goes in pieces of about a minute, each its own request. On a phone
// the upload is the slow part: 109 s of PCM once took over two minutes to leave the phone, past the
// single 45 s timeout this used to have, and the text came back to nobody. A piece that fails keeps
// the recording, and "לנסות שוב" sends only what was not transcribed yet. It is not kept for ever: after
// DictationJobs.maxTries failed taps, or DictationJobs.keepFor from the recording, it is deleted. He is told,
// unless its failure was already on his screen ([PendingDictation.told]).
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:record/record.dart';

import '../model/company_time.dart';

import 'auth_client.dart';
import 'backend_select.dart';
import 'dictation_files.dart';
import 'error_report.dart';
import 'live_dictation.dart';

const kDictateUrl = String.fromEnvironment('DICTATE_URL');
const kDictateToken = String.fromEnvironment('DICTATE_TOKEN');
const kDictateRate = 16000;
String get kMicFailed => UiCopy.copy.microphoneRecordingFailed;

/// A failure already worded for the owner. [fault]: ours or the service's, so it goes to hq
/// (error_report.dart); not so for one that is his to fix (a permission, a recording too short).
class DictationError implements Exception {
  const DictationError(String message, {this.fault = true}) : _message = message, _copy = null, reason = null; // ignore: prefer_initializing_formals
  const DictationError.localized(String Function() copy, {this.fault = true}) : _copy = copy, _message = null, reason = null; // ignore: prefer_initializing_formals
  DictationError.of(DictationReason this.reason, {bool? fault}) : _copy = null, _message = null, fault = fault ?? reason.fault;
  final String? _message;
  final String Function()? _copy;

  /// Why a recording was not transcribed: shown by the composer as a [DictationNotice].
  final DictationReason? reason;
  String get message => reason?.message ?? _copy?.call() ?? _message!;
  final bool fault;
  @override
  String toString() => message;
}

/// The microphone: raw 16 kHz mono PCM16 in, one buffer out.
abstract class Recorder {
  /// Starts recording. Throws [DictationError] when there is no permission or no microphone.
  /// [onAudio]: every chunk as it is recorded, beside the whole that [stop] returns.
  Future<void> start({void Function(Uint8List pcm)? onAudio});

  /// Stops and returns everything recorded since [start], or since the last [take].
  Future<Uint8List> stop();

  /// Everything recorded so far; the recording goes on.
  Uint8List take();

  Future<void> cancel();
}

/// The `record` plugin, streaming PCM so Android and the web behave the same.
class MicRecorder implements Recorder {
  AudioRecorder? _rec;
  StreamSubscription<Uint8List>? _sub;
  final _pcm = BytesBuilder(copy: false);
  bool _broken = false;

  @override
  Future<void> start({void Function(Uint8List pcm)? onAudio}) async {
    final rec = _rec ??= AudioRecorder();
    final bool allowed;
    try {
      allowed = await rec.hasPermission();
    } catch (_) {
      throw DictationError.localized(() => UiCopy.copy.microphoneRecordingFailed);
    }
    if (!allowed) throw DictationError.localized(() => UiCopy.copy.microphoneAccessOff, fault: false);
    await _sub?.cancel();
    _pcm.clear();
    _broken = false;
    try {
      final stream = await rec.startStream(const RecordConfig(encoder: AudioEncoder.pcm16bits, sampleRate: kDictateRate, numChannels: 1));
      _sub = stream.listen((pcm) {
        _pcm.add(pcm);
        onAudio?.call(pcm);
      }, onError: (_) => _broken = true);
    } catch (_) {
      throw DictationError.localized(() => UiCopy.copy.microphoneRecordingFailed);
    }
  }

  @override
  Future<Uint8List> stop() async {
    await _rec?.stop();
    await _sub?.cancel();
    _sub = null;
    final pcm = _pcm.takeBytes();
    // Half a dictation is worse than none: the owner would send it without noticing the gap.
    if (_broken) throw DictationError.localized(() => UiCopy.copy.microphoneRecordingFailed);
    return pcm;
  }

  @override
  Uint8List take() => _pcm.takeBytes();

  @override
  Future<void> cancel() async {
    await _rec?.cancel();
    await _sub?.cancel();
    _sub = null;
    _pcm.clear();
  }
}

/// Wraps raw PCM16 mono in a WAV header, the format dictate-server expects.
Uint8List wavFromPcm(Uint8List pcm, {int rate = kDictateRate}) {
  final h = ByteData(44);
  void tag(int at, String s) {
    for (var i = 0; i < 4; i++) {
      h.setUint8(at + i, s.codeUnitAt(i));
    }
  }

  tag(0, 'RIFF');
  h.setUint32(4, 36 + pcm.length, Endian.little);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  h.setUint32(16, 16, Endian.little); // fmt chunk size
  h.setUint16(20, 1, Endian.little); // PCM
  h.setUint16(22, 1, Endian.little); // mono
  h.setUint32(24, rate, Endian.little);
  h.setUint32(28, rate * 2, Endian.little); // byte rate
  h.setUint16(32, 2, Endian.little); // block align
  h.setUint16(34, 16, Endian.little); // bits per sample
  tag(36, 'data');
  h.setUint32(40, pcm.length, Endian.little);
  return (BytesBuilder(copy: false)
        ..add(h.buffer.asUint8List())
        ..add(pcm))
      .takeBytes();
}

class DictateClient {
  DictateClient({required this.baseUrl, required this.token, http.Client? client, this.engine = 'openai'})
      : _http = client ?? http.Client(),
        _session = null;

  /// Through hq with this device's own token. The saved session is read on every recording, so a
  /// device that signs in or out after the app started is picked up.
  DictateClient.viaHq(Future<Session?> Function() session, {http.Client? client, this.engine = 'openai'})
      : baseUrl = '',
        token = '',
        _http = client ?? http.Client(),
        _session = session;

  final String baseUrl;
  final String token;
  final String engine;
  final http.Client _http;
  final Future<Session?> Function()? _session;

  /// The configured service, or null when this build has no way to reach it.
  static DictateClient? configured() {
    if (kDictateUrl.isNotEmpty) return DictateClient(baseUrl: kDictateUrl, token: kDictateToken);
    // Through the hq this device is signed in to, whichever server that is (_target says so when none).
    return DictateClient.viaHq(savedSession);
  }

  /// Where to post and with which token: the build's service, or `<hq>/api/dictate` with the device token.
  Future<(String, String)> _target() async {
    final get = _session;
    if (get == null) return (baseUrl, token);
    final s = await get();
    if (s == null) throw DictationError.of(DictationReason.signedOut);
    final hq = s.baseUrl.endsWith('/') ? s.baseUrl.substring(0, s.baseUrl.length - 1) : s.baseUrl;
    return ('$hq/api/dictate', s.token);
  }

  /// No upload progress for this long: the connection is gone.
  static const stallTimeout = Duration(seconds: 20);

  /// From the last byte sent to the answer: dictate-server takes a few seconds for a minute of audio, and hq gives up on it
  /// after 30 s (dictate.ts `timeoutMs`). A browser does not say when the bytes left, so there it is also the upload.
  static const answerTimeout = Duration(seconds: kIsWeb ? 90 : 35);

  /// Sends the WAV and returns the Hebrew text. Throws [DictationError].
  Future<String> transcribe(Uint8List wav, {void Function(double sent)? onProgress}) async {
    final text = await transcribePart(wav, onProgress: onProgress);
    if (text.isEmpty) throw kNoSpeech;
    return text;
  }

  /// [transcribe] for one piece of a longer recording, where silence is '' and not an error.
  /// [onProgress]: the share of the WAV that has left the device, 0..1.
  Future<String> transcribePart(Uint8List wav, {void Function(double sent)? onProgress}) async {
    final (url, bearer) = await _target();
    final base = url.endsWith('/') ? url.substring(0, url.length - 1) : url;
    final uri = Uri.parse('$base/transcribe');
    final abort = Completer<void>();
    Timer? timer;
    var sentAll = false;
    void arm(Duration d) {
      timer?.cancel();
      timer = Timer(d, () {
        if (!abort.isCompleted) abort.complete();
      });
    }

    final http.Response r;
    try {
      final form = http.MultipartRequest('POST', uri)
        ..fields['engine'] = engine
        ..files.add(http.MultipartFile.fromBytes('audio', wav, filename: 'audio.wav'));
      final body = await form.finalize().toBytes();
      final req = _Upload(uri, body, abort.future, (sent) {
        onProgress?.call(body.isEmpty ? 1 : sent / body.length);
        sentAll = sent >= body.length;
        arm(sent < body.length ? stallTimeout : answerTimeout);
      })
        ..headers.addAll(form.headers)
        ..headers['authorization'] = 'Bearer $bearer';
      arm(stallTimeout);
      r = await http.Response.fromStream(await _http.send(req));
    } catch (_) {
      final late = abort.isCompleted && sentAll;
      if (!abort.isCompleted) abort.complete();
      throw DictationError.of(late ? DictationReason.noAnswer : DictationReason.noConnection);
    } finally {
      timer?.cancel();
    }
    if (r.statusCode == 401 && _session != null) throw DictationError.of(DictationReason.signedOut);
    if (r.statusCode == 401 || r.statusCode == 403) throw DictationError.of(DictationReason.refused);
    if (r.statusCode != 200) {
      throw DictationError.of(switch (_code(r)) {
        'no_dictate_server' => DictationReason.noService,
        'dictate_refused' => DictationReason.refused,
        'dictate_timeout' => DictationReason.noAnswer,
        _ => DictationReason.service,
      });
    }
    try {
      return ((jsonDecode(utf8.decode(r.bodyBytes)) as Map)['text'] as String? ?? '').trim();
    } catch (_) {
      throw DictationError.of(DictationReason.service);
    }
  }
}

/// hq's own word for what went wrong (dictate.ts NO_SERVICE, REFUSED, TIMED_OUT), not an error of dictate-server passed on.
Object? _code(http.Response r) {
  try {
    return (jsonDecode(utf8.decode(r.bodyBytes)) as Map)['code'];
  } catch (_) {
    return null;
  }
}

final kNoSpeech = DictationError.localized(() => UiCopy.copy.noSpeechDetected, fault: false);

/// The multipart body handed to the socket a slice at a time, so [_sent] tracks what has left the
/// device (the socket pulls the next slice only when it has room) and the stall timer sees a slow
/// upload that is still moving. The web client reads it all at once, so there it jumps to 100%.
class _Upload extends http.BaseRequest implements http.Abortable {
  _Upload(Uri url, this._body, this.abortTrigger, this._sent) : super('POST', url) {
    contentLength = _body.length;
  }

  final Uint8List _body;
  final void Function(int sent) _sent;
  @override
  final Future<void>? abortTrigger;

  static const _slice = 16 * 1024;

  @override
  http.ByteStream finalize() {
    super.finalize();
    return http.ByteStream(_slices());
  }

  Stream<List<int>> _slices() async* {
    for (var at = 0; at < _body.length; at += _slice) {
      final end = at + _slice < _body.length ? at + _slice : _body.length;
      yield Uint8List.sublistView(_body, at, end);
      _sent(end);
    }
    if (_body.isEmpty) _sent(0);
  }
}

/// About a minute a piece: each is its own request, which takes dictate-server a few seconds (hq waits 30 s for it), and a failure costs one piece, not the lot.
const kPieceSeconds = 60;

/// Cuts PCM16 mono into pieces of at most [seconds], each cut at the quietest 100 ms in the last
/// 10 s before the limit, so a cut rarely lands inside a word.
List<Uint8List> splitPcm(Uint8List pcm, {int seconds = kPieceSeconds, int rate = kDictateRate}) {
  final perSec = rate * 2;
  final frame = perSec ~/ 10;
  final max = seconds * perSec;
  final out = <Uint8List>[];
  final b = ByteData.sublistView(pcm);
  var from = 0;
  while (pcm.length - from > max) {
    var cut = from + max;
    var quietest = -1;
    final window = from + max - 10 * perSec;
    for (var at = window > from ? window : from; at + frame <= from + max; at += frame) {
      var sum = 0;
      for (var i = at; i < at + frame; i += 2) {
        sum += b.getInt16(i, Endian.little).abs();
      }
      if (quietest < 0 || sum < quietest) {
        quietest = sum;
        cut = (at + frame ~/ 2) & ~1; // on a sample, whatever the rate
      }
    }
    out.add(Uint8List.sublistView(pcm, from, cut));
    from = cut;
  }
  out.add(Uint8List.sublistView(pcm, from));
  return out;
}

/// A recording kept on the device until all of it is transcribed. [texts]: one per piece, null
/// while that piece is not done.
class PendingDictation {
  PendingDictation({required this.id, required this.identityId, required this.at, required this.seconds, required this.texts, this.pcm, this.heard = '', this.placed = '', this.heardTo = 0, this.offset = 0});
  final String id;
  final String identityId;
  final DateTime at;
  final int seconds;
  final List<String?> texts;

  /// Live text that waits for the field ([DictationJobs.take]): what there was when he stopped, or when it fell later.
  String heard;

  /// The part of the text that is already in the field, and may lack its end. The whole text takes its place.
  String placed;

  /// About how many seconds of it are in the field or in [heard]; null: not known.
  int? heardTo;

  /// Where it starts, in seconds, in a dictation so long that it was cut.
  final int offset;

  /// Why the last try failed; null before the first and while it runs.
  DictationReason? reason;

  /// How many times he tapped "try again" and it failed.
  int tries = 0;

  /// It had its one try of [DictationJobs.recover] before [DictationJobs.keepFor].
  bool recovered = false;

  /// Its failure was on his screen. It is not said again, unless he tries again: the recording waits for its end in silence.
  bool told = false;

  /// Left by an earlier run of the app, and not tried by itself since.
  bool get left => _loaded && !recovered;
  bool _loaded = false;

  /// It failed on something that he, or whoever runs the server, can set right: worth a try when the app opens or signs in again.
  bool get waits => reason == DictationReason.signedOut || reason == DictationReason.noService;

  Uint8List? pcm;

  /// What is written and deleted for it on the device, one after the other.
  Future<void> _disk = Future.value();

  /// Being saved: not a recording that failed yet.
  bool adding = false;

  /// It goes out because he asked again, whatever he dictated since.
  bool again = false;

  /// Its text goes out as a message by itself (manager_talk.dart), so no field takes it. Not saved: after the app was
  /// closed in the middle, it waits in the field.
  bool toSend = false;

  /// While the end of what he just dictated is on its way; done when it is in the field, or will not come.
  Future<void>? finishing;

  /// Every piece is text: it waits only for the composer of its chat to take it ([DictationJobs.take]).
  bool get done => texts.every((t) => t != null);

  /// Set while it goes out: which piece (from 0), and how much of it has left the device.
  bool running = false;
  int piece = 0;
  double sent = 0;
  DateTime? startedAt;

  /// Its live text while it goes out: the end of it is waited for first, and it stays on screen until the text is in.
  LiveDictation? live;

  int get pieces => texts.length;

  String toJson() => jsonEncode({
        'identity': identityId, 'at': at.millisecondsSinceEpoch, 'seconds': seconds, 'texts': texts,
        if (heard.isNotEmpty) 'heard': heard, if (placed.isNotEmpty) 'placed': placed, 'heard_to': ?heardTo, if (offset > 0) 'offset': offset,
        if (reason != null) 'reason': reason!.name, if (tries > 0) 'tries': tries, if (recovered) 'recovered': true, if (told) 'told': true,
      });

  static PendingDictation? fromJson(String id, String raw) {
    try {
      final m = jsonDecode(raw) as Map;
      final heard = m['heard'] as String? ?? '', placed = m['placed'] as String? ?? '';
      return PendingDictation(
        id: id,
        identityId: m['identity'] as String,
        at: DateTime.fromMillisecondsSinceEpoch(m['at'] as int),
        seconds: m['seconds'] as int,
        texts: [for (final t in m['texts'] as List) t as String?],
        heard: heard,
        placed: placed,
        heardTo: m['heard_to'] as int? ?? (heard.isEmpty && placed.isEmpty ? 0 : null),
        offset: m['offset'] as int? ?? 0,
      )
        ..reason = DictationReason.values.asNameMap()[m['reason']]
        ..tries = m['tries'] as int? ?? 0
        .._loaded = true
        ..recovered = m['recovered'] == true
        ..told = m['told'] == true;
    } catch (_) {
      return null;
    }
  }
}

/// One failure to tell him about.
class DictationNotice {
  DictationNotice(this.job, {required this.deleted}) : reason = job.reason ?? DictationReason.unknown;
  final PendingDictation job;
  final DictationReason reason;

  /// The recording is gone from the device: nothing to try again.
  final bool deleted;
}

/// Every recording not yet in a composer, here and on disk. The composer shows the ones of its chat:
/// progress while one runs, and [notices] when one failed, with "לנסות שוב" when that may help. A recording is deleted when the
/// composer of its own chat takes its text ([take]), so leaving the chat, switching chats or closing the app before then loses
/// nothing. One that cannot be transcribed is deleted after [maxTries] or [keepFor]; the words that did come stay.
class DictationJobs extends ChangeNotifier {
  DictationJobs(this.files);
  final DictationFiles files;
  final List<PendingDictation> pending = [];
  Future<void>? _loaded;
  Future<void>? _recovering;
  var _seq = 0;

  /// So many taps on "try again" that failed, and the recording is deleted.
  static const maxTries = 3;

  /// How long after it was recorded a failure deletes it. A recording older than that gets one more try by itself.
  static const keepFor = Duration(hours: 24);

  /// Failures no composer showed yet.
  final notices = <DictationNotice>[];

  bool _old(PendingDictation p) => CompanyTime.now().difference(p.at).abs() >= keepFor;

  /// Reads what an earlier run of the app left. Safe to call from every composer.
  Future<void> load() => _loaded ??= () async {
        try {
          for (final MapEntry(:key, :value) in (await files.list()).entries) {
            final p = PendingDictation.fromJson(key, value);
            if (p != null && !pending.any((q) => q.id == key)) pending.add(p);
          }
          await files.sweep((id) => pending.any((p) => p.id == id));
        } catch (_) {
          // No storage (tests, a broken directory): what this run records still waits in memory.
        }
        pending.sort((a, b) => a.at.compareTo(b.at));
        notifyListeners();
      }();

  List<PendingDictation> of(String identityId) => [for (final p in pending) if (p.identityId == identityId) p];

  /// The failed ones of this chat that he can still try again and was not told of.
  List<DictationNotice> kept(String identityId) => [
        for (final p in of(identityId))
          if (!p.told && !p.running && !p.adding && !p.done && !p.left && !_old(p) && (p.reason ?? DictationReason.unknown).again) DictationNotice(p, deleted: false),
      ];

  /// What to say on the screen of this chat: its own failures, and a recording of any chat that was deleted.
  List<DictationNotice> takeNotices(String identityId) {
    bool here(DictationNotice n) => n.deleted || n.job.identityId == identityId;
    final out = notices.where(here).toList();
    notices.removeWhere(here);
    return [for (final n in out) if (n.deleted || pending.contains(n.job)) n];
  }

  /// The failure of [p] was on his screen, or he went on without it.
  void told(PendingDictation p) {
    if (p.told) return;
    p.told = true;
    if (pending.contains(p)) unawaited(_save(p));
  }

  /// One try, by itself, for each recording that an earlier run of the app left, and for each that is past [keepFor].
  /// Called when a chat opens, and when the app opens or signs in ([opened]): then also for each that [PendingDictation.waits].
  Future<void> recover(DictateClient client, {LiveDictation Function()? live, bool opened = false}) =>
      _recovering ??= _recover(client, live, opened).whenComplete(() => _recovering = null);

  Future<void> _recover(DictateClient client, LiveDictation Function()? live, bool opened) async {
    await load();
    for (final p in [...pending]) {
      if (!pending.contains(p) || p.running || p.adding || p.done || !(p.left || _old(p) || (opened && p.waits))) continue;
      p.recovered = true;
      await _save(p); // before the try, so that a crash in it does not try for ever
      if (p.running || !pending.contains(p)) continue;
      try {
        await run(p, client, live: live?.call(), again: true, auto: true);
      } on DictationError catch (e) {
        if (!identical(e, kNoSpeech)) continue;
        p.reason = DictationReason.noText;
        _tell(p, deleted: true);
      }
    }
  }

  /// Keeps [pcm] before anything is sent. [live]: its text so far is for the field at once. [offset]: [PendingDictation.offset].
  Future<PendingDictation> add(String identityId, Uint8List pcm, {LiveDictation? live, int offset = 0, bool toSend = false}) async {
    final heard = live?.text ?? '';
    final now = CompanyTime.now();
    final p = PendingDictation(
      id: '${now.millisecondsSinceEpoch}-${_seq++}',
      identityId: identityId,
      at: now,
      seconds: pcm.length ~/ (kDictateRate * 2),
      texts: List.filled(splitPcm(pcm).length, null),
      pcm: pcm,
      heard: heard,
      heardTo: heard.isEmpty ? 0 : live?.heardTo,
      offset: offset,
    )
      ..adding = true
      ..toSend = toSend;
    pending.add(p);
    if (heard.isNotEmpty) notifyListeners();
    final meta = p.toJson();
    await _write(p, pcm: pcm);
    p.adding = false;
    if (p.toJson() != meta) await _save(p);
    notifyListeners();
    return p;
  }

  /// Words whose recording is gone: they wait for the field of their chat ([take]).
  void addText(String identityId, String text) {
    final now = CompanyTime.now();
    final p = PendingDictation(id: '${now.millisecondsSinceEpoch}-${_seq++}', identityId: identityId, at: now, seconds: 0, texts: [text]);
    pending.add(p);
    unawaited(_write(p));
    notifyListeners();
  }

  /// Transcribes the pieces not done yet; then the text waits for [take]. On a failure the words that did come are for the
  /// field, a [DictationNotice] says what is missing, and the [DictationError] is rethrown. [live]: when it brings the
  /// whole text there is nothing to send; otherwise the recording goes out as if it had not been.
  /// [again]: he tapped "try again", or [recover] does it ([auto]), and [live] is a new connection that gets the kept recording first.
  /// [idle]: the microphone turned off by itself, and when the service says too that nothing was said, that is the end of it.
  Future<void> run(PendingDictation p, DictateClient client, {LiveDictation? live, bool again = false, bool auto = false, bool idle = false}) async {
    if (p.running) throw StateError('already running');
    final over = Completer<void>();
    if (live != null && !again) p.finishing = over.future;
    p
      ..running = true
      ..again = again
      ..reason = null
      ..startedAt = CompanyTime.now()
      ..live = live
      ..sent = 0;
    notifyListeners();
    if (again && !auto) p.told = false;
    var doneTo = 0; // the seconds whose pieces are done
    Future<void> failed(DictationError e) {
      live?.cancel();
      return _failed(p, e, doneTo, tapped: again && !auto);
    }

    try {
      if (again && live != null) live.replay(await _audio(p));
      if (await live?.finish() case final text?) {
        p.texts
          ..fillRange(0, p.texts.length, '')
          ..[0] = text;
        return await _dropSound(p);
      }
      if (idle && live != null && live.silent) return await _drop(p);
      // Another try that fell earlier than the one before it has nothing to add to the field.
      if (live != null && live.text.length > p.placed.length && live.text.length > p.heard.length) {
        p
          ..heard = live.text
          ..heardTo = live.heardTo;
        await _save(p);
      }
      if (live != null && live.noFallback) {
        if (live.silent) await _noSpeech(p);
        final reason = live.why ?? DictationReason.service;
        throw DictationError.of(reason, fault: reason.fault && p.heard.isEmpty && p.placed.isEmpty);
      }
      final parts = splitPcm(await _audio(p));
      var bytes = 0;
      for (var i = 0; i < parts.length; i++) {
        bytes += parts[i].length;
        if (i < p.texts.length && p.texts[i] != null) {
          doneTo = bytes ~/ (kDictateRate * 2);
          continue;
        }
        p
          ..piece = i
          ..sent = 0;
        notifyListeners();
        final text = await client.transcribePart(wavFromPcm(parts[i]), onProgress: (s) {
          p.sent = s;
          notifyListeners();
        });
        p.texts[i] = text;
        doneTo = bytes ~/ (kDictateRate * 2);
        await _write(p);
      }
      if (p.texts.every((t) => t!.isEmpty) && p.heard.isNotEmpty) p.texts[0] = p.heard;
      if (p.texts.every((t) => t!.isEmpty)) await _noSpeech(p);
      await _dropSound(p);
    } on DictationError catch (e) {
      await failed(e);
      rethrow;
    } catch (_) {
      final e = DictationError.of(DictationReason.unknown);
      await failed(e);
      throw e;
    } finally {
      p
        ..running = false
        ..finishing = null
        ..live = null;
      notifyListeners();
      over.complete();
    }
  }

  /// It is all text: only the text waits for its chat, however long that takes.
  Future<void> _dropSound(PendingDictation p) async {
    p.pcm = null;
    await _inTurn(p, () async {
      if (!pending.contains(p)) return;
      await files.write(p.id, p.toJson()); // when this fails, the sound stays
      await files.write(p.id, p.toJson(), pcm: Uint8List(0));
    });
  }

  /// What did come goes into the field. The recording stays for another try, or is deleted when it had enough.
  Future<void> _failed(PendingDictation p, DictationError e, int doneTo, {required bool tapped}) async {
    if (!pending.contains(p) || p.done) return; // deleted on the way here
    final words = p.texts.takeWhile((t) => t != null).whereType<String>().where((t) => t.isNotEmpty).join(' ');
    if (words.length > p.heard.length && words.length > p.placed.length) {
      p
        ..heard = words
        ..heardTo = doneTo;
    } else if (p.heard.isEmpty && p.placed.isEmpty) {
      p.heardTo = doneTo;
    }
    p.reason = e.reason ?? DictationReason.unknown;
    if (tapped) p.tries++;
    final deleted = p.tries >= maxTries || _old(p);
    _tell(p, deleted: deleted);
    if (e.fault) reportShown('bar', e.message);
    await (deleted ? _delete(p) : _save(p));
  }

  /// The recording goes; words that no composer took yet wait for theirs.
  Future<void> _delete(PendingDictation p) async {
    if (p.heard.isEmpty) return _drop(p);
    p.texts
      ..fillRange(0, p.texts.length, '')
      ..[0] = p.heard;
    await _dropSound(p);
  }

  void _tell(PendingDictation p, {required bool deleted}) {
    notices.removeWhere((n) => identical(n.job, p));
    if (!p.told) notices.add(DictationNotice(p, deleted: deleted));
    notifyListeners();
  }

  /// Nothing to keep, unless an earlier try did hear words in it: then this answer is the wrong one.
  Future<Never> _noSpeech(PendingDictation p) async {
    if (p.placed.isNotEmpty || p.heard.isNotEmpty) {
      p.texts.fillRange(0, p.texts.length, null);
      await _save(p);
      throw DictationError.of(DictationReason.noText);
    }
    await _drop(p);
    throw kNoSpeech;
  }

  /// The sound of [p]. Gone from the device: there is nothing to keep either.
  Future<Uint8List> _audio(PendingDictation p) async {
    final pcm = p.pcm ??= await files.pcm(p.id);
    if (pcm != null) return pcm;
    p.reason = DictationReason.missing;
    _tell(p, deleted: true);
    await _delete(p);
    throw DictationError.of(DictationReason.missing);
  }

  /// What this chat's recordings have for the field, oldest first, each once. A finished one is deleted; one that brought
  /// only a part of its text stays. [instead]: the part that is already in the field, which this text replaces.
  /// What he said later waits for an earlier recording that is still being transcribed with nothing in the field yet.
  List<({String text, String instead})> take(String identityId) {
    final out = <({String text, String instead})>[];
    for (final p in of(identityId)) {
      if (p.toSend) continue;
      if (!p.again && p.placed.isEmpty && p.heard.isEmpty && (p.adding || (p.running && p.live?.failed != false))) break;
      if (p.done && !p.running) {
        out.add((text: _whole(p), instead: p.placed));
        unawaited(_drop(p));
      } else if (p.heard.isNotEmpty) {
        out.add((text: p.heard, instead: p.placed));
        p
          ..placed = p.heard
          ..heard = '';
        unawaited(_save(p));
      }
    }
    return out;
  }

  /// The text of a [PendingDictation.toSend] one that is [PendingDictation.done]; it is no longer kept here.
  String takeWhole(PendingDictation p) {
    unawaited(_drop(p));
    return _whole(p);
  }

  /// It will not be sent by itself after all: what there is of it is for the field.
  void toField(PendingDictation p) {
    p.toSend = false;
    notifyListeners();
  }

  static String _whole(PendingDictation p) => p.texts.whereType<String>().where((t) => t.isNotEmpty).join(' ');

  Future<void> _save(PendingDictation p) async {
    if (p.adding) return; // [add] saves it as it is by then
    await _write(p);
  }

  /// Saves it as it is when its turn comes. One that was dropped by then is not written again.
  Future<void> _write(PendingDictation p, {Uint8List? pcm}) => _inTurn(p, () async {
        if (pending.contains(p)) await files.write(p.id, p.toJson(), pcm: pcm);
      });

  Future<void> _inTurn(PendingDictation p, Future<void> Function() work) => p._disk = p._disk.then((_) async {
        try {
          await work();
        } catch (_) {
          // Not on disk, still in memory: a retry works until the app closes.
        }
      });

  Future<void> _drop(PendingDictation p) async {
    pending.remove(p);
    notifyListeners();
    await _inTurn(p, () => files.delete(p.id));
  }
}

/// What [whole] has after [part], an earlier version of its start that is no longer in the field as it was (sent, or
/// edited). A few words may differ, and the last word of [part] may have been cut. null: it does not start the same.
String? restOf(String whole, String part) {
  List<String> split(String t) => t.split(RegExp(r'\s+')).where((w) => w.isNotEmpty).toList();
  String plain(String w) => w.toLowerCase().replaceAll(RegExp(r'[^\p{L}\p{N}]', unicode: true), '');
  final all = split(whole), had = split(part);
  final a = [for (final w in all) plain(w)], h = [for (final w in had) plain(w)];
  if (h.isEmpty) return whole;
  if (a.length < h.length && [for (var j = 0; j < a.length; j++) a[j] == h[j]].every((s) => s)) return '';
  bool same(int i, int j) => i == h.length - 1 ? a[j].startsWith(h[i]) : a[j] == h[i];
  // How many words change to make [part] the first j words of [whole]; the j with the fewest is where it ends.
  var row = [for (var j = 0; j <= a.length; j++) j];
  for (var i = 0; i < h.length; i++) {
    final next = [i + 1];
    for (var j = 0; j < a.length; j++) {
      next.add([row[j] + (same(i, j) ? 0 : 1), row[j + 1] + 1, next[j] + 1].reduce((x, y) => x < y ? x : y));
    }
    row = next;
  }
  var end = 0;
  for (var j = 1; j < row.length; j++) {
    if (row[j] <= row[end]) end = j;
  }
  if (row[end] > h.length * 0.4) return null;
  // The last word was heard otherwise: the new one is not in what he has.
  if (a[end - 1] != h.last) end--;
  return all.sublist(end).join(' ');
}

/// What the composer's mic uses. Tests swap it.
class Dictation {
  Dictation({required this.recorder, required this.client, this.live, DictationJobs? jobs}) : jobs = jobs ?? DictationJobs(MemoryDictationFiles());
  final Recorder recorder;
  final DictateClient? client;

  /// Opens the live text of one dictation; null: this build has no hq to bring it.
  final LiveDictation Function()? live;
  final DictationJobs jobs;

  /// The one recording on the microphone: a second one would erase it.
  Object? _holder;
  bool hold(Object who) {
    if (_holder != null && !identical(_holder, who)) return false;
    _holder = who;
    return true;
  }

  void release(Object who) {
    if (identical(_holder, who)) _holder = null;
  }

  Future<void> recover({bool opened = false}) async {
    if (client case final c?) await jobs.recover(c, live: live, opened: opened);
  }

  static Dictation? _instance;
  static Dictation get instance => _instance ??= Dictation(recorder: MicRecorder(), client: DictateClient.configured(), live: kDictateUrl.isEmpty ? LiveDictation.new : null, jobs: DictationJobs(DictationFiles.device()));
  static set instance(Dictation d) => _instance = d;
}
