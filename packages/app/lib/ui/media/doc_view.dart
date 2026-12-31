// How a document's text looks: one reading design for every document, whoever wrote it.
import 'dart:typed_data';

import 'package:flutter/material.dart';

import '../../l10n/app_localizations.dart';
import '../chat/markdown.dart';
import '../common.dart';
import '../kit/kit.dart';
import 'doc_parse.dart';

final _label = RegExp(r'^\*\*([^*]+):\*\*\s+(?=\S)');
final _url = RegExp(r'\]\([^)]{0,500}\)');

class DocParts extends StatelessWidget {
  const DocParts(this.parts, {super.key, required this.image});
  final List<DocPart> parts;
  final Future<Uint8List?> Function(String src) image;

  static final text = Kt.body.copyWith(fontSize: 17, height: 1.6);

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
    for (final part in parts)
      switch (part) {
        DocText(:final blocks) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [for (final b in blocks) _block(context, b)]),
        DocImage() => _DocImage(part, image: image),
      },
  ]);

  Widget _block(BuildContext context, MdBlock b) {
    final k = Kit.of(context), body = text.copyWith(color: k.text);
    return switch (b) {
      MdPara(:final text) => Padding(padding: const EdgeInsets.only(bottom: 14), child: docLine(context, text.split('\n').map((l) => l.trim()).join(' '), body)),
      MdHeading(:final text) => Padding(padding: const EdgeInsets.only(bottom: 8), child: docLine(context, text, body.copyWith(fontWeight: FontWeight.w600))),
      MdList(:final items) => Padding(
        padding: const EdgeInsets.only(bottom: 5),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: items.every((i) => i.depth == 0 && i.marker == '•' && _label.hasMatch(i.text))
            ? [for (final i in items) _labelled(context, i.text, body)]
            : [for (final i in items) _item(context, i, body, items.map((x) => x.marker.length).reduce((a, c) => a > c ? a : c))]),
      ),
      MdQuote(:final text) => Directionality(
        textDirection: paragraphDirection(text),
        child: Container(
          margin: const EdgeInsets.only(bottom: 14),
          padding: const EdgeInsetsDirectional.only(start: 14),
          decoration: BoxDecoration(border: BorderDirectional(start: BorderSide(color: k.muted, width: 3))),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [for (final l in text.split('\n')) docLine(context, l, body.copyWith(color: k.muted))]),
        ),
      ),
      MdCode(:final code, :final lang) => Padding(padding: const EdgeInsets.only(bottom: 18), child: CodeBlock(code: code, lang: lang)),
      MdTable() => _DocTable(b),
    };
  }

  Widget _item(BuildContext context, MdItem i, TextStyle body, int widest) {
    final k = Kit.of(context), dir = paragraphDirection(i.text), bullet = i.marker == '•', scale = MediaQuery.textScalerOf(context);
    return Directionality(
      textDirection: dir,
      child: Padding(
        padding: EdgeInsetsDirectional.only(start: 18.0 * i.depth, bottom: 9),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          SelectionContainer.disabled(
            child: SizedBox(
              width: bullet ? 18 : scale.scale(8 + 9.0 * widest),
              child: bullet
                  ? Padding(
                      padding: EdgeInsetsDirectional.only(start: 2, top: scale.scale(11)),
                      child: Align(alignment: AlignmentDirectional.topStart, child: Container(width: 5, height: 5, decoration: BoxDecoration(shape: BoxShape.circle, color: k.muted))),
                    )
                  : Text(i.marker, textDirection: dir, style: body.copyWith(color: k.muted)),
            ),
          ),
          Expanded(child: docLine(context, i.text, body)),
        ]),
      ),
    );
  }

  /// A list where every item opens with its name: the name on a line of its own, and no bullets.
  Widget _labelled(BuildContext context, String item, TextStyle body) {
    final m = _label.firstMatch(item)!;
    return Padding(
      padding: const EdgeInsets.only(bottom: 9),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        docLine(context, m[1]!, Kt.strong.copyWith(fontSize: 14, height: 1.4, color: Kit.of(context).muted)),
        docLine(context, item.substring(m.end), body),
      ]),
    );
  }
}

/// One line of the document, in its own direction.
Widget docLine(BuildContext context, String text, TextStyle style) {
  final dir = paragraphDirection(text);
  final link = TextStyle(decoration: TextDecoration.underline, decorationColor: Kit.of(context).muted);
  return Text.rich(TextSpan(children: Rich.spans(context, text, style, codeBox: true, isolate: dir == TextDirection.rtl, linkStyle: link, codeColor: Kit.of(context).tonal)), style: style, textDirection: dir, textAlign: TextAlign.start);
}

/// A table where there is room for one; on a phone, a block for each row.
class _DocTable extends StatelessWidget {
  const _DocTable(this.table);
  final MdTable table;

