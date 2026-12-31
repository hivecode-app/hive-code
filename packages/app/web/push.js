// Browser notifications for lib/native/web_push_web.dart: the permission, the subscription to hq's key, and a tap that
// lands in a window already open.
(function () {
  var supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  // A scope of its own: Flutter's loader replaces any worker registered for the page itself, on every load.
  var SCOPE = 'push/';
  function reg() { return navigator.serviceWorker.getRegistration(SCOPE); }
  function active(r) {
    return r.active ? Promise.resolve(r) : new Promise(function (ok, no) {
      var w = r.installing || r.waiting;
      w.addEventListener('statechange', function () { if (w.state === 'activated') ok(r); else if (w.state === 'redundant') no(new Error('service worker')); });
    });
  }
  function b64u(buf) { return btoa(String.fromCharCode.apply(null, new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

  window.companyPush = {
    supported: supported,
    // 'on' | 'off' | 'denied'
    state: async function () {
      if (Notification.permission === 'denied') return 'denied';
      var r = await reg();
      return Notification.permission === 'granted' && r && await r.pushManager.getSubscription() ? 'on' : 'off';
    },
    // The subscription as JSON, or '' when he did not allow it. Call it from a tap: browsers ask only then.
    subscribe: async function (key) {
      if (await Notification.requestPermission() !== 'granted') return '';
      var r = await active(await navigator.serviceWorker.register('sw.js', { scope: SCOPE }));
      var cur = await r.pushManager.getSubscription();
      // Made with another key (hq was reinstalled): it can never deliver.
      if (cur && b64u(cur.options.applicationServerKey) !== key) { await cur.unsubscribe(); cur = null; }
      return JSON.stringify(cur || await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
    },
    unsubscribe: async function () {
      var r = supported && await reg(), cur = r && await r.pushManager.getSubscription();
      if (cur) await cur.unsubscribe();
    },
    onTap: function (cb) {
      if (supported) navigator.serviceWorker.addEventListener('message', function (e) { if (e.data && e.data.companyPush) cb(e.data.companyPush); });
    },
  };

  // He is looking at the app now: what waited in the notification centre is on the screen.
  window.addEventListener('focus', async function () {
    var r = supported && await reg();
    if (r) (await r.getNotifications()).forEach(function (n) { n.close(); });
  });
})();
