// The new design (approved 26/12/2026): its colours, type and measures. The screens that still use the
// current design keep Palette and T; a screen moves to these when it is rebuilt.
import 'package:flutter/material.dart';

class Kit {
  const Kit._({
    required this.bg,
    required this.surface,
    required this.tonal,
    required this.text,
    required this.muted,
    required this.line,
    required this.you,
    required this.onYou,
    required this.youInk,
    required this.youTint,
    required this.red,
    required this.redTint,
    required this.green,
    required this.greenTint,
    required this.ink,
    required this.onInk,
    required this.scrim,
    required this.shadow,
  });

  final Color bg, surface, tonal, text, muted, line;

  /// Yellow means one thing: it waits for him.
  final Color you, onYou, youInk, youTint;
  final Color red, redTint, green, greenTint, ink, onInk, scrim;
  final List<BoxShadow> shadow;

  static const light = Kit._(
    bg: Color(0xFFF2F4F5),
    surface: Color(0xFFFFFFFF),
    tonal: Color(0xFFE6E9EC),
    text: Color(0xFF14181C),
    muted: Color(0xFF56606A),
    line: Color(0xFFE6E9EC),
    you: Color(0xFFFFC53D),
    onYou: Color(0xFF1B1400),
    youInk: Color(0xFF7A5200),
    youTint: Color(0xFFFFF0C7),
    red: Color(0xFFB42318),
    redTint: Color(0xFFFBE6E3),
    green: Color(0xFF146C54),
    greenTint: Color(0xFFDCF0E8),
    ink: Color(0xFF14181C),
    onInk: Color(0xFFFFFFFF),
    scrim: Color(0x800F141A),
    shadow: [BoxShadow(color: Color(0x0D101820), offset: Offset(0, 1), blurRadius: 2)],
  );

  static const dark = Kit._(
    bg: Color(0xFF101316),
    surface: Color(0xFF1A1E22),
    tonal: Color(0xFF282D33),
    text: Color(0xFFF0F2F4),
    muted: Color(0xFFA4ADB6),
    line: Color(0xFF2A2F35),
    you: Color(0xFFFFC53D),
    onYou: Color(0xFF1B1400),
    youInk: Color(0xFFFFD166),
    youTint: Color(0xFF3A2F12),
    red: Color(0xFFFF9D90),
    redTint: Color(0xFF43231F),
    green: Color(0xFF74D0B0),
    greenTint: Color(0xFF17362D),
    ink: Color(0xFFF0F2F4),
    onInk: Color(0xFF101316),
    scrim: Color(0xAA000000),
    shadow: [],
  );

  static Kit of(BuildContext context) => Theme.of(context).brightness == Brightness.dark ? dark : light;
}

/// The type scale: Rubik in two weights.
class Kt {
  static const font = 'Rubik';
  static const _r = TextStyle(fontFamily: font, fontWeight: FontWeight.w400, letterSpacing: 0, leadingDistribution: TextLeadingDistribution.even);
  static final h1 = _r.copyWith(fontSize: 26, height: 1.2, fontWeight: FontWeight.w600);
  static final sheetTitle = _r.copyWith(fontSize: 20, height: 1.3, fontWeight: FontWeight.w600);
  static final h2 = _r.copyWith(fontSize: 17, height: 1.3, fontWeight: FontWeight.w600);
  static final body = _r.copyWith(fontSize: 15, height: 1.45);
  static final strong = _r.copyWith(fontSize: 15, height: 1.35, fontWeight: FontWeight.w600);
  static final sub = _r.copyWith(fontSize: 14, height: 1.45);
  static final small = _r.copyWith(fontSize: 13, height: 1.35);
}

/// The smallest thing he can tap.
const kKitTouch = 48.0;
const kKitCardRadius = 18.0;

/// From this width a sheet is a dialog in the middle, and actions keep their own width.
const kKitWide = 800.0;
bool kitWide(BuildContext context) => MediaQuery.sizeOf(context).width >= kKitWide;
