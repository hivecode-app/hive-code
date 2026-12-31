// A document's Markdown, split into its sections. hq splits it by the same rules (packages/hq/src/artifact-doc.ts), so a
// section's name here is the name it knows for a note or a choice.
import '../chat/markdown.dart';

sealed class DocPart {}

class DocText extends DocPart {
  DocText(this.blocks);
  final List<MdBlock> blocks;
}

class DocImage extends DocPart {
  DocImage(this.alt, this.src);
  final String alt, src;

  /// An image from the network is never loaded by itself: it shows as a link.
  bool get remote => RegExp(r'^[a-z][a-z0-9+.-]*:', caseSensitive: false).hasMatch(src);
}

class DocSection {
  DocSection(this.name, this.heading, this.level);

  /// [heading], with a number when an earlier section has the same one.
  final String name, heading;
  final int level;
  final parts = <DocPart>[];
  List<String> options = const [];
}

class Doc {
  Doc(this.title, this.intro, this.sections);
  final String? title;

  /// What comes before the first section.
  final List<DocPart> intro;
  final List<DocSection> sections;
}

final _fence = RegExp(r'^\s*```');
final _heading = RegExp(r'^(#{1,4})\s+(\S.*)$');
final _choice = RegExp(r'^\[choice:(.+)\]$');
final _image = RegExp(r'^!\[([^\]]*)\]\(([^)\s]+)\)$');
final _item = RegExp(r'^[ \t]*([-*•]|\d+[.)])\s');
final _more = RegExp(r'^\s{2,}(?![-*•]\s|\d+[.)]\s|[|#>])\S');

List<String> _options(String raw) {
  final options = {for (final o in raw.split('|')) if (o.trim().isNotEmpty) o.trim()}.toList();
  return options.length >= 2 && options.length <= 4 ? options : const [];
}

Doc parseDoc(String src) {
  String? title;
  final intro = <DocPart>[], sections = <DocSection>[], seen = <String, int>{}, names = <String>{}, text = <String>[];
  List<DocPart> parts() => sections.isEmpty ? intro : sections.last.parts;
  void flush() {
    final blocks = parseMarkdown(text.join('\n'));
    if (blocks.isNotEmpty) parts().add(DocText(blocks));
    text.clear();
  }

  var code = false, first = true;
  for (final raw in src.replaceAll('\r\n', '\n').split('\n')) {
    final line = code ? raw : raw.trimRight();
    if (_fence.hasMatch(line)) {
      code = !code;
      text.add(line);
      continue;
    }
    final heading = code ? null : _heading.firstMatch(line);
    if (heading != null) {
      flush();
      final name = heading[2]!;
      if (first && heading[1] == '#') {
        title = name;
      } else {
        var n = seen[name] ?? 0;
        String own;
        do {
          own = ++n == 1 ? name : '$name ($n)';
        } while (!names.add(own));
        seen[name] = n;
        sections.add(DocSection(own, name, heading[1]!.length));
      }
      first = false;
      continue;
    }
    if (!code && line.trim().isNotEmpty) first = false;
    final choice = code || sections.isEmpty || sections.last.options.isNotEmpty ? null : _choice.firstMatch(line);
    if (choice != null) {
      final options = _options(choice[1]!);
      if (options.isNotEmpty) {
        sections.last.options = options;
        continue;
      }
    }
    final image = code ? null : _image.firstMatch(line);
    if (image != null) {
      flush();
      parts().add(DocImage(image[1]!, image[2]!));
      continue;
    }
    // A list item that goes on in an indented line, as files wrapped at a width have it.
    if (!code && text.isNotEmpty && _item.hasMatch(text.last) && _more.hasMatch(line)) {
      text.last = '${text.last} ${line.trim()}';
      continue;
    }
    text.add(line);
  }
  flush();
  return Doc(title, intro, sections);
}
