import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// The language before there is a session (the sign-in screen, the first frame): his own choice, else the
/// server's from the last time this device was signed in, else the device's. So Ran's phone signs in in
/// Hebrew after a sign-out too, and a new English installation still starts in English.
String startLanguage(SharedPreferences? prefs, {String? device}) {
  final v = prefs?.getString('language') ?? prefs?.getString('language_server') ?? device ?? PlatformDispatcher.instance.locale.languageCode;
  return v == 'he' ? 'he' : 'en';
}

/// "Workspace" in place of "company": the same language, in the word set of `app_<language>_XW.arb`. XW is a
/// user-assigned region (ISO 3166), so no real locale resolves to it by itself.
Locale wordLocale(String language, {required bool workspace}) => Locale(language, workspace ? 'XW' : null);

/// The locale before there is a session: [startLanguage], in the word set the server had last time.
Locale startLocale(SharedPreferences? prefs) => wordLocale(startLanguage(prefs), workspace: prefs?.getBool('workspace_term') ?? false);

/// Device choices win over server defaults. The server sets the initial owner language,
/// so Ran's Hebrew installation and a new English installation use the same build.
class AppPreferences extends ChangeNotifier {
  SharedPreferences? _prefs;
  String language = 'en';
  bool workspace = false;
  Locale get locale => wordLocale(language, workspace: workspace);
  ThemeMode themeMode = ThemeMode.system;
  bool _languageChosen = false;

  Future<void> load(SharedPreferences? prefs) async {
    _prefs = prefs;
    _languageChosen = prefs?.containsKey('language') ?? false;
    language = startLanguage(prefs);
    workspace = prefs?.getBool('workspace_term') ?? false;
    // The old interface and its switch are gone; forget the choice a device may still hold.
    if (prefs?.containsKey('new_interface') ?? false) await prefs!.remove('new_interface');
    themeMode = ThemeMode.values.asNameMap()[prefs?.getString('appearance')] ?? ThemeMode.system;
    notifyListeners();
  }

  /// The server's language, unless he chose one here. Kept, so the next sign-in screen speaks it.
  void defaults(String language) {
    final l = language == 'he' ? 'he' : 'en';
    if (_prefs?.getString('language_server') != l) _prefs?.setString('language_server', l);
    if (!_languageChosen && this.language != l) {
      this.language = l;
      notifyListeners();
    }
  }

  /// The server's switch for the word set. Kept, so the first frame and the sign-in screen use it too.
  void setWorkspace(bool value) {
    if (workspace == value) return;
    workspace = value;
    _prefs?.setBool('workspace_term', value);
    notifyListeners();
  }

  Future<void> setLanguage(String value) async {
    _languageChosen = true;
    language = value == 'he' ? 'he' : 'en';
    notifyListeners();
    await _prefs?.setString('language', language);
  }

  Future<void> setAppearance(ThemeMode value) async {
    themeMode = value;
    notifyListeners();
    await _prefs?.setString('appearance', value.name);
  }
}
