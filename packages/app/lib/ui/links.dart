// A tap on a link in a worker's text. It always answers: a page of ours opens in the app, a site in the browser,
// and what cannot open says so.
import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../data/store.dart';
import '../l10n/app_localizations.dart';
import '../native/native_glue.dart';
import '../native/open_url.dart';
import 'common.dart';
import 'kit/kit.dart';
import 'media/dismiss.dart';
import 'media/document.dart';
import 'workspace/manager_button.dart' show ComposerSpace;

/// What `show` gives a worker (packages/hq/src/artifacts.ts): `/artifact/<id>?version=<n>`, alone or after the app's
/// address, and the signed address of the page itself. The signature runs out within hours, so the app opens the page
/// by its id. Another file of the page (not index.html) is not a page of its own and stays with the browser.
({String id, int? version})? artifactOfLink(String url) {
  final u = Uri.tryParse(url);
  if (u == null || u.hasScheme && u.scheme != 'https' && u.scheme != 'http') return null;
  if (RegExp(r'^/artifact/(a-[0-9a-f]+)/?$').firstMatch(u.path) case final m?) return (id: m[1]!, version: int.tryParse(u.queryParameters['version'] ?? ''));
  if (RegExp(r'^/artifacts/(a-[0-9a-f]+)/v(\d+)/[^/]+/index\.html$').firstMatch(u.path) case final m?) return (id: m[1]!, version: int.parse(m[2]!));
  return null;
}

/// The recognizers of links are shared between screens (common.dart), so a link opens over whatever is in front.
Future<void> openLink(String url) async {
  if (artifactOfLink(url) case final page?) {
    kGlue?.navigatorKey.currentState?.push(MaterialPageRoute<void>(builder: (_) => LinkedPage(id: page.id, version: page.version)));
    return;
  }
  var opened = false;
  if (Uri.tryParse(url) case final u? when u.scheme == 'https') {
    try {
      opened = await openExternalUrl(u.toString());
    } catch (_) {} // said below
  }
  if (!opened) _sayNotOpened();
}

OverlayEntry? _said;

void _sayNotOpened() {
  final overlay = kGlue?.navigatorKey.currentState?.overlay;
  if (overlay == null) return;
  void clear() {
    _said?.remove();
    _said = null;
  }

  clear();
  overlay.insert(_said = OverlayEntry(
    builder: (context) => ValueListenableBuilder(
      valueListenable: ComposerSpace.height,
      builder: (context, composer, child) => PositionedDirectional(
        start: 16,
        end: 16,
        bottom: math.max(MediaQuery.viewInsetsOf(context).bottom, MediaQuery.paddingOf(context).bottom) + (composer > 0 ? composer + 10 : 84),
        child: child!,
      ),
      child: Center(
        heightFactor: 1,
        child: KitPassing(
          onGone: clear,
          child: Material(type: MaterialType.transparency, child: KitToast(icon: 'error', text: AppLocalizations.of(context).linkNotOpened, onClose: clear)),
        ),
      ),
    ),
  ));
}

/// A page known only by its link: what it is comes first, and then the same screen its card opens.
class LinkedPage extends StatefulWidget {
  const LinkedPage({super.key, required this.id, this.version});
  final String id;
  final int? version;
  @override
  State<LinkedPage> createState() => _LinkedPageState();
}

class _LinkedPageState extends State<LinkedPage> {
  Future<Map<String, dynamic>?>? _info;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _info ??= _load();
  }

  Future<Map<String, dynamic>?> _load() => StoreScope.read(context).backend.artifact(widget.id);

  @override
  Widget build(BuildContext context) => FutureBuilder(
    future: _info,
    builder: (context, got) {
      final info = got.data, waits = got.connectionState != ConnectionState.done;
      final has = info != null && (widget.version == null || (info['versions'] as List).any((v) => (v as Map)['version'] == widget.version));
      if (!waits && has) return artifactScreen(info, version: widget.version);
      final k = Kit.of(context), l = AppLocalizations.of(context);
      return DismissMedia(
        child: Scaffold(
          backgroundColor: k.surface,
          appBar: AppBar(backgroundColor: k.surface, leading: IconButton(tooltip: l.close, onPressed: () => Navigator.maybePop(context), icon: const Ic('close'))),
          body: Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: waits
                  ? Semantics(label: l.kitLoading, child: CircularProgressIndicator(color: k.muted))
                  : Column(mainAxisSize: MainAxisSize.min, spacing: 16, children: [
                      Text(got.hasError ? l.linkPageFailed : l.linkPageMissing, textAlign: TextAlign.center, style: Kt.body.copyWith(color: k.text)),
                      if (got.hasError) KitButton(l.tryAgain, onTap: () => setState(() { _info = _load(); })),
                    ]),
            ),
          ),
        ),
      );
    },
  );
}
