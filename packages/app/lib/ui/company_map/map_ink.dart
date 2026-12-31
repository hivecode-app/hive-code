// The map's faces are filled with their team's colour, the same as on every other screen, with a thin ring so each holds
// 3:1 against the background (WCAG 1.4.11, non-text contrast).
import 'package:flutter/painting.dart';

import '../../theme/tokens.dart';

/// What a face has to reach against the background.
const kFaceContrast = 3.0;

/// WCAG contrast ratio of two opaque colours.
double contrast(Color a, Color b) {
  final x = a.computeLuminance(), y = b.computeLuminance();
  return (x > y ? x + 0.05 : y + 0.05) / (x > y ? y + 0.05 : x + 0.05);
}

/// The fill of a face: the team's colour (the owner's and hq's: the neutral surface).
Color faceFill(Palette p, String? tone) => tone == null ? p.surface3 : p.project(tone);

/// The ring of a face: its own colour where that stands out from the background, else (yellow, neutral) the text colour.
Color faceRing(Palette p, String? tone) => contrast(faceFill(p, tone), p.bg) >= kFaceContrast ? faceFill(p, tone) : p.text2;
