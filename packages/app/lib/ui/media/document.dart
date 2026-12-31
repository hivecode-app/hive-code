// A document a worker sent: read it, write or record on a section, and choose where the document asks. The worker sends
// only the text (Markdown); how it looks is here and in doc_view.dart. HTML never runs in it.
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter/services.dart';
import 'package:share_plus/share_plus.dart';

import '../../data/backend.dart';
import '../../data/manager_talk.dart';
import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../common.dart';
import '../kit/kit.dart';
import '../selection.dart';
import 'artifact.dart';
import 'dismiss.dart';
import 'doc_parse.dart';
import 'doc_view.dart';

/// The screen that shows what a worker sent with `show`: a document, or a page of its own.
Widget artifactScreen(Map<String, dynamic> info, {int? version}) {
  final id = info['id'] as String;
  version ??= info['latest'] as int;
  return info['kind'] == 'doc' ? DocumentScreen(id: id, version: version, initialInfo: info) : ArtifactScreen(id: id, version: version, initialInfo: info);
}

class DocumentCard extends StatelessWidget {
  const DocumentCard({super.key, required this.info, required this.at});
  final Map<String, dynamic> info;
  final DateTime at;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), l = AppLocalizations.of(context), choices = info['choices'] as int? ?? 0;
    final version = info['latest'] as int, note = (info['versions'] as List? ?? []).cast<Map>().where((v) => v['version'] == version).firstOrNull?['note'] as String? ?? '';
    return Align(
      alignment: AlignmentDirectional.centerStart,
      child: Container(
        margin: const EdgeInsets.symmetric(horizontal: 16, vertical: 5),
        constraints: const BoxConstraints(maxWidth: 420),
        decoration: BoxDecoration(color: k.surface, borderRadius: BorderRadius.circular(18), border: Border.all(color: k.line)),
        child: KitTap(
          radius: 18,
          onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => artifactScreen(info))),
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Row(children: [
              const KitMark('description'),
              const SizedBox(width: 12),
              Expanded(
                child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(isolateLtr(info['title'] as String), style: Kt.strong.copyWith(fontSize: 16, color: k.text)),
                  if (note.isNotEmpty) Text(isolateLtr(note), style: Kt.sub.copyWith(color: k.text)),
                  Text(
                    kitLine([l.docMeta(info['minutes'] as int? ?? 1), if (choices > 0) l.docChoices(choices), if (version > 1) l.mediaVersion('$version'), hm(at)]),
                    style: Kt.sub.copyWith(color: k.muted),
                  ),
                ]),
              ),
            ]),
          ),
        ),
      ),
    );
  }
}

class DocumentScreen extends StatefulWidget {
  const DocumentScreen({super.key, required this.id, required this.version, this.initialInfo});
  final String id;
  final int version;
  final Map<String, dynamic>? initialInfo;
  @override
  State<DocumentScreen> createState() => _DocumentScreenState();
}

class _DocumentScreenState extends State<DocumentScreen> {
  final _scroll = ScrollController(), _text = TextEditingController(), _here = ValueNotifier(0), _viewport = GlobalKey();
  final _talk = ManagerTalk.instance;
  final _images = <String, Future<Uint8List?>>{};
  Backend? _backend;
  Map<String, dynamic>? _info;
  late int _version = widget.version;
  String _source = '';
  Doc? _doc;
  List<GlobalKey> _keys = const [];
  /// [_known]: what hq is known to have. After a mark that failed even that is a guess ([_unsure]), until a load.
  Map<String, ({String choice, String? sent})> _choices = {}, _known = {};
  bool _unsure = false;
  List<Map<String, dynamic>> _notes = const [];
  bool _failed = false, _writing = false, _recording = false, _sending = false;

  /// The section he writes on; null with [_writing] is the whole document.
  int? _on;
  ({String icon, String text})? _toast;

  /// Marks are saved one after the other, and what the server has is taken only when none is on its way.
  Future<bool> _saved = Future.value(true);
  int _saving = 0, _marks = 0, _request = 0;

