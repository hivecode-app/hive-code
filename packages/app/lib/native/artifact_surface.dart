import 'package:flutter/widgets.dart';

import 'artifact_surface_io.dart' if (dart.library.js_interop) 'artifact_surface_web.dart' as impl;

/// The chrome is a Flutter sibling, never part of the worker-controlled document.
/// [open]: the document may reach the network and open links in a new window; it still never gets the app's origin.
Widget artifactSurface(String url, void Function(String url) onBlocked, {bool open = false}) => impl.artifactSurface(url, onBlocked, open: open);
