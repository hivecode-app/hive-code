// Notifications while the web app is closed (push.js subscribes, packages/hq/src/push.ts sends). Nothing is cached here:
// the app itself always comes from the server. The push says who it is from and where a tap goes, never what was written.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { /* shown as a plain one: a push must always show something */ }
  e.waitUntil(self.registration.showNotification(d.title || 'Hive Code', {
    icon: 'icons/Icon-192.png', badge: 'icons/Icon-192.png', dir: 'auto',
    tag: d.tag || (d.id ? 'inbox-' + d.id : 'hive'), renotify: !d.silent, silent: !!d.silent, data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var q = String((e.notification.data || {}).url || '/').replace(/^[^?]*/, '');
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(function (all) {
    var open = all[0];
    if (!open) return self.clients.openWindow(self.registration.scope + q);
    open.postMessage({ companyPush: q });
    return open.focus();
  }));
});
