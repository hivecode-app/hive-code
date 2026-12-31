// The project colours: any two can be told apart in an 8px dot, the letter on a face reads, none looks like an error, and a
// project or team has one colour on every screen.
import 'dart:math' as math;

import 'package:agent_company/data/backend.dart';
import 'package:agent_company/data/hq_backend.dart' show mapSnapshot;
import 'package:agent_company/model/map_day.dart';
import 'package:agent_company/theme/tokens.dart';
import 'package:agent_company/ui/company_map/map_ink.dart' show contrast;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

/// OKLab distance ×100: the old palette's closest pair was 5.4.
double _apart(Color a, Color b) {
  List<double> lab(Color c) {
    double lin(double v) => v <= .04045 ? v / 12.92 : math.pow((v + .055) / 1.055, 2.4).toDouble();
    double root(double v) => math.pow(v, 1 / 3).toDouble();
    final r = lin(c.r), g = lin(c.g), b = lin(c.b);
    final l = root(.4122214708 * r + .5363325363 * g + .0514459929 * b);
    final m = root(.2119034982 * r + .6806995451 * g + .1073969566 * b);
    final s = root(.0883024619 * r + .2817188376 * g + .6299787005 * b);
    return [
      .2104542553 * l + .7936177850 * m - .0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + .4505937099 * s,
      .0259040371 * l + .7827717662 * m - .8086757660 * s,
    ];
  }

  final x = lab(a), y = lab(b);
  return 100 * math.sqrt([for (var i = 0; i < 3; i++) math.pow(x[i] - y[i], 2)].fold<double>(0, (sum, v) => sum + v));
}

void main() {
  const given = [...CompanyData.kProjectTones, CompanyData.kCompanyTone, CompanyData.kManagerTone, 'slate'];

  for (final brightness in Brightness.values) {
    final p = productPalette(brightness);

    test('any two colours are far apart, the first six the most: ${brightness.name}', () {
      void apart(List<String> tones, double least) {
        for (var i = 0; i < tones.length; i++) {
          for (var j = 0; j < i; j++) {
            expect(_apart(p.project(tones[i]), p.project(tones[j])), greaterThanOrEqualTo(least), reason: '${tones[i]} and ${tones[j]}');
          }
        }
      }

      apart([...CompanyData.kProjectTones.take(6), CompanyData.kCompanyTone, CompanyData.kManagerTone], 15);
      apart(given, 11);
    });

    test('the letter on a face reads, and a dot shows on every surface: ${brightness.name}', () {
      for (final tone in kTones.keys) {
        final (fill, letter) = p.identity(tone);
        expect(contrast(fill, letter), greaterThanOrEqualTo(4.5), reason: tone);
        if (tone == CompanyData.kManagerTone) continue; // Yellow on white: his face is told by the sign on it.
        for (final surface in [p.bg, p.surface]) {
          expect(contrast(fill, surface), greaterThanOrEqualTo(3), reason: '$tone on $surface');
        }
      }
    });

    test('none reads as an error: ${brightness.name}', () {
      for (final tone in kTones.keys) {
        expect(_apart(p.project(tone), p.urgent), greaterThanOrEqualTo(10), reason: tone);
      }
    });
  }

  Map<String, dynamic> lead(String id, String team, {String? project, String? tone}) =>
      {'id': id, 'name': id, 'team': team, 'team_kind': project == null ? 'permanent' : 'project', 'project': project, 'lifecycle': id == 'boss' ? 'resident' : 'lead', 'tone': tone};
  CompanyData company(List<String> standing, {String? paused}) => mapSnapshot(
    manager: 'boss',
    board: [
      lead('boss', 'management'),
      for (final t in standing) lead('$t-lead', t),
      for (final x in ['one', 'two', 'three']) lead('$x-lead', x, project: x, tone: x == 'three' ? 'navy' : null),
      {'id': 'errand', 'name': 'errand', 'team': 'errand', 'team_kind': 'task', 'reports_to': 'boss', 'lifecycle': 'ephemeral'},
    ],
    inbox: const [], asks: const [], toggles: const [],
    projects: [for (final x in ['one', 'two', 'three']) {'id': x, 'name': x, 'status': x == paused ? 'paused' : 'active', 'team': x}],
  );

  test('the manager is yellow, the standing teams share a colour of their own, and a new team moves no project', () {
    final d = company(['watch', 'lessons']);
    expect([for (final x in ['one', 'two', 'three']) d.projectTone(x)], ['blue', 'clay', 'navy']);
    expect([for (final id in ['boss', 'errand', 'watch-lead', 'lessons-lead', 'two-lead']) d.toneOf(id)], ['yellow', 'teal', 'teal', 'teal', 'clay']);
    expect(CompanyData.kProjectTones, isNot(anyOf(contains('yellow'), contains('ochre'), contains('teal'))));
    final more = company(['another', 'watch', 'lessons']);
    expect([for (final x in ['one', 'two', 'three']) more.projectTone(x)], [for (final x in ['one', 'two', 'three']) d.projectTone(x)]);
  });

  test('a paused project keeps its colour, and moves no other', () {
    final d = company(['watch'], paused: 'one');
    expect([for (final x in ['one', 'two', 'three']) d.projectTone(x)], ['blue', 'clay', 'navy']);
    expect([for (final x in ['one', 'two']) d.toneOf('$x-lead')], ['blue', 'clay']);
  });

  test('the map gives a team and each of its people the same colours, also a worker who is gone', () {
    final d = company(['watch']);
    Map<String, dynamic> person(String id, String team, String role) => {'id': id, 'name': id, 'team': team, 'role': role};
    final day = MapDay.fromJson({
      'day': '2026-12-31',
      'teams': [for (final x in ['management', 'two']) {'id': x, 'name': x, 'symbol': 'hub', 'lead': null, 'project': null}],
      'people': [person('boss', 'management', 'lead'), person('errand', 'management', 'task'), person('gone', 'management', 'task'), person('two-lead', 'two', 'lead')],
      'presence': [], 'messages': [], 'marks': [],
      'stats': {'workers': [], 'projects': [], 'estimates': []},
    }).toned(d.teamTone, d.toneIn).named((id) => id);
    expect([for (final t in day.teams) t.tone], ['yellow', 'clay']);
    expect([for (final x in day.people.values) x.tone], ['yellow', 'teal', 'teal', 'clay']);
  });

  test('names org.yaml may already have still draw, and an unknown one is slate', () {
    final p = productPalette(Brightness.light);
    expect(p.project('rose'), p.project('clay'));
    expect(p.project('ochre'), isNot(p.project('slate')));
    expect(p.project('purple'), p.project('slate'));
  });
}
