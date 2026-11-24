// #121: the hours and days the app shows are org.yaml's `timezone` (from hq), not the phone's.
import 'package:agent_company/model/company_time.dart';
import 'package:agent_company/ui/blocks/since.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  tearDown(CompanyTime.reset);

  test('hq\'s zone moves every hour and day; the phone\'s zone does not matter', () {
    // 23:30 UTC on 20/10: 06:30 on 21/10 in Bangkok, 02:30 on 21/10 in Jerusalem, still 20/10 in London.
    final t = DateTime.utc(2026, 10, 20, 23, 30);
    CompanyTime.apply({'name': 'Asia/Bangkok', 'offset_min': 420});
    expect(CompanyTime.zone, 'Asia/Bangkok');
    expect(hm(t), '06:30');
    expect(dm(t), '21/10');
    expect(dayStart(t), DateTime.utc(2026, 10, 20, 17));
    expect(hourStart(t, 1), DateTime.utc(2026, 10, 21, 0));
    expect(daysAgo(DateTime.utc(2026, 10, 20, 16, 59), t), 1, reason: '23:59 the day before, in Bangkok');
    expect(daysAgo(DateTime.utc(2026, 10, 20, 17), t), 0);
    expect(sinceLabel(DateTime.utc(2026, 10, 20, 16), t), 'מאז אתמול 23:00');

    CompanyTime.apply({'name': 'Asia/Jerusalem', 'offset_min': 180});
    expect(hm(t), '02:30');
    expect(dayStart(t), DateTime.utc(2026, 10, 20, 21));
    expect(sinceLabel(DateTime.utc(2026, 10, 20, 16), t), 'מאז אתמול 19:00');

    CompanyTime.apply({'name': 'Europe/London', 'offset_min': 60});
    expect(dm(t), '21/10');
    CompanyTime.apply({'name': 'UTC', 'offset_min': 0});
    expect(dm(t), '20/10');
    expect(hm(t), '23:30');
  });

  test('India\'s half hour: hour ticks fall on his whole hours', () {
    CompanyTime.apply({'name': 'Asia/Kolkata', 'offset_min': 330});
    final t = DateTime.utc(2026, 10, 20, 10, 0); // 15:30 in India
    expect(hm(t), '15:30');
    expect(hourStart(t, 1), DateTime.utc(2026, 10, 20, 10, 30));
    expect(hm(hourStart(t, 1)), '16:00');
  });

  test('nothing from hq yet, or something malformed: the phone\'s zone', () {
    CompanyTime.apply(null);
    CompanyTime.apply({'name': 'Asia/Bangkok'});
    expect(CompanyTime.offset, isNull);
    final t = DateTime(2026, 10, 20, 9, 5);
    expect(hm(t), '09:05');
    expect(dayStart(t), DateTime(2026, 10, 20));
  });

  // What hq sends for Jerusalem around 24/11/2026 (packages/hq/src/timezone.ts clockOf): winter now (+2),
  // and the changes of 2027: summer from Friday 26/03 02:00, winter again from Sunday 31/10 02:00.
  Map<String, Object> jerusalem() => {
        'name': 'Asia/Jerusalem',
        'offset_min': 120,
        'offsets': [
          {'from': DateTime.utc(2023).millisecondsSinceEpoch, 'offset_min': 120},
          {'from': DateTime.utc(2026, 3, 27).millisecondsSinceEpoch, 'offset_min': 180},
          {'from': DateTime.utc(2026, 10, 24, 23).millisecondsSinceEpoch, 'offset_min': 120},
          {'from': DateTime.utc(2027, 3, 26).millisecondsSinceEpoch, 'offset_min': 180},
          {'from': DateTime.utc(2027, 10, 30, 23).millisecondsSinceEpoch, 'offset_min': 120},
        ],
      };

  test('a January time and an April time in Jerusalem, each with its own offset, not today\'s', () {
    CompanyTime.apply(jerusalem());
    final jan = DateTime.utc(2027, 1, 15, 10), apr = DateTime.utc(2027, 4, 15, 10);
    expect(hm(jan), '12:00', reason: 'winter, +2');
    expect(hm(apr), '13:00', reason: 'summer, +3');
    expect(dayStart(apr), DateTime.utc(2027, 4, 14, 21), reason: 'his midnight in summer is 21:00 UTC');
    expect(dayStart(jan), DateTime.utc(2027, 1, 14, 22));
    // A time from last summer, seen today in winter: its own +3.
    expect(hm(DateTime.utc(2026, 7, 1, 6)), '09:00');
    // Before the first stretch: the first one's offset.
    expect(hm(DateTime.utc(2020, 1, 1, 6)), '08:00');
  });

  test('around a change: the day starts at his midnight, and the hours tick on his whole hours', () {
    CompanyTime.apply(jerusalem());
    // Friday 26/03/2027: 02:00 (+2) jumps to 03:00 (+3). Midnight was still winter.
    final noon = DateTime.utc(2027, 3, 26, 9); // 12:00 in summer
    expect(hm(noon), '12:00');
    expect(dayStart(noon), DateTime.utc(2027, 3, 25, 22));
    expect(hm(hourStart(DateTime.utc(2027, 3, 25, 23, 30), 1)), '03:00', reason: '01:30 + an hour of ticks is 03:00: 02:00 never happens');
    // The Saturday after it starts at 00:00 summer time, 21:00 UTC.
    expect(dayStart(DateTime.utc(2027, 3, 27, 9)), DateTime.utc(2027, 3, 26, 21));
    expect(daysAgo(DateTime.utc(2027, 3, 26, 20, 59), DateTime.utc(2027, 3, 26, 21)), 1, reason: '23:59 Friday, 00:00 Saturday');
    // Sunday 31/10/2027: 02:00 (+3) goes back to 01:00 (+2); the day started in summer.
    final after = DateTime.utc(2027, 10, 31, 9); // 11:00 in winter
    expect(hm(after), '11:00');
    expect(dayStart(after), DateTime.utc(2027, 10, 30, 21));
  });

  test('a board without offsets: the offset now for every time, as before', () {
    CompanyTime.apply({'name': 'Asia/Jerusalem', 'offset_min': 120});
    expect(CompanyTime.offsets, isEmpty);
    expect(hm(DateTime.utc(2027, 4, 15, 10)), '12:00');
  });

  test('in the autumn overlap the hour is the earlier one; in a western zone\'s gap the day starts at the change', () {
    CompanyTime.apply(jerusalem());
    // 01:30 summer time on 31/10/2027 (22:30Z); 01:00 happens twice that night. The hour starts at the first one.
    final t = DateTime.utc(2027, 10, 30, 22, 30);
    expect(hourStart(t), DateTime.utc(2027, 10, 30, 22));
    expect(hourStart(t).isAfter(t), isFalse);
    // Santiago: Sunday 5/9/2027 at 00:00 (-4) jumps to 01:00 (-3), midnight never happens. The day starts at the change.
    CompanyTime.apply({
      'name': 'America/Santiago',
      'offset_min': -180,
      'offsets': [
        {'from': DateTime.utc(2027, 4, 4, 3).millisecondsSinceEpoch, 'offset_min': -240},
        {'from': DateTime.utc(2027, 9, 5, 4).millisecondsSinceEpoch, 'offset_min': -180},
      ],
    });
    final sunday = DateTime.utc(2027, 9, 5, 15); // 12:00 Sunday
    expect(dm(sunday), '5/9');
    expect(dayStart(sunday), DateTime.utc(2027, 9, 5, 4));
    expect(dm(dayStart(sunday)), '5/9');
  });
}