  @override
  void initState() {
    super.initState();
    _info = widget.initialInfo;
    _scroll.addListener(_look);
    _talk.addListener(_talked);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_backend != null) return;
    _backend = StoreScope.read(context).backend;
    _backend!.artifactRevision.addListener(_refresh);
    _open(_version);
    unawaited(_loadInfo());
  }

  @override
  void dispose() {
    _backend?.artifactRevision.removeListener(_refresh);
    _talk.removeListener(_talked);
    if (_recording) scheduleMicrotask(_talk.cancel);
    _scroll.dispose();
    _text.dispose();
    _here.dispose();
    super.dispose();
  }

  void _refresh() {
    unawaited(_loadInfo());
    unawaited(_load(_version));
  }

  Future<void> _loadInfo() async {
    try {
      final info = await _backend!.artifact(widget.id);
      if (mounted && info != null) setState(() => _info = info);
    } catch (_) {} // the card's own details are shown meanwhile
  }

  void _open(int version) {
    setState(() {
      _version = version;
      _doc = null;
      _failed = false;
      _writing = false;
      _on = null;
      _images.clear();
    });
    _here.value = 0;
    unawaited(_load(version));
  }

  Future<void> _load(int version) async {
    final request = ++_request, marks = _marks;
    try {
      final got = await _backend!.document(widget.id, version);
      if (!mounted || request != _request || version != _version) return;
      setState(() {
        _failed = false;
        if (_doc == null || _source != got['markdown']) {
          _source = got['markdown'] as String;
          _doc = parseDoc(_source);
          _keys = [for (final _ in _doc!.sections) GlobalKey()];
        }
        _notes = (got['notes'] as List).cast<Map>().map((n) => n.cast<String, dynamic>()).toList();
        if (_saving == 0 && marks == _marks) {
          _choices = {for (final c in (got['choices'] as List).cast<Map>()) c['section'] as String: (choice: c['choice'] as String, sent: c['sent'] as String?)};
          _known = Map.of(_choices);
          _unsure = false;
        }
      });
    } catch (_) {
      if (mounted && request == _request && _doc == null) setState(() => _failed = true);
    }
  }

  void _say(String text, {String icon = 'check'}) => setState(() => _toast = (icon: icon, text: text));

  /// Who hears it: the worker, or whoever he talks with about its work.
  String get _to {
    final from = _info!['owner'] as String;
    return StoreScope.read(context).data?.talksThrough(from)?.id ?? from;
  }

  // ─── where he is ───

  void _look() {
    final view = _viewport.currentContext?.findRenderObject() as RenderBox?;
    if (view == null || !view.hasSize) return;
    var at = 0;
    for (final (i, key) in _keys.indexed) {
      final box = key.currentContext?.findRenderObject() as RenderBox?;
      if (box != null && box.localToGlobal(Offset.zero, ancestor: view).dy <= 90) at = i;
    }
    _here.value = at;
  }

  Future<void> _go(int section) async {
    final target = _keys[section].currentContext;
    if (target == null) return;
    await Scrollable.ensureVisible(target, duration: MediaQuery.disableAnimationsOf(context) || Motion.frozen ? Duration.zero : const Duration(milliseconds: 250), curve: Curves.easeOut);
    // The last sections cannot reach the top of the page.
    if (mounted) _here.value = section;
  }

  // ─── what he chooses ───

  List<DocSection> get _asking => [for (final s in _doc?.sections ?? const <DocSection>[]) if (s.options.isNotEmpty) s];
  ({String choice, String? sent})? _choiceOf(DocSection s) => switch (_choices[s.name]) { final c? when s.options.contains(c.choice) => c, _ => null };

  void _mark(DocSection s, String option) {
    if (_sending) return;
    final before = _choices[s.name], same = _choiceOf(s)?.choice == option;
    if (same && before!.sent == option) return; // the worker already has it: it can change, not go away
    HapticFeedback.selectionClick();
    final failed = AppLocalizations.of(context).docNotSaved, version = _version, to = same ? null : option;
    setState(() {
      _marks++;
      _saving++;
      final back = to ?? before?.sent; // a mark that is taken off leaves what the worker has
      back == null ? _choices.remove(s.name) : _choices[s.name] = (choice: back, sent: before?.sent);
    });
    _saved = _saved.then((before) async {
      final ok = (await _backend!.markDocument(widget.id, version, s.name, to)).ok;
      if (!mounted) return false;
      setState(() {
        _saving--;
        if (ok) {
          final sent = _known[s.name]?.sent, now = to ?? sent;
          now == null ? _known.remove(s.name) : _known[s.name] = (choice: now, sent: sent);
        } else {
          _unsure = true;
        }
        if (_saving == 0 && _unsure) _choices = Map.of(_known);
      });
      if (!ok) _say(failed, icon: 'error');
      if (_saving == 0) {
        _saved = Future.value(true); // whoever waits for this one still hears of its failure
        await _load(_version);
      }
      return before && ok;
    });
  }

  Future<void> _sendChoices() async {
    if (_sending) return;
    final l = AppLocalizations.of(context);
    setState(() => _sending = true);
    String shown() => '${[for (final s in _asking) _choiceOf(s)?.choice]}';
    var ok = await _saved && mounted;
    if (ok && _unsure) {
      final before = shown();
      await _load(_version);
      ok = mounted && !_unsure && shown() == before; // only what he sees goes out
    }
    if (ok) {
      final to = _to, id = _idFor('choices', '$to $_version ${shown()}');
      ok = (await _backend!.sendDocumentChoices(widget.id, _version, msgId: id, to: to)).ok;
      if (ok) _tries.remove('choices');
    }
    if (!mounted) return;
    setState(() {
      _sending = false;
      if (ok) {
        _choices = _choices.map((k, v) => MapEntry(k, (choice: v.choice, sent: v.choice)));
        _known = Map.of(_choices);
      }
    });
    _say(ok ? l.docChoicesSent : l.docChoicesNotSent, icon: ok ? 'check' : 'error');
    if (ok) unawaited(_load(_version));
  }

  // ─── what he writes and says ───

  void _write(int? section) => setState(() {
    _writing = true;
    _on = section;
  });

  void _stopWriting() => setState(() {
    _writing = false;
    _on = null;
  });

  void _tapSection(int i) {
    if (_recording || _sending) return;
    _on == i ? _stopWriting() : _write(i);
  }

  /// Trying the same thing again keeps its id, so hq keeps one message when only its answer was lost. Only the last
  /// thing tried: choices that changed and changed back are a new message.
  final _tries = <String, ({String what, String id})>{};
  String _idFor(String kind, String what) {
    final last = _tries[kind];
    return last?.what == what ? last!.id : (_tries[kind] = (what: what, id: StoreScope.read(context).newMessageId())).id;
  }

  Future<bool> _note(String text, {String? section, bool dictated = false}) async {
    final l = AppLocalizations.of(context);
    final kind = 'note $section', to = _to, version = _version, msgId = _idFor(kind, '$to $text');
    Future<CommandResult> send() => _backend!.noteOnDocument(widget.id, version, text, msgId: msgId, to: to, section: section, dictated: dictated);
    var sent = await send();
    // What he said moves to the conversation when it fails, under another id: once more before that.
    if (dictated && sent.transient) sent = await send();
    final ok = sent.ok;
    if (ok) _tries.remove(kind);
    if (ok && mounted) {
      _notes = [..._notes, {'id': msgId, 'section': section, 'text': text, 'dictated': dictated}];
      _stopWriting();
      _say(section == null ? l.docSent : l.docSentSection);
      unawaited(_load(_version));
    }
    return ok;
  }

  Future<void> _sendText() async {
    final text = _text.text.trim(), section = _on == null ? null : _doc!.sections[_on!].name;
    if (text.isEmpty || _sending) return;
    setState(() => _sending = true);
    final failed = AppLocalizations.of(context).docNotSent, ok = await _note(text, section: section);
    if (!mounted) return;
    setState(() => _sending = false);
    ok ? _text.clear() : _say(failed, icon: 'error');
  }

  void _record() {
    if (_talk.recording || _talk.phase == TalkPhase.sending) return _say(AppLocalizations.of(context).talkBusy, icon: 'error');
    final section = _on == null ? null : _doc!.sections[_on!].name;
    _recording = true;
    unawaited(_talk.start(StoreScope.read(context), _to, locked: true, deliver: (text) => mounted ? _note(text, section: section, dictated: true) : Future.value(false)));
  }

  void _talked() {
    if (!_recording || !mounted) return;
    final l = AppLocalizations.of(context), phase = _talk.phase;
    setState(() => _recording = _talk.recording || phase == TalkPhase.sending);
    if (_recording || phase == TalkPhase.off) return;
    switch (phase) {
      case TalkPhase.nothing: _say(l.noSpeechDetected, icon: 'mic_off');
      case TalkPhase.failed: _say(_talk.problem, icon: 'error');
      case TalkPhase.kept: _say(l.talkKept, icon: 'error');
      default:
    }
    scheduleMicrotask(_talk.hide);
  }

  // ─── the sheets ───

  void _contents() {
    final l = AppLocalizations.of(context);
    unawaited(showKitSheet<int>(context, title: l.docContents, children: [
      const SizedBox(height: 6),
      Builder(builder: (sheet) => _toc(sheet, (i) => Navigator.pop(sheet, i))),
    ]).then((i) => i == null || !mounted ? null : _go(i)));
  }

  Widget _toc(BuildContext context, ValueChanged<int> onGo) {
    final k = Kit.of(context), l = AppLocalizations.of(context), sections = _doc!.sections;
    final top = sections.map((s) => s.level).fold(4, (a, b) => a < b ? a : b);
    return ValueListenableBuilder(
      valueListenable: _here,
      builder: (context, here, _) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        for (final (i, s) in sections.indexed)
          DecoratedBox(
            decoration: BoxDecoration(border: i == 0 ? null : Border(top: BorderSide(color: k.line))),
            child: KitTap(
              selected: i == here,
              onTap: () => onGo(i),
              child: Padding(
                padding: EdgeInsetsDirectional.only(start: 14.0 * (s.level - top), top: 10, bottom: 10),
                child: Row(children: [
                  Expanded(child: Rich(s.heading, links: false, style: (i == here ? Kt.strong : Kt.body).copyWith(fontSize: 16, height: 1.35, color: k.text))),
                  if (_choiceOf(s)?.choice ?? (_notes.any((n) => n['section'] == s.name) ? l.docHasNote : null) case final said?)
                    Padding(padding: const EdgeInsetsDirectional.only(start: 10), child: Text(said, style: Kt.sub.copyWith(color: k.muted))),
                ]),
              ),
            ),
          ),
      ]),
    );
  }

  Future<void> _more() async {
    final l = AppLocalizations.of(context), versions = (_info?['versions'] as List? ?? const []).cast<Map>();
    Widget row(BuildContext sheet, String key, String icon, String title, [String? sub]) =>
        KitRow(leading: KitMark(icon), title: title, sub: sub, chevron: false, onTap: () => Navigator.pop(sheet, key));
    final did = await showKitSheet<String>(context, title: l.docDocument, children: [
      Builder(
        builder: (sheet) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          if (versions.length > 1) row(sheet, 'versions', 'history', l.docVersions, l.mediaVersion('$_version')),
          row(sheet, 'copy', 'content_copy', l.docCopy),
          row(sheet, 'share', 'share', l.docShare),
        ]),
      ),
    ]);
    if (!mounted) return;
    switch (did) {
      case 'versions': await _versions(versions);
      case 'copy':
        await Clipboard.setData(ClipboardData(text: _source));
        if (mounted) _say(l.docCopied);
      case 'share':
        final box = context.findRenderObject() as RenderBox?;
        try {
          final r = await SharePlus.instance.share(ShareParams(text: _source, subject: _title, sharePositionOrigin: box == null ? null : box.localToGlobal(Offset.zero) & box.size));
          if (mounted && r.status == ShareResultStatus.unavailable) _say(l.mediaActionFailed, icon: 'error');
        } catch (_) {
          if (mounted) _say(l.mediaActionFailed, icon: 'error');
        }
    }
  }

  Future<void> _versions(List<Map> versions) async {
    final l = AppLocalizations.of(context);
    final version = await showKitSheet<int>(context, title: l.docVersions, children: [
      Builder(
        builder: (sheet) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          for (final v in versions)
            KitChoiceRow(
              title: kitLine([l.mediaVersion('${v['version']}'), _date(v)]),
              sub: (v['note'] as String? ?? '').isEmpty ? null : v['note'] as String,
              on: v['version'] == _version,
              onTap: () => Navigator.pop(sheet, v['version'] as int),
            ),
        ]),
      ),
    ]);
    if (mounted && version != null && version != _version) _open(version);
  }

  // ─── the page ───

  Map? get _current => (_info?['versions'] as List? ?? const []).cast<Map>().where((v) => v['version'] == _version).firstOrNull;
  String get _title => _doc?.title ?? _current?['title'] as String? ?? _info?['title'] as String? ?? '';
  static String? _date(Map? v) => switch (v?['created_at']) { final int at => dm(DateTime.fromMillisecondsSinceEpoch(at)), _ => null };

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), l = AppLocalizations.of(context), doc = _doc, toast = _toast;
    final side = doc != null && doc.sections.length > 1 && MediaQuery.sizeOf(context).width >= 900;
    return PopScope(
      canPop: _talk.phase == TalkPhase.sending || !_writing && !_recording,
      onPopInvokedWithResult: (did, _) {
        if (did) return;
        _recording ? _talk.cancel() : _stopWriting();
      },
      child: DismissMedia(
        child: Scaffold(
          backgroundColor: k.surface,
          body: SafeArea(
            bottom: false,
            child: Column(children: [
              Expanded(
                child: Stack(key: _viewport, fit: StackFit.expand, children: [
                  if (doc == null)
                    _waiting(context)
                  else
                    Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                      if (side)
                        Container(
                          width: 300,
                          decoration: BoxDecoration(border: BorderDirectional(end: BorderSide(color: k.line))),
                          child: SingleChildScrollView(primary: false, padding: const EdgeInsets.all(20), child: _toc(context, _go)),
                        ),
                      Expanded(child: _page(context, doc, side)),
                    ]),
                  if (toast != null)
                    PositionedDirectional(
                      start: 16,
                      end: 16,
                      bottom: 10,
                      child: Center(
                        heightFactor: 1,
                        child: KitPassing(
                          key: ObjectKey(toast),
                          onGone: () => setState(() => _toast = null),
                          child: KitToast(icon: toast.icon, text: toast.text, onClose: () => setState(() => _toast = null)),
                        ),
                      ),
                    ),
                ]),
              ),
              Container(
                decoration: BoxDecoration(color: k.surface, border: Border(top: BorderSide(color: k.line))),
                child: SafeArea(
                  top: false,
                  child: Center(
                    heightFactor: 1,
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 760),
                      child: Padding(padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6), child: _writing ? _composer(context) : _bar(context, l, side)),
                    ),
                  ),
                ),
              ),
            ]),
          ),
        ),
      ),
    );
  }

  Widget _waiting(BuildContext context) {
    final k = Kit.of(context), l = AppLocalizations.of(context);
    return Center(
      child: _failed
          ? Column(mainAxisSize: MainAxisSize.min, spacing: 14, children: [Text(l.docFailed, style: Kt.body.copyWith(color: k.text)), KitButton(l.tryAgain, onTap: () => _open(_version))])
          : Semantics(label: l.kitLoading, child: CircularProgressIndicator(color: k.muted)),
    );
  }

  Widget _page(BuildContext context, Doc doc, bool side) {
    final k = Kit.of(context), l = AppLocalizations.of(context), store = StoreScope.of(context), from = _info?['owner'] as String?;
    Future<Uint8List?> image(String src) => _images.putIfAbsent(src, () => _backend!.documentImage(widget.id, _version, src).catchError((_) => null));
    const inset = EdgeInsets.symmetric(horizontal: 20);
    return CopySelectionArea(
      child: SingleChildScrollView(
        controller: _scroll,
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 720),
            child: Padding(
              padding: EdgeInsets.only(top: side ? 36 : 20, bottom: 40),
              child: SelectionLines(
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  Padding(padding: inset, child: Semantics(header: true, child: docLine(context, _title, Kt.h1.copyWith(fontSize: 28, color: k.text)))),
                  Padding(
                    padding: inset.copyWith(top: 8, bottom: 20),
                    child: Text(
                      kitLine([if (from != null) store.data?.who(from).name, _date(_current), if (_version > 1) l.mediaVersion('$_version'), if (_info?['minutes'] case final int m) l.docReading(m)]),
                      style: Kt.sub.copyWith(color: k.muted),
                    ),
                  ),
                  Padding(padding: inset, child: DocParts(doc.intro, image: image)),
                  for (final (i, s) in doc.sections.indexed) _section(context, i, s, image),
                  if (_notes.where((n) => n['section'] == null || !doc.sections.any((s) => s.name == n['section'])).toList() case final rest when rest.isNotEmpty)
                    Padding(padding: inset.copyWith(top: 18), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [for (final n in rest) _DocNote(n)])),
                ]),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _section(BuildContext context, int i, DocSection s, Future<Uint8List?> Function(String) image) {
    final k = Kit.of(context), l = AppLocalizations.of(context), chosen = _choiceOf(s)?.choice, big = s.level <= 2;
    return Padding(
      key: _keys[i],
      padding: EdgeInsets.only(top: big ? 18 : 0),
      child: Semantics(
        customSemanticsActions: {CustomSemanticsAction(label: l.docOn(s.heading)): () => _tapSection(i)},
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          excludeFromSemantics: true,
          onTap: () => _tapSection(i),
          child: Container(
            color: _writing && _on == i ? k.bg : null,
            padding: const EdgeInsets.fromLTRB(20, 14, 20, 2),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              Padding(
                padding: EdgeInsets.only(bottom: big ? 8 : 6),
                child: Semantics(header: true, child: docLine(context, s.heading, Kt.h2.copyWith(fontSize: big ? 21 : 18, color: k.text))),
              ),
              DocParts(s.parts, image: image),
              if (s.options.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 4, bottom: 14),
                  child: SelectionContainer.disabled(
                    child: Wrap(spacing: 8, runSpacing: 8, children: [
                      for (final o in s.options)
                        Semantics(
                          selected: o == chosen,
                          child: KitButton(o, kind: o == chosen ? KitButtonKind.ink : KitButtonKind.tonal, icon: o == chosen ? 'check' : null, onTap: _sending ? null : () => _mark(s, o)),
                        ),
                    ]),
                  ),
                ),
              for (final n in _notes)
                if (n['section'] == s.name) _DocNote(n),
            ]),
          ),
        ),
      ),
    );
  }

  // ─── the bottom, where the thumb is ───

  Widget _strip(BuildContext context, String text, String action, VoidCallback? onTap) => Padding(
    padding: const EdgeInsetsDirectional.only(start: 8, end: 4, bottom: 6),
    child: Row(children: [
      Expanded(child: Text(text, style: Kt.body.copyWith(color: Kit.of(context).text))),
      const SizedBox(width: 8),
      KitButton(action, kind: KitButtonKind.ink, onTap: onTap),
    ]),
  );

  Widget _bar(BuildContext context, AppLocalizations l, bool side) {
    final k = Kit.of(context), asking = _asking, marked = asking.where((s) => _choiceOf(s) != null).length;
    final latest = _info?['latest'] as int? ?? _version, sections = _doc?.sections ?? const <DocSection>[];
    return Column(mainAxisSize: MainAxisSize.min, children: [
      if (latest > _version) _strip(context, l.docNewer, l.docOpenNewer, () => _open(latest)),
      if (asking.any((s) => _choiceOf(s) != null && _choiceOf(s)!.sent != _choiceOf(s)!.choice)) _strip(context, l.docMarked(marked, asking.length), l.send, _sending ? null : _sendChoices),
      Row(spacing: 4, children: [
        _Round(backIcon(context), label: l.back, onTap: () => Navigator.maybePop(context)),
        Expanded(
          child: sections.length < 2 || side
              ? const SizedBox.shrink()
              : DecoratedBox(
                  decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(14)),
                  child: KitTap(
                    radius: 14,
                    button: true,
                    label: l.docContents,
                    onTap: _contents,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 14),
                      child: Row(spacing: 10, children: [
                        Ic('list', size: 22, color: k.muted),
                        Expanded(
                          child: ValueListenableBuilder(
                            valueListenable: _here,
                            builder: (context, here, _) => Rich(sections[here.clamp(0, sections.length - 1)].heading, maxLines: 1, style: Kt.strong.copyWith(color: k.text)),
                          ),
                        ),
                        Ic('expand_less', size: 22, color: k.muted),
                      ]),
                    ),
                  ),
                ),
        ),
        _Round('edit', label: l.docNoteAll, onTap: _doc == null ? null : () => _write(null)),
        _Round('more_vert', label: l.docActions, onTap: _doc == null ? null : _more),
      ]),
    ]);
  }

  Widget _composer(BuildContext context) {
    final k = Kit.of(context), l = AppLocalizations.of(context), on = _on;
    return Column(mainAxisSize: MainAxisSize.min, children: [
      Row(children: [
        const SizedBox(width: 8),
        Expanded(child: Rich(on == null ? l.docOnAll : l.docOn('**${_doc!.sections[on].heading.replaceAll('**', '')}**'), maxLines: 1, style: Kt.sub.copyWith(color: k.text))),
        if (!_recording) _Round('close', label: l.cancel, onTap: _stopWriting),
      ]),
      if (_recording)
        ListenableBuilder(
          listenable: _talk,
          builder: (context, _) => Row(spacing: 8, children: [
            _Round('close', label: l.talkDrop, onTap: _talk.recording ? _talk.cancel : null),
            Expanded(
              child: Container(
                constraints: const BoxConstraints(minHeight: kKitTouch),
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(14)),
                child: Row(spacing: 10, children: [
                  if (_talk.recording)
                    Container(width: 10, height: 10, decoration: BoxDecoration(shape: BoxShape.circle, color: _talk.ready ? k.red : k.muted))
                  else
                    SizedBox.square(dimension: 14, child: CircularProgressIndicator(strokeWidth: 2, color: k.muted)),
                  if (_talk.recording) Text('${_talk.seconds ~/ 60}:${(_talk.seconds % 60).toString().padLeft(2, '0')}', style: Kt.strong.copyWith(color: k.text, fontFeatures: const [FontFeature.tabularFigures()])),
                  Expanded(child: Semantics(liveRegion: true, child: Text(_talk.recording ? l.talkSpeak : l.talkSending, style: Kt.sub.copyWith(color: k.muted)))),
                ]),
              ),
            ),
            _Round('arrow_upward', label: l.send, ink: true, onTap: _talk.recording && _talk.ready ? _talk.send : null),
          ]),
        )
      else
        ListenableBuilder(
          listenable: _text,
          builder: (context, _) {
            final empty = _text.text.trim().isEmpty;
            return Row(crossAxisAlignment: CrossAxisAlignment.end, spacing: 8, children: [
              Expanded(child: KitField(controller: _text, hint: l.docSay, maxLines: 5)),
              _Round(empty ? 'mic' : 'arrow_upward', label: empty ? l.docRecord : l.send, ink: true, onTap: _sending ? null : (empty ? _record : _sendText)),
            ]);
          },
        ),
    ]);
  }
}

