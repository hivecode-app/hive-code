import 'dart:js_interop';

import 'web_push.dart';

@JS('companyPush')
external _Api? get _api;

extension type _Api(JSObject _) implements JSObject {
  external bool get supported;
  external JSPromise<JSString> state();
  external JSPromise<JSString> subscribe(JSString key);
  external JSPromise<JSAny?> unsubscribe();
  external void onTap(JSFunction cb);
  external JSPromise<JSAny?> keep(JSString tags);
}

Future<WebPushState> state() async {
  final api = _api;
  if (api == null || !api.supported) return WebPushState.unsupported;
  return switch ((await api.state().toDart).toDart) { 'on' => WebPushState.on, 'denied' => WebPushState.denied, _ => WebPushState.off };
}

Future<String> subscribe(String key) async => (await _api!.subscribe(key.toJS).toDart).toDart;

Future<void> unsubscribe() async {
  await _api?.unsubscribe().toDart;
}

void onTap(void Function(String query) cb) => _api?.onTap(((JSString q) => cb(q.toDart)).toJS);

void keep(String tags) => _api?.keep(tags.toJS);
