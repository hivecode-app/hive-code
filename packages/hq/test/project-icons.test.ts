import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ORG_YAML, makeEnv } from './helpers.ts';
import { CONSENT_VERSION } from '../src/onboarding.ts';
import { lucideNames, parseAnswer, type IconAsk } from '../src/project-icons.ts';

const ORG = `${ORG_YAML}
projects:
  - {id: shop, name: חנות, status: active, team: shop}
  - {id: gym, name: Gym, status: active, team: gym}
`;

async function setup(iconAsk: IconAsk, pending = false) {
  const env = await makeEnv({ noStart: true, org: pending ? `${ORG}\nsetup: pending\n` : ORG,
    deps: { iconAsk, setupCommand: async (file) => (/claude$/.test(file) ? '{"loggedIn":true}' : 'owner') } });
  mkdirSync(join(env.cfg.companyDir, 'projects'), { recursive: true });
  for (const [id, about] of [['shop', 'Sells shoes.'], ['gym', 'Workouts.']]) {
    writeFileSync(join(env.cfg.companyDir, 'projects', `${id}.md`), `---\nproject: ${id}\nstatus: active\nrepo: owner/${id}\n---\n# X\n\n## What the project is\n\n${about}\n\n## Way of working\n`);
  }
  await env.hq.start({ listen: true, timers: false });
  const token = readFileSync(join(env.cfg.stateDir, 'api-token'), 'utf8').trim();
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${env.hq.port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, value: await r.json() as Record<string, any> };
  };
  const icons = async () => Object.fromEntries(((await call('GET', '/api/board')).value.projects as any[]).map((p) => [p.id, p.icon]));
  return { ...env, call, icons };
}

test('his choice is kept, the letters are a choice too, and only a Lucide name is taken', async () => {
  const env = await setup(async () => ({}));
  try {
    assert.deepEqual(await env.icons(), { shop: undefined, gym: undefined });
    assert.deepEqual((await env.call('PUT', '/api/projects/shop/icon', { icon: 'dumbbell' })).value, { icon: 'dumbbell', by: 'owner' });
    assert.equal((await env.icons()).shop, 'dumbbell');
    assert.equal((await env.call('PUT', '/api/projects/shop/icon', { icon: null })).status, 200);
    assert.equal((await env.icons()).shop, null);
    for (const icon of ['no-such-icon', 3, undefined]) assert.equal((await env.call('PUT', '/api/projects/shop/icon', { icon })).status, 400);
    assert.equal((await env.call('PUT', '/api/projects/nope/icon', { icon: 'dumbbell' })).status, 404);
  } finally { await env.cleanup(); }
});

test('projects without an icon get one each, once, and his own choice stays', async () => {
  const asked: Record<string, string>[] = [];
  const env = await setup(async (items) => { asked.push(items); return { shop: ['not-real', 'dumbbell', 'store'], gym: ['dumbbell'] }; });
  try {
    await env.icons();
    assert.equal(asked.length, 0, 'not while hq runs without its timers');
    env.hq.icons.live = true;
    await env.call('PUT', '/api/projects/gym/icon', { icon: 'dumbbell' });
    await env.icons();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(await env.icons(), { shop: 'store', gym: 'dumbbell' }, 'not the icon another project has');
    assert.equal(asked.length, 1);
    assert.deepEqual(Object.keys(asked[0]!), ['shop']);
    assert.match(asked[0]!.shop!, /^חנות: Sells shoes\./);
  } finally { await env.cleanup(); }
});

test('a failure leaves the letters and is not asked again on every read', async () => {
  let asked = 0;
  const env = await setup(async () => { asked++; throw new Error('offline'); });
  try {
    env.hq.icons.live = true;
    for (let i = 0; i < 3; i++) { await env.icons(); await new Promise((r) => setImmediate(r)); }
    assert.equal(asked, 1);
    assert.equal((await env.icons()).shop, undefined);
    env.clock.advance(31 * 60_000);
    await env.icons();
    assert.equal(asked, 2);
    assert.equal((await env.call('POST', '/api/icons/suggest', { items: { a: 'a dog' } })).status, 503);
  } finally { await env.cleanup(); }
});

