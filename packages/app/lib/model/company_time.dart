// The company's one time zone (#121): `timezone` in company/org.yaml, as hq sends it in /api/board and
// /api/org ({name, offset_min}). Every hour and day the app shows ("14:02", "אתמול", "מאז 18/10", the hours
// on the lanes) is his, wherever the phone thinks it is. Until hq answers (and in the fake backend): the phone's.
//
// "Now" too comes from here: every place the app reads the time (the day separators, "מאז", "לפני 5 דק'",
// the lanes) calls CompanyTime.now(), so tests pin one clock and the goldens don't depend on the day they run (#125).
//
// The app carries no tz database: hq sends the zone's offsets three years each way (`offsets`, every
// daylight-saving change in them), and every time takes the offset of its own date. A time from January and
// one from April in Jerusalem are each shown with theirs, not with today's.

class CompanyTime {
  CompanyTime._();

  /// Where "now" comes from. Tests pin it (test/helpers.dart `pinClock`); the app leaves it on the phone's clock.
  static DateTime Function() clock = DateTime.now;

  /// Now, by [clock].
  static DateTime now() => clock();

  /// The IANA name, e.g. Asia/Bangkok. Null: not heard from hq yet.
  static String? zone;

  /// Its offset from UTC now. Null: the phone's own zone. Without [offsets], every time takes this one.
  static Duration? offset;

  /// The zone's offsets by date, oldest first: each from its `from` (ms) until the next. A time before the
  /// first takes the first's. Empty: [offset] for every time.
  static List<(int, Duration)> offsets = const [];

  /// `timezone` of a board or org response; anything else leaves it as it was.
  static void apply(Object? j) {
    if (j is! Map) return;
    final m = j['offset_min'];
    if (m is! num) return;
    offset = Duration(minutes: m.toInt());
    zone = j['name'] is String ? j['name'] as String : null;
    final list = j['offsets'];
    offsets = [
      if (list is List)
        for (final o in list)
          if (o is Map && o['from'] is num && o['offset_min'] is num) ((o['from'] as num).toInt(), Duration(minutes: (o['offset_min'] as num).toInt())),
    ]..sort((a, b) => a.$1.compareTo(b.$1));
  }

  /// His offset from UTC at [t]. Null: the phone's own zone.
  static Duration? offsetAt(DateTime t) {
    final o = offset;
    if (o == null || offsets.isEmpty) return o;
    final ms = t.millisecondsSinceEpoch;
    var lo = 0, hi = offsets.length - 1;
    // The last stretch that starts at or before [t]; the first one when [t] is before them all.
    while (lo < hi) {
      final mid = (lo + hi + 1) >> 1;
      if (offsets[mid].$1 <= ms) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return offsets[lo].$2;
  }

  /// Changes whenever what the app shows for a time may change: a cache of days or hours keys on it.
  static Object get stamp => (zone, offset, offsets.length, offsets.firstOrNull?.$1);

  /// Back to the phone's zone (tests).
  static void reset() {
    zone = null;
    offset = null;
    offsets = const [];
  }
}

/// [t] on his wall clock: read `.hour`, `.day`, `.weekday` of this, never of [t] itself.
DateTime wall(DateTime t) {
  final o = CompanyTime.offsetAt(t);
  return o == null ? t.toLocal() : t.toUtc().add(o);
}

/// The instant whose wall clock is [w] (a UTC DateTime read as his wall clock), by the offset at that instant.
/// Around a change there are two offsets to try: in the autumn overlap both fit and the earlier wins (the
/// hour starts before [t], never after it); in the spring gap neither fits and the later one wins, the
/// change itself or just after it, as the clocks do.
DateTime _fromWall(DateTime w) {
  const span = Duration(hours: 14); // more than any offset, less than the time between two changes
  final candidates = {CompanyTime.offsetAt(w.subtract(span))!, CompanyTime.offsetAt(w.add(span))!}.map(w.subtract).toList()..sort();
  final fit = candidates.where((c) => w.difference(c) == CompanyTime.offsetAt(c));
  return fit.isNotEmpty ? fit.first : candidates.last;
}

/// The instant his day of [t] starts.
DateTime dayStart(DateTime t) {
  final w = wall(t);
  return CompanyTime.offset == null ? DateTime(w.year, w.month, w.day) : _fromWall(DateTime.utc(w.year, w.month, w.day));
}

/// The instant the hour of [t] starts, [hours] hours later.
DateTime hourStart(DateTime t, [int hours = 0]) {
  final w = wall(t);
  return CompanyTime.offset == null ? DateTime(w.year, w.month, w.day, w.hour + hours) : _fromWall(DateTime.utc(w.year, w.month, w.day, w.hour + hours));
}

/// Calendar days from his day of [t] to his day of [now]: 0 today, 1 yesterday.
int daysAgo(DateTime t, DateTime now) {
  final a = wall(t), b = wall(now);
  // In UTC, so a daylight-saving night isn't 23 hours.
  return DateTime.utc(b.year, b.month, b.day).difference(DateTime.utc(a.year, a.month, a.day)).inDays;
}

/// "14:02" on his clock.
String hm(DateTime t) {
  final w = wall(t);
  return '${w.hour.toString().padLeft(2, '0')}:${w.minute.toString().padLeft(2, '0')}';
}

/// "18/10" on his calendar.
String dm(DateTime t) {
  final w = wall(t);
  return '${w.day}/${w.month}';
}
