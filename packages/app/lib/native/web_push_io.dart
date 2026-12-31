import 'web_push.dart';

Future<WebPushState> state() async => WebPushState.unsupported;
Future<String> subscribe(String key) async => '';
Future<void> unsubscribe() async {}
void onTap(void Function(String query) cb) {}
void keep(String tags) {}