test('an icon chosen in setup wins over a suggested one that was saved before the charter was there', async () => {
  const env = await setup(async () => ({ shop: ['dog'], gym: ['dumbbell'] }), true);
  try {
    const charter = join(env.cfg.companyDir, 'projects', 'shop.md'), text = readFileSync(charter, 'utf8');
    rmSync(charter);
    env.hq.icons.setSetup({ 'owner/shop': 'store' }, ['owner/shop']);
    env.hq.icons.live = true;
    await env.icons();
    await new Promise((r) => setImmediate(r));
    assert.equal((await env.icons()).shop, 'dog');
    writeFileSync(charter, text);
    assert.equal((await env.icons()).shop, 'store');
    await env.call('PUT', '/api/projects/shop/icon', { icon: 'heart' });
    assert.equal((await env.icons()).shop, 'heart', 'what he chose later wins');
  } finally { await env.cleanup(); }
});

test('a project Claude has no real icon for keeps the letter and is asked about once', async () => {
  let asked = 0;
  const env = await setup(async () => { asked++; return { shop: ['made-up'], gym: ['dumbbell'] }; });
  try {
    env.hq.icons.live = true;
    for (let i = 0; i < 3; i++) { await env.icons(); await new Promise((r) => setImmediate(r)); env.clock.advance(31 * 60_000); }
    assert.equal(asked, 1);
    assert.deepEqual(await env.icons(), { shop: undefined, gym: 'dumbbell' });
  } finally { await env.cleanup(); }
});

test('suggestions by a description: only real icons, and bad input is refused', async () => {
  const asked: Record<string, string>[] = [];
  const env = await setup(async (items) => { asked.push(items); return Object.fromEntries(Object.keys(items).map((k) => [k, ['dog', 'dog', 'made-up', 'bone']])); });
  try {
    assert.deepEqual((await env.call('POST', '/api/icons/suggest', { items: { x: 'כלב שמחפש עצם' } })).value, { icons: { x: ['dog', 'bone'] } });
    await env.call('POST', '/api/icons/suggest', { items: { shop: 'חנות' } });
    assert.deepEqual(asked.at(-1), { shop: 'חנות: Sells shoes.' }, 'a project comes with what its charter says');
    for (const items of [undefined, [], {}, { x: ' ' }, { x: 5 }]) assert.equal((await env.call('POST', '/api/icons/suggest', { items })).status, 400);
  } finally { await env.cleanup(); }
});

test('an icon chosen in setup by repository is the icon of the project that comes from it', async () => {
  const env = await setup(async () => ({}), true);
  try {
    await env.call('POST', '/api/consent', { accepted: true, version: CONSENT_VERSION, language: 'he' });
    assert.equal((await env.call('POST', '/api/setup/projects', { selected: ['owner/shop'], icons: { 'owner/shop': 'nope' } })).status, 400);
    assert.equal((await env.call('POST', '/api/setup/projects', { selected: ['owner/shop', 'owner/gym'], icons: { 'owner/shop': 'store', 'owner/gym': null, 'owner/other': 'dog' } })).status, 200);
    assert.deepEqual(await env.icons(), { shop: 'store', gym: null });
    await env.call('PUT', '/api/projects/shop/icon', { icon: 'dog' });
    assert.equal((await env.icons()).shop, 'dog');
  } finally { await env.cleanup(); }
});

test("Claude's answer is read inside a code fence, and an error is an error", () => {
  assert.deepEqual(parseAnswer(JSON.stringify({ result: '```json\n{"a":["dog"]}\n```' })), { a: ['dog'] });
  assert.throws(() => parseAnswer(JSON.stringify({ is_error: true, result: 'limit' })), /limit/);
  assert.throws(() => parseAnswer(JSON.stringify({ result: 'sorry' })), /no JSON/);
});

test('hq and the app have the same list of icons', () => {
  assert.equal(readFileSync(new URL('../src/lucide-names.txt', import.meta.url), 'utf8'), readFileSync(new URL('../../app/assets/lucide-names.txt', import.meta.url), 'utf8'));
  assert.ok(lucideNames().has('dumbbell'));
});