class _DocNote extends StatelessWidget {
  const _DocNote(this.note);
  final Map<String, dynamic> note;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), text = note['text'] as String;
    return Container(
      margin: const EdgeInsets.only(bottom: 14),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(14)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(spacing: 4, children: [
          Ic(note['dictated'] == true ? 'mic' : 'check', size: 16, color: k.muted),
          Expanded(child: Text(AppLocalizations.of(context).docNoteSent, style: Kt.small.copyWith(color: k.muted))),
        ]),
        Text(text, textDirection: firstStrongDirection(text), style: Kt.body.copyWith(height: 1.5, color: k.text)),
      ]),
    );
  }
}

class _Round extends StatelessWidget {
  const _Round(this.icon, {required this.label, required this.onTap, this.ink = false});
  final String icon, label;
  final VoidCallback? onTap;
  final bool ink;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Opacity(
      opacity: onTap == null ? .6 : 1,
      child: DecoratedBox(
        decoration: BoxDecoration(shape: BoxShape.circle, color: ink ? k.ink : null),
        child: KitTap(radius: 99, button: true, label: label, onTap: onTap, child: SizedBox.square(dimension: kKitTouch, child: Center(child: Ic(icon, size: 22, color: ink ? k.onInk : k.text)))),
      ),
    );
  }
}
