import 'dart:convert';

import 'package:agent_company/data/fake_backend.dart';
import 'package:agent_company/data/hq_backend.dart';
import 'package:agent_company/model/models.dart';
import 'package:agent_company/ui/media/cards.dart';
import 'package:agent_company/ui/media/viewer.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'product_test.dart' show productApp;

const page = Attachment(id: 'u-1', name: 'research.HTML', bytes: 2048, mime: 'application/octet-stream');

class HtmlBackend extends FakeBackend {
  HtmlBackend() : super(simulate: false);
  final opened = <String>[];
  @override
  Future<String> openHtmlAttachment(String id) async {
    opened.add(id);
    return 'https://art.example/uploads/$id/token-${opened.length}/index.html';
  }
}

void main() {
  testWidgets('an html attachment opens in the sandboxed surface on the artifact origin', (tester) async {
    final backend = HtmlBackend();
    final surfaces = <String>[];
    late void Function(String) blocked;
    await productApp(
      tester,
      backend: backend,
      home: FileViewer(
        attachment: page,
        surfaceBuilder: (url, onBlocked) {
          surfaces.add(url);
          blocked = onBlocked;
          return Text('surface $url');
        },
      ),
    );
    expect(backend.opened, ['u-1']);
    expect(find.text('surface https://art.example/uploads/u-1/token-1/index.html'), findsOneWidget);
    expect(fileIcon(page), 'web');
    blocked(surfaces.last);
    await tester.pumpAndSettle();
    expect(find.text('The page tried to leave this app.'), findsOneWidget);
    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();
    expect(backend.opened, ['u-1', 'u-1']);
    expect(find.text('surface https://art.example/uploads/u-1/token-2/index.html'), findsOneWidget);
  });

  testWidgets('html still uploading offers the file instead of a preview', (tester) async {
    final backend = HtmlBackend();
    await productApp(
      tester,
      backend: backend,
      home: const FileViewer(attachment: Attachment(name: 'draft.html', bytes: 10, mime: 'application/octet-stream')),
    );
    expect(backend.opened, isEmpty);
    expect(find.text('Save original'), findsWidgets);
  });

  test('the link comes from hq and the app token never travels in it', () async {
    late http.Request sent;
    final backend = HqBackend(
      baseUrl: 'https://app.hq.example.com',
      token: 'device-secret',
      client: MockClient((req) async {
        sent = req;
        return http.Response(jsonEncode({'url': 'https://art.hq.example.com/uploads/u-1/1-sig/index.html', 'access_expires_at': 1}), 200);
      }),
    );
    final url = Uri.parse(await backend.openHtmlAttachment('u-1'));
    expect(sent.method, 'POST');
    expect(sent.url.path, '/api/uploads/u-1/open');
    expect(url.origin, isNot('https://app.hq.example.com'));
    expect(url.toString(), isNot(contains('device-secret')));
  });
}
