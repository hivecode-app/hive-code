// The real hq (test env, real clock, real web-push to Google) and the real APK on an emulator.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { makeEnv } from '../packages/hq/test/helpers.ts';

const PKG = 'app.hivecode';
const adb = (...a: string[]): string => { try { return execFileSync('adb', a, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return `ERR ${(e as { stderr?: string }).stderr ?? e}`; } };
const sh = (c: string): string => adb('shell', c);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: string[] = [];
const say = (s: string) => { results.push(s); console.log(`### ${s}`); };
let bad = 0;
const check = (ok: boolean, s: string) => { if (!ok) bad++; say(`${ok ? 'PASS' : 'FAIL'} ${s}`); };
async function wait(f: () => boolean, ms: number): Promise<number | null> { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return (Date.now() - t) / 1000; await sleep(500); } return null; }

const env = await makeEnv({ noStart: true, deps: { now: Date.now, webPush: undefined, fcm: null } });
const { hq } = env;
await hq.start({ listen: true, timers: true });
const port = hq.port;
const { token } = hq.auth.pair(hq.auth.createPairCode({ kind: 'hq' } as never).code, 'emulator', 'e2e');
const db = hq.store.db;
const phoneRow = () => db.prepare('SELECT device, substr(token,1,12) token, last_ok_at, failures, acked_at, pending_since FROM fcm_tokens').get() as Record<string, unknown> | undefined;
hq.store.onEvent((e) => { if (e.type.startsWith('push.') || e.type === 'conv.alert') console.log('event', e.type, JSON.stringify(e.data)); });

console.log(adb('root')); await sleep(4000); adb('wait-for-device');
console.log(adb('install', '-g', 'packages/app/build/app/outputs/flutter-apk/app-release.apk'));
sh('settings put global stay_on_while_plugged_in 0');
const base = `http://10.0.2.2:${port}`; // the emulator's real interface, so Doze's firewall applies
const xml = (m: Record<string, string>) => `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>${Object.entries(m).map(([k, v]) => `<string name="${k}">${v}</string>`).join('')}</map>`;
const put = (name: string, body: string) => {
  writeFileSync('/tmp/p.xml', body); adb('push', '/tmp/p.xml', '/data/local/tmp/p.xml'); sh('chmod 644 /data/local/tmp/p.xml');
  console.log(sh(`D=/data/data/${PKG}; mkdir -p $D/shared_prefs && cp /data/local/tmp/p.xml $D/shared_prefs/${name}.xml && chown -R $(stat -c %u:%g $D) $D/shared_prefs && chmod 771 $D/shared_prefs && chmod 660 $D/shared_prefs/* && restorecon -R $D; ls -lZ $D/shared_prefs`));
};
put('FlutterSharedPreferences', xml({ 'flutter.hq.url': base, 'flutter.hq.token': token }));
const open = () => sh(`am start -W -n ${PKG}/.MainActivity`);
const alive = () => sh(`pidof ${PKG}`).trim();
const shown = (text: string) => sh('dumpsys notification --noredact').includes(text);
const loud = () => (sh(`logcat -b events -d -v raw -s notification_alert`).match(new RegExp(PKG, 'g')) ?? []).length;
const tell = (id: string, body: string, from = 'eli') => hq.mailbox.tell({ msg_id: id, from, to: 'owner', body, priority: 'now' });
const close = async () => { sh('input keyevent KEYCODE_HOME'); await sleep(3000); sh(`am kill ${PKG}`); await sleep(1500); if (alive()) { sh(`kill -9 ${alive()}`); await sleep(1500); } };

console.log(open());
const reg = await wait(() => phoneRow() != null, 90_000);
check(reg != null, `registers with hq's own key, no Firebase: ${reg}s ${JSON.stringify(phoneRow())}`);
sh('screencap -p /sdcard/a.png'); adb('pull', '/sdcard/a.png', '/tmp/a.png');

await close(); say(`process after close: '${alive()}'`);
sh('input keyevent KEYCODE_SLEEP');
let n0 = loud();
tell('m1', 'closed-screen-off');
let t = await wait(() => shown('closed-screen-off'), 90_000);
check(t != null, `closed, screen off: ${t}s`); await sleep(2000);
check(loud() > n0, `  it sounded; ack at hq: ${JSON.stringify(phoneRow())}`);

await sleep(12_000); await close();
sh('dumpsys battery unplug'); sh('input keyevent KEYCODE_SLEEP');
console.log(sh('dumpsys deviceidle enable all'), sh('dumpsys deviceidle force-idle deep'), sh(`am set-standby-bucket ${PKG} rare`));
say(`doze: ${sh('dumpsys deviceidle get deep').trim()}, process '${alive()}'`);
tell('m2', 'closed-in-doze', 'yoav');
t = await wait(() => shown('closed-in-doze'), 90_000);
check(t != null, `closed, deep Doze: ${t}s, still ${sh('dumpsys deviceidle get deep').trim()}`);
const go = hq.inbox.add({ kind: 'go', from_identity: 'amit', title: 'go-in-doze', headline: 'go-in-doze', blocking: true });
t = await wait(() => shown('go-in-doze'), 90_000);
check(t != null, `an approval request, deep Doze: ${t}s`);
sh('dumpsys deviceidle unforce'); sh('dumpsys battery reset');

sh('input keyevent KEYCODE_WAKEUP');
hq.conversations.markRead('eli');
t = await wait(() => !shown('closed-screen-off'), 60_000);
check(t != null, `read on another device: gone in ${t}s`);
hq.inbox.resolve(go.id);

adb('reboot'); await sleep(15_000); adb('wait-for-device');
await wait(() => sh('getprop sys.boot_completed').trim() === '1', 180_000); await sleep(20_000); adb('root'); await sleep(4000); adb('wait-for-device');
say(`after reboot, before any push: process '${alive()}'`);
await close();
tell('m3', 'after-reboot', 'rotem');
t = await wait(() => shown('after-reboot'), 120_000);
check(t != null, `after a reboot, app never opened: ${t}s`);

// Pushes that never came: the phone is unregistered at hq, messages pile up, then he opens the app.
await close(); hq.pusher.unregisterFcm(phoneRow()!.device as string);
for (const [i, w] of ['eli', 'yoav', 'rotem', 'amit'].entries()) { tell(`p${i}`, `piled-${i}`, w); }
await sleep(3000); n0 = loud();
check(!shown('piled-0'), 'piled up unseen');
open();
t = await wait(() => shown('piled-0') || shown('piled-3'), 30_000); await sleep(6000);
check(t != null && loud() === n0, `opening the app shows what piled up without a sound (${loud() - n0} sounds, shown ${t}s)`);
t = await wait(() => phoneRow() != null, 60_000);
check(t != null, `and it registered again by itself: ${t}s`);
await close(); await sleep(1000);
tell('m5', 'after-heal', 'amit');
t = await wait(() => shown('after-heal'), 90_000);
check(t != null, `and a push arrives again: ${t}s`);
console.log(adb('logcat', '-d', '-t', '4000').split('\n').filter((l) => /hivecode|FirebaseMessaging|AndroidRuntime|CloudMessaging|GCM/i.test(l)).slice(-80).join('\n'));
console.log(`\n==== RESULT\n${results.join('\n')}`);
process.exit(bad ? 1 : 0);
