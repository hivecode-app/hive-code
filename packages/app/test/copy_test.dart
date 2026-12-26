import 'dart:convert';
import 'dart:io';

import 'package:analyzer/dart/analysis/utilities.dart';
import 'package:analyzer/dart/ast/ast.dart';
import 'package:analyzer/dart/ast/visitor.dart';
import 'package:flutter_test/flutter_test.dart';

// Internal terms come from the one dictionary that hq and the tool descriptions read too (packages/shared/src/ui-terms.json).
final _terms = [
  for (final t in (jsonDecode(File('../shared/src/ui-terms.json').readAsStringSync()) as Map<String, dynamic>)['terms'] as List)
    for (final m in (t as Map<String, dynamic>)['match'] as List)
      (term: t['term'] as String, lang: (m as Map<String, dynamic>)['lang'] as String?, re: RegExp(m['re'] as String, caseSensitive: m['i'] != true, unicode: true)),
];
final _style = RegExp(r'!|—|את/ה');
final _placeholder = RegExp(r'\{[^{}]*\}');

/// The terms one text uses: a dictionary term, or a style rule (CONTRIBUTING.md, "Text in the app").
List<String> termsIn(String text, [String? lang]) {
  final plain = text.replaceAll(_placeholder, ' ');
  return {
    for (final t in _terms)
      if ((t.lang == null || lang == null || t.lang == lang) && t.re.hasMatch(plain)) t.term,
    if (_style.hasMatch(text)) 'style',
  }.toList();
}

List<String> copyViolations(Map<String, dynamic> catalogue, [String? lang]) => [
  for (final entry in catalogue.entries)
    if (!entry.key.startsWith('@') && entry.value is String && termsIn(entry.value as String, lang).isNotEmpty) '${entry.key}: ${termsIn(entry.value as String, lang).join(', ')}',
];

class _LiteralVisitor extends RecursiveAstVisitor<void> {
  final violations = <String>[];
  final hebrew = RegExp(r'[\u0590-\u05ff]');
  @override
  void visitSimpleStringLiteral(SimpleStringLiteral node) {
    if (hebrew.hasMatch(node.value)) violations.add(node.toSource());
  }

  @override
  void visitStringInterpolation(StringInterpolation node) {
    for (final piece in node.elements.whereType<InterpolationString>()) {
      if (hebrew.hasMatch(piece.value)) violations.add(piece.value);
    }
    super.visitStringInterpolation(node);
  }
}

void main() {
  test('both catalogues have the same keys, parameters and professional copy', () {
    final en = jsonDecode(File('lib/l10n/app_en.arb').readAsStringSync()) as Map<String, dynamic>;
    final he = jsonDecode(File('lib/l10n/app_he.arb').readAsStringSync()) as Map<String, dynamic>;
    Set<String> keys(Map<String, dynamic> m) => m.keys.where((k) => !k.startsWith('@')).toSet();
    expect(keys(en), keys(he));
    expect(copyViolations(en, 'en'), isEmpty);
    expect(copyViolations(he, 'he'), isEmpty);
    final args = RegExp(r'\{(\w+)\}'), choice = RegExp(r', (select|plural),'), text = RegExp(r'\w\{\w+\}');
    // "work{Working}" in a select is the text of a case, not a parameter.
    Set<String?> argsOf(String s) => args.allMatches(choice.hasMatch(s) ? s.replaceAll(text, '') : s).map((m) => m[1]).toSet();
    for (final k in keys(en)) {
      expect(argsOf(en[k] as String), argsOf(he[k] as String), reason: k);
    }
  });
  test('copy guard rejects each planted prohibited term', () {
    for (final term in ['משמרת', 'hq', 'lease', 'GO', 'hq-host', 'PR', 'CI', 'p1', 'deploy', 'פריסה', 'מוזג', 'worktree', 'handoff', 'sha', 'task-1234', '!', '—', 'את/ה']) {
      expect(copyViolations({'label': 'bad $term copy'}), hasLength(1), reason: term);
    }
    // A placeholder is not a term: "{p0}" is not p0, and "release" is not "lease".
    expect(copyViolations({'label': 'בתור · {p0} · release'}), isEmpty);
    expect(copyViolations({'label': 'passkey'}, 'en'), isEmpty);
    expect(copyViolations({'label': 'passkey'}, 'he'), hasLength(1));
  });
  test('application literals live in ARB across every application layer', () {
    for (final file in Directory('lib').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.dart') && !f.path.startsWith('lib/l10n/') && !f.path.endsWith('fake_backend.dart') && !f.path.endsWith('demo_map.dart'))) {
      final visitor = _LiteralVisitor();
      parseString(content: file.readAsStringSync()).unit.accept(visitor);
      expect(visitor.violations, isEmpty, reason: file.path);
    }
  });
  // The copy table is an internal product document (docs/product/), not part of the public repository.
  final copyTable = File('../../docs/product/copy-table.md');
  test('every approved now row in the copy table is present in both ARBs', skip: copyTable.existsSync() ? false : 'no docs/product/copy-table.md here', () {
    final en = jsonDecode(File('lib/l10n/app_en.arb').readAsStringSync()) as Map<String, dynamic>;
    final he = jsonDecode(File('lib/l10n/app_he.arb').readAsStringSync()) as Map<String, dynamic>;
    final lines = copyTable.readAsLinesSync();
    String plain(String s) => s.replaceAll('**', '').replaceAll('\u2060', '');
    for (final line in lines.where((l) => l.startsWith('| '))) {
      final cells = line.split('|').sublist(1, line.split('|').length - 1).map((s) => s.trim()).toList();
      if (cells.length != 5 || cells[0].startsWith('עברית:')) continue;
      final h = cells[1] == '(ללא שינוי)' ? cells[0] : cells[1];
      final e = cells[3] == '(ללא שינוי)' ? cells[2] : cells[3];
      if (h == 'אין' || e == 'אין') continue;
      expect(he.values.whereType<String>().map(plain), contains(plain(h)));
      expect(en.values.whereType<String>().map(plain), contains(plain(e)));
    }
  });
}