  static int _length(String cell) => cell.replaceAll(_url, '').length;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), line = BorderSide(color: k.line), scale = MediaQuery.textScalerOf(context).scale(1);
    final widest = [for (var c = 0; c < table.header.length; c++) [table.header, ...table.rows].map((r) => _length(r[c])).reduce((a, b) => a > b ? a : b)];
    return LayoutBuilder(builder: (context, box) {
      final fits = table.header.length * widest.reduce((a, b) => a > b ? a : b).clamp(0, 60) * scale * 3.9 <= box.maxWidth;
      return Directionality(
        textDirection: paragraphDirection(table.header.join(' ')),
        child: Padding(
          padding: const EdgeInsets.only(bottom: 18),
          child: fits || table.header.length == 1 || box.maxWidth / scale >= 620 && table.header.length <= 6
              ? Table(
                  columnWidths: {for (final (c, n) in widest.indexed) c: FlexColumnWidth(n.clamp(8, 48).toDouble())},
                  border: TableBorder(horizontalInside: line, bottom: line),
                  children: [
                    TableRow(children: [for (final h in table.header) _cell(context, h, Kt.strong.copyWith(fontSize: 14, color: k.muted))]),
                    for (final row in table.rows) TableRow(children: [for (final c in row) _cell(context, c, Kt.body.copyWith(height: 1.5, color: k.text))]),
                  ],
                )
              : DecoratedBox(
                  decoration: BoxDecoration(border: Border(top: line)),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    for (final row in table.rows)
                      Container(
                        padding: const EdgeInsets.symmetric(vertical: 13),
                        decoration: BoxDecoration(border: Border(bottom: line)),
                        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                          if (row.first.isNotEmpty) docLine(context, row.first, DocParts.text.copyWith(fontWeight: FontWeight.w600, color: k.text)),
                          for (var c = 1; c < row.length; c++)
                            if (row[c].isNotEmpty) ...[
                              if (table.header[c].isNotEmpty)
                                Padding(padding: const EdgeInsets.only(top: 7), child: docLine(context, table.header[c], Kt.sub.copyWith(height: 1.4, color: k.muted))),
                              docLine(context, row[c], Kt.body.copyWith(fontSize: 16, height: 1.55, color: k.text)),
                            ],
                        ]),
                      ),
                  ]),
                ),
        ),
      );
    });
  }

  Widget _cell(BuildContext context, String text, TextStyle style) =>
      Padding(padding: const EdgeInsetsDirectional.fromSTEB(0, 10, 14, 10), child: docLine(context, text, style));
}

class _DocImage extends StatelessWidget {
  const _DocImage(this.part, {required this.image});
  final DocImage part;
  final Future<Uint8List?> Function(String src) image;

  void _zoom(BuildContext context, Uint8List bytes) => showDialog<void>(
    context: context,
    barrierColor: Colors.black,
    useSafeArea: false,
    builder: (context) => Stack(fit: StackFit.expand, children: [
      GestureDetector(
        onTap: () => Navigator.pop(context),
        child: InteractiveViewer(maxScale: 6, child: Center(child: Image.memory(bytes, semanticLabel: part.alt))),
      ),
      SafeArea(
        child: Align(
          alignment: Alignment.bottomCenter,
          child: Padding(padding: const EdgeInsets.all(12), child: KitButton(AppLocalizations.of(context).close, icon: 'close', onTap: () => Navigator.pop(context))),
        ),
      ),
    ]),
  );

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), l = AppLocalizations.of(context), quiet = Kt.sub.copyWith(color: k.muted);
    if (part.remote) {
      final name = part.alt.isEmpty ? part.src : part.alt;
      return Padding(padding: const EdgeInsets.only(bottom: 14), child: docLine(context, '[$name](${part.src})', DocParts.text.copyWith(color: k.text)));
    }
    return Padding(
      padding: const EdgeInsets.only(top: 4, bottom: 18),
      child: FutureBuilder<Uint8List?>(
        future: image(part.src),
        builder: (context, snap) {
          final bytes = snap.data;
          final missing = Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(12)),
            child: Row(children: [Ic('image', size: 20, color: k.muted), const SizedBox(width: 10), Expanded(child: Text(l.docNoImage, style: quiet))]),
          );
          return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            if (snap.connectionState != ConnectionState.done)
              Container(height: 180, decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(12)))
            else if (bytes == null)
              missing
            else
              Semantics(
                button: true,
                label: l.docEnlarge,
                child: GestureDetector(
                  onTap: () => _zoom(context, bytes),
                  child: Container(
                    foregroundDecoration: BoxDecoration(borderRadius: BorderRadius.circular(12), border: Border.all(color: k.line)),
                    child: ClipRRect(
                      borderRadius: BorderRadius.circular(12),
                      child: Image.memory(bytes, fit: BoxFit.fitWidth, gaplessPlayback: true, semanticLabel: part.alt, errorBuilder: (_, _, _) => missing),
                    ),
                  ),
                ),
              ),
            if (part.alt.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 6), child: docLine(context, part.alt, quiet)),
          ]);
        },
      ),
    );
  }
}
