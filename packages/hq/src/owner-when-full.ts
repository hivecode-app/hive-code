// While no Claude account takes work, nobody reads what the probes send the monitoring lead. The few faults users feel, by a
// list the company keeps next to its probe kinds (probe-kit.ts: a module's `ownerWhenFull`), go to the owner then: one urgent
// inbox item per probe, closed by itself when the probe is back to normal. With an account open nothing here raises anything.
import type { HqConfig } from './config.ts';
import type { Store } from './store.ts';
import type { AccountManager } from './accounts.ts';
import type { Mailbox } from './mailbox.ts';
import type { ProbeContext, ProbeRunner, ProbeSpec } from './probes.ts';
import { WHEN_FULL_REF, type Inbox } from './inbox.ts';
import { pre } from '@company/shared';
import { whenLocal } from './timezone.ts';

/** One probe whose fault is the owner's while nobody can work. */
export interface OwnerWhenFull {
  /** <project>/<id>, as in the charter. */
  probe: string;
  /** Only a fault that lasts this long. Default: at once. */
  afterMs?: number;
  /** The item's title: which product, in the owner's words. */
  title: string;
  /** The fault open now, as one sentence on what users feel; null when there is none, or it is of a type that is not his. */
  open(p: ProbeSpec, ctx: ProbeContext): string | null;
}

/** An item closes only after the probe has been normal this long: a fault that comes and goes is one item, not one per round. */
export const CLEAN_MS = 5 * 60_000;
const META = 'owner_when_full';

interface Track {
  /** Since when the fault is open, also while an account was. */
  since: number;
  /** Normal again since (only once there is an item). */
  clean?: number;
  /** What he was sent, and what it said last. The item stays the episode's one, also when he closed it himself. */
  item?: { what: string; body: string };
}

export interface OwnerWhenFullDeps {
  store: Store;
  cfg: Pick<HqConfig, 'codexLean' | 'monitoringLeadId'>;
  accounts: Pick<AccountManager, 'rows' | 'openAccount' | 'firstReopen'>;
  mailbox: Pick<Mailbox, 'tell' | 'label'>;
  inbox: Inbox;
  probes: Pick<ProbeRunner, 'probes' | 'ctx' | 'toggleKey'>;
  tz: () => string;
}

export class OwnerWhenFullWatch {
  rules: OwnerWhenFull[] = [];
  private d: OwnerWhenFullDeps;
  /** Rules that throw or name no probe, told: once until they work again. */
  private told = new Set<string>();
  constructor(d: OwnerWhenFullDeps) { this.d = d; }

  /** The lead hears that a part of the list does not work: at most once a day for the same one, over restarts too. */
  broken(what: string, body: string): void {
    this.d.mailbox.tell({ msg_id: `owner-when-full-${what}-${Math.floor(this.d.store.now() / 86_400_000)}`, from: 'hq', to: this.d.cfg.monitoringLeadId, kind: 'system', priority: 'next', body });
  }

  /** Nobody can work: there are accounts, and Claude refuses each of them (or none is signed in). */
  private nobody(): boolean {
    return !this.d.cfg.codexLean && this.d.accounts.rows().length > 0 && this.d.accounts.openAccount() == null;
  }

  private close(key: string, state: 'resolved' | 'dismissed'): void { this.d.inbox.resolveByRef('incident', WHEN_FULL_REF + key, state); }

  sweep(): void {
    const { store, probes, inbox, cfg } = this.d;
    const now = store.now();
    const saved = store.getMeta(META);
    const was = JSON.parse(saved || '{}') as Record<string, Track>;
    const next: Record<string, Track> = {};
    const nobody = this.nobody();
    const on = store.toggle(probes.toggleKey);
    for (const r of on ? this.rules : []) {
      const p = probes.probes.find((x) => x.key === r.probe);
      if (!p) {
        if (!this.told.has(r.probe)) this.broken(`missing-${r.probe}`,
          `${r.probe} ברשימת התקלות שמגיעות ${pre('ל', this.d.mailbox.label('owner'))} כשהמכסה נגמרת, אבל אין בדיקה כזאת באמנות. עד שהרשימה תתוקן, תקלה כזאת לא תגיע.`);
        this.told.add(r.probe);
        continue;
      }
      let t = was[r.probe];
      let what: string | null;
      try { what = r.open(p, probes.ctx); this.told.delete(r.probe); }
      catch (e) {
        if (!this.told.has(r.probe)) {
          store.emit('owner_when_full.failed', cfg.monitoringLeadId, { probe: r.probe, error: (e as Error).message });
          this.broken(`failed-${r.probe}`, `הכלל של ${r.probe} ברשימת התקלות שמגיעות ${pre('ל', this.d.mailbox.label('owner'))} כשהמכסה נגמרת נכשל: ${(e as Error).message}. עד שיתוקן, תקלה חדשה שם לא תגיע.`);
        }
        this.told.add(r.probe);
        if (t) next[r.probe] = t;  // not known: as it was
        continue;
      }
      if (what == null) {
        if (!t?.item) continue;
        t = { ...t, clean: t.clean ?? now };
        if (now - t.clean! >= CLEAN_MS) { this.close(r.probe, 'resolved'); continue; }
        what = t.item!.what;
      } else t = { since: t?.since ?? now, ...(t?.item ? { item: t.item } : {}) };
      if (t.item || (nobody && now - t.since >= (r.afterMs ?? 0))) {
        const body = [what, this.who(nobody, now), `זה התחיל ${whenLocal(t.since, now, this.d.tz())}.`].join('\n');
        const ref = WHEN_FULL_REF + r.probe;
        if (!t.item) {
          inbox.add({ kind: 'incident', urgency: 'urgent', title: r.title, body, from_identity: cfg.monitoringLeadId, ref, dedupe_key: `${ref}:${t.since}` });
        } else if (t.item.body !== body) inbox.updateByRef('incident', ref, { body });
        t.item = { what, body };
      }
      next[r.probe] = t;
    }
    // Off, or gone from the list or the charters: nobody watches it any more.
    for (const k of Object.keys(was)) if (was[k]!.item && !next[k] && !this.watched(k, on)) this.close(k, 'dismissed');
    const text = JSON.stringify(next);
    if (text !== saved) store.setMeta(META, text);
  }

  private watched(key: string, on: boolean): boolean {
    return on && this.rules.some((r) => r.probe === key) && this.d.probes.probes.some((p) => p.key === key);
  }

  /** The second line: that nobody is on it and until when, or that somebody can be again. */
  private who(nobody: boolean, now: number): string {
    if (!nobody) return `המכסה נפתחה, והטיפול חזר ${pre('ל', this.d.mailbox.label(this.d.cfg.monitoringLeadId))}.`;
    const at = this.d.accounts.firstReopen();
    return at == null ? 'אין כרגע עובד שמטפל, אין חשבון Claude מחובר.' : `אין כרגע עובד שמטפל, המכסה נגמרה עד ${whenLocal(at, now, this.d.tz())}.`;
  }
}
