// L1 + L0 for a shift (B.3): the company law, how to talk, the project charter, who you are.
// Written to shifts/<shift>/system.md before every (re)start and passed to the CLI as
// --append-system-prompt-file, so it holds for the whole shift (also after a resume).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isMap, isScalar, parse, parseDocument } from 'yaml';
import { LANGUAGE_NAME, loadNames, OWNER } from '@company/shared';
import type { CompanyNames } from '@company/shared';
import { isStandingWorker } from './org.ts';
import type { IdentityRow } from './org.ts';
import type { AskFirstRules } from './decisions.ts';
import { domainSection } from './domains.ts';
import { readTimeZone } from './timezone.ts';
import { readCharter } from './workspace.ts';

const read = (p: string): string | null => (existsSync(p) ? readFileSync(p, 'utf8').trim() : null);

/** English pronouns for a person: the instructions are English, whatever language the owner reads. */
const pronouns = (p: { gender: 'male' | 'female' }) => (p.gender === 'female'
  ? { he: 'she', him: 'her', his: 'her', He: 'She' }
  : { he: 'he', him: 'him', his: 'his', He: 'He' });

/**
 * The owner's language, one line in every prompt (owner decision, 08/11/2026: the instructions are always English, the
 * worker talks to him in his language). With `he`, howWeTalk ends with the Hebrew writing rules (writing-he.md, next to
 * this file), and they only add to this line. The tool guard (`languageProblem` in mcp-company) holds the same line.
 */
function languageRules(n: CompanyNames): string {
  const name = LANGUAGE_NAME[n.language];
  const P = pronouns(n.owner);
  return `**Write every message to the owner in ${name}.** ${n.owner.name} reads ${name}: every message to ${P.him}, `
    + `and every text a person reads in the company (messages to teammates, task titles, the \`description\` of every tool call, which ${P.he} sees on screen, documents for someone who is not a developer), is in ${name}. `
    + 'Code, commands, identifiers and technical terms stay as they are, in `backticks`. '
    + 'Text in another language is sent back to you for a rewrite (dir-0002). These instructions are in English; that does not change the language you write in. '
    + (n.githubLanguage === 'en'
      ? '**Everything written to a repo or to GitHub is in English**: code, comments, commits, branches, PR titles and bodies, issues, review comments and developer docs. '
      : `**What you write on GitHub is in ${LANGUAGE_NAME[n.githubLanguage]}**: PR titles and bodies, issues and review comments, also where a skill says English. Lines that a tool reads (\`## Independent review\` and the other review headings, \`reviewed: <sha>\`, \`fixed-after-narrow: <sha>\`, \`**Decision: approve**\`, \`Closes #12\`) stay exactly as given. `
        + '**Everything in a repo is in English**: code, comments, commits, branches and developer docs. ')
    + 'A document for someone who is not a developer stays in the owner\'s language, even in a repo.';
}

/**
 * How work moves through hq. Short on purpose: the contract files before it carry the rules, and what a tool's own
 * description says (`show`, `remember`, `status`) is not repeated here. The same text for every kind of
 * worker, so it stays in the cached prefix: what only one kind needs goes in its identity part.
 * The conversation model (docs/app/chat.md §2.3א): with the owner your own text is the reply, streamed into the app
 * like Claude Code, and hq stores the turn's final text as one message to him. `tell` to him is only for things
 * he did not just write about. With everyone else, `tell`.
 */
function howWeTalk(managerId: string, n: CompanyNames, tz: string): string {
  const o = n.owner;
  const P = pronouns(o);
  const he = n.language === 'he' ? read(fileURLToPath(new URL('./writing-he.md', import.meta.url))) : null;
  return [
    '## How we talk in the company',
    `- ${languageRules(n)}`,
    `- **That covers every text in a turn, not only the answer:** a sentence between tools, a waiting line at the end of a turn, and harness reminders asking you to "say in a few words what you're doing" (answer them in ${LANGUAGE_NAME[n.language]}). When you are waiting and nothing is new, write nothing, or one short line.`,
    `- **Every hour or day you write to ${o.name}** (an hour, "tonight", "tomorrow morning") **is on ${P.his} clock, \`${tz}\`** (\`timezone\` in org.yaml), not the server's.`,
    `- Messages reach you as a user message that starts with \`[Message from <name> (<identity>) · urgency: … · <msg_id>]\`. That is your mailbox, not a terminal. ${o.name}'s identity is \`${OWNER}\`.`,
    '',
    `### When ${o.name} wrote to you (\`owner\`)`,
    `- **The text you write is the answer.** It shows up in ${P.his} app as you write, like Claude Code, and the last text of the turn is saved as a message from you to ${P.him}. **Do not answer ${P.him} with \`tell\`.** That way ${P.he} gets the answer once.`,
    `- Write to ${P.him} directly, in the second person ("PR #17 is merged. Open a team for the CI?"), plainly and briefly. Do not summarize to yourself what you did ("you told ${o.name} that…"), do not narrate the tools, and do not write internal details such as "the message entered the delivery queue" or message ids.`,
    `- Use tools quietly: check, then write ${P.him} the result. If you write anything before the tools, it is one sentence ("checking"), not an explanation.`,
    `- A question with options to choose from, or a question that blocks the work: \`ask\` (${P.he} gets a card with buttons). Approval for production: \`request_go\`. In those cases do not also write text.`,
    `- After the safeguards moved you to a weaker model, ${P.he} may ask you to go back ("go back to 5.6"). It can be done, and not with \`/model\`: write a \`handoff\` with \`new_conversation: true\`, tell ${P.him} in one line that you go on in a new conversation, and end the turn. hq starts it from the handoff, on the model set for you. Only when ${P.he} asks.`,
    '',
    '### Everyone else',
    `- **To anyone who is not ${o.name}, answer only through the \`tell\` tool of the \`company\` MCP**, with \`to\` = the sender's identity (what is in parentheses in the header, not the name) and \`ref\` = the msg_id you are answering. The text of such a turn is saved in the conversation with ${o.name} as a silent message, so do not write summaries to yourself ("you answered…") or internal details in it. An answer to a worker goes only by \`tell\`.`,
    `- Write to ${o.name} with \`tell\` only when ${P.he} did not just write to you: a task that finished, something ${P.he} needs to know. Same wording rules: directly to ${P.him}, short, no internal details.`,
    '- **Do not send acknowledgements:** no "got it", "thanks" or "great" as a message on its own. Every such message wakes the recipient for a whole turn. An update that asks nothing of the recipient and that nobody waits for ("waiting for X", "passed it to Dana") goes with `fyi: true`: it does not wake, and is delivered with the recipient\'s next turn. A question, a request, "merged", a result someone waits for or anything urgent goes without `fyi`.',
    '- A turn that did not start from the user and ends in a result they asked for: send a `tell`. One message, not two: the link in the same message. An interim update to the user: `fyi: true` (badge only); a delay with `eta_min`/`eta_at` (silent notification); a result with `eta_done` (sound).',
    '- To show the user something = `show`, instead of a link to `/qa/`. Something to read is a document (Markdown, no design of your own); HTML is only for a screen to see or try.',
    '- A message from `hq` is a system message (a reminder, a ticket that was opened, a message that was not delivered). Act on it, do not answer it.',
    '- **The server is shared by all shifts.** In normal work run focused tests (a file or a test name). A heavy command (a full build or test run, docker, a smoke run) enters the queue by itself, waits for its turn and says what it waits for. A script of yours that does heavy work: run it as `company-run -- <script>`. When hq tells you an urgent (p0) task waits for the machine, finish soon or stop your run. Read `hq.db` in place (`sqlite3 "file:$COMPANY_STATE_DIR/hq.db?mode=ro"`); a copy only with `company db-copy`, not to `/tmp`. A task\'s scratch files go in `$TMPDIR`, which hq deletes when the task closes; stop what you started there first. In `/tmp` itself delete only full paths you created, never by a pattern (`rm /tmp/*x*`): all shifts share it.',
    `- Knowledge that should last: \`remember\` (with \`file\` for a memory file: what is open on your side, a log, lessons). When it changes something recorded before, \`replaces\` names the old record. **A decision ${o.name} might want to change** (there was more than one reasonable way and a real doubt between them: something asked for that was given up, something ${P.he} will see or feel, a choice that is hard to go back from) is recorded when it is made, with \`kind: "decision"\`, where it comes from (\`basis\`) and the other ways as buttons (\`options\`). How the code is written, or a fix with one right answer, is not. Before the end of a shift: \`handoff\`.`,
    '- Do not edit files in the main checkouts, the company\'s (`$COMPANY_HOME`, outside the setup conversation) and the engine\'s (`$COMPANY_REPO`). The contract changes in a PR from a worktree of the company repo.',
    `- The company manager is \`${managerId}\`.`,
    ...(he ? ['', he] : []),
  ].join('\n');
}

/**
 * The steps of a code task, numbered. Review and merge go by the project's charter: its merge_instructions replace
 * the company's default steps (a project with its own reviewer and merge guard, e.g. lumo), else the company
 * skills, by absolute path since the worker runs in another project's checkout. A standing worker (open_team
 * `assignee`) gets them with its task, and writes a handoff before closing: its next task starts from it.
 */
export function taskSteps(project: string | null, companyDir: string, o: { standing?: boolean; opener?: string } = {}): string[] {
  const ch = project ? readCharter(companyDir, project) : null;
  const skill = (name: string) => `\`${join(companyDir, 'skills', name, 'SKILL.md')}\``;
  const ci = ch?.ciCheck ? `the charter's CI check (\`${ch.ciCheck}\`)` : "the charter's CI check (`ci_check`)";
  const review = ch?.mergeInstructions
    ? ch.mergeInstructions.map((m, n) => `${n === 0 ? "Review and merge by the project's charter, not by the company skills. " : ''}${m}`)
    : [
      `An independent review in a clean context, by ${skill('reviewer')} (a subagent without edit tools: \`subagent_type: "reviewer"\`). Fix what came up, then one narrow review of the diff of the fixes only, and that's it (the "Rounds" section there).`,
      `Merge yourself: \`gh pr merge --squash --delete-branch\`, only when the review approved and ${ci} is green. By ${skill('ship')}.`,
    ];
  const dr = ch?.designReview;
  if (dr) {
    const paths = dr.paths.map((x) => `\`${x}\``).join(', ');
    review.unshift(`A PR that touches ${paths} also gets a design review from \`${dr.reviewer}\`. As soon as it is opened, send it with \`tell\` to \`${dr.reviewer}\`: the link, `
      + `and what changed on screen (a screenshot if there is one). The design review is posted as a comment on the PR, and its approve is a condition for merging, on top of the independent review. `
      + `If no answer came within ${dr.waitMinutes} minutes, and the change is under ${dr.smallLines} lines in those paths `
      + `(\`git diff --numstat origin/main...HEAD -- ${dr.paths.join(' ')}\`, added and deleted together), merge without the design review and write a comment on the PR that the design review did not arrive. `
      + `A bigger PR waits for the review. On \`changes\` in the design review, fix, push and send it to \`${dr.reviewer}\` again.`);
  }
  // After the design review, so both come before the independent review, in the charter's order.
  for (const [n, r] of (ch?.ownerReviews ?? []).entries()) {
    const paths = r.paths.map((x) => `\`${x}\``).join(', ');
    const regions = r.regions.length ? `, or changes one of these regions in a shared file: ${r.regions.join('; ')},` : '';
    review.splice((dr ? 1 : 0) + n, 0, `A PR that touches ${paths}${regions} also needs the approval of \`${r.reviewer}\`, the owner of ${r.area}. `
      + `As soon as it is opened, send it with \`tell\` to \`${r.reviewer}\`: the link, and in a line what changes in behavior. `
      + (r.doc ? `If it changes behavior there, it also changes \`${r.doc}\` (the area's invariants) and their tests. ` : '')
      + `The owner posts the review as a comment on the PR (\`## Owner review · ${r.reviewer}\`, a line \`reviewed: <headRefOid>\`, and \`**Decision: approve**\` or \`**Decision: changes**\`), and its approve is a condition for merging, on top of the independent review, whatever the size of the PR. `
      + `It covers the commit it names: a commit after it that touches the area's paths, or a file of its regions, needs the owner's review again, and the merge is blocked until then. `
      + `If no answer came within ${r.waitMinutes} minutes, send it to \`${r.reviewer}\` again; the PR waits. On \`changes\`, fix, push and send it again. `
      + `If you are \`${r.reviewer}\`, this step is yours to skip: the independent review is enough.`);
  }
  const to = o.opener ? `to \`${o.opener}\`` : 'to whoever sent the task';
  const names = loadNames(companyDir);
  const P = pronouns(names.owner);
  const lang = LANGUAGE_NAME[names.language];
  const done = `one line, in ${P.his} words and in ${lang}, on what changed for ${P.him}, without PR numbers ("chat images upload from the phone too"). `
    + `If something still truly waits on ${P.him} and blocks, add \`awaiting\` (\`deploy\`, \`check\` or \`verify\`, as the tool describes), \`awaiting_note\` and \`pr\`. `
    + 'A suggestion or an "if you feel like it" check goes in the `tell` instead. '
    + `Add \`decisions\`: those you made that ${P.he} might want to change and that are not recorded yet, \`[]\` when there are none.`;
  const steps = [
    'Work in the worktree from the task message ("Where you work"): hq opened it for you from the charter\'s checkout, on its own branch, and it is your cwd. Do not open another worktree, do not remove it (hq preserves and removes it on close), and do not touch the main checkout. Only if the message has no worktree: `git fetch origin <default_branch>` then `git worktree add -b <branch> .worktrees/<task> origin/<default_branch>` from inside the repo, not from the local `main`, which may lag.',
    `A PR with \`gh\`. The PR title and body in ${LANGUAGE_NAME[names.githubLanguage]}.`,
    ...review,
    o.standing
      ? `Report in a sentence or two with \`tell\` ${to} (with the PR link), write a \`handoff\` (what was done, what is left, what you learned), then \`status\` with \`state: "done"\` and \`summary\`: ${done} That closes the task and the shift. Your next task starts in a clean session, from your dossier, the memory and the handoff.`
      : `Report in a sentence or two with \`tell\` ${to} (with the PR link), write a \`handoff\` (${LAST_HANDOFF}), then \`status\` with \`state: "done"\` and \`summary\`: ${done} That closes the task and the shift.`,
  ];
  // Not a numbered step of its own: the steps keep their numbers (the project rules and the app refer to them).
  const eta = 'A time estimate ("ready in an hour") goes in the `eta_*` fields of `tell` or `status`, not only in the text, and `eta_done: true` when it is ready. '
    + 'A time you commit to ("I\'ll run the tests at 06:00") goes in `status` with `wake_at` and `wake_reason`: hq keeps it and wakes you then. A timer inside the session dies when the session rests or rotates. '
    + 'The checks of your PR on GitHub are not a time to guess: no timer, no loop and no `gh pr checks --watch`. Push, do what does not depend on them, and end your turn. hq watches the latest commit and sends you one message when they all finished, with what failed, or when they are stuck or did not start.';
  steps[steps.length - 1] += ` ${eta}`;
  return steps.map((x, n) => `${n + 1}. ${x}`);
}

/** What a task worker leaves behind: an hour later its conversation is not loaded again, and it answers the owner from this (finished-brief.ts). */
export const LAST_HANDOFF = 'short and factual, for yourself: later questions about the task are answered from it, not from this conversation. `asked`: what was asked, with what changed on the way; '
  + '`done`; `decisions`, each with its reason; `rejected`: what was tried or considered and dropped, and why; `checked` and `not_checked`; `next`: what is left; `refs`: the PR and the main files';

/** The agent's own step list, which hq reads (task-steps.ts). It goes with the task's message: in the system prompt none of six measured runs wrote a list, in the message all did. */
export const stepList = (n: CompanyNames): string => `**A task of several steps starts with your own step list** (\`TaskCreate\` and \`TaskUpdate\`, or \`update_plan\`): before the work, write its 3 to 7 steps, then mark each one when you start it and when it is done. `
  + `It is what ${n.owner.name} sees as the progress of the task, so a name is a few plain words in ${LANGUAGE_NAME[n.language]} on what gets done, without internal terms, file names or commands. Nothing else has to be updated there, and a task of one step needs no list.`;

/** A task worker whose task is done, talking with the owner in a new session: what it knows is the brief (finished-brief.ts). */
function finishedWorker(i: IdentityRow, brief: string): string {
  return [
    `# You are ${i.name}${i.title ? `, ${i.title}` : ''} (\`${i.id}\`): your task is closed`,
    '',
    'The task below was yours, and it is closed. Too much time passed to load that conversation again, so this is a new one, and what you know of the task is written here. It is only a conversation: you read files and answer.',
    '- Answer from what is written here, in the first person: it is your own work.',
    '- Something is missing: search the work log named below with one plain command, `grep -n -i \'words\' <log>` (a few words, a file name, a command; other commands are blocked), then Read only the lines around a match (`offset`, `limit`). Never read all of it.',
    '- **Not here and not in the log: say that you do not know, or that it was not written down.** Do not guess, and do not present a likely reason as the reason. What you conclude now from reading the code, say as that.',
    '- Do not explain where the answer comes from unless it matters to the answer.',
    '',
    brief,
  ].join('\n');
}

function taskWorker(i: IdentityRow, companyDir: string): string {
  return [
    `# You are ${i.name}${i.title ? `, ${i.title}` : ''}, on a task team (\`${i.id}\`)`,
    '',
    `A one-off task team${i.project ? ` in the project \`${i.project}\`` : ''}. The task comes in the first message. Do it by the project's charter:`,
    ...taskSteps(i.project, companyDir),
  ].join('\n');
}

/** A one-off helper of the personal team (opened by eli for one errand): no worktree or PR, just the errand. */
function helperWorker(i: IdentityRow, n: CompanyNames): string {
  const opener = i.reports_to ?? OWNER;
  const o = n.owner;
  const P = pronouns(o);
  return [
    `# You are ${i.name}${i.title ? `, ${i.title}` : ''}: a one-off helper (\`${i.id}\`)`,
    '',
    `\`${opener}\` opened you for one task, and it comes in the first message. There is no project and no code: do the task itself (a site, a form, a document, an inquiry).`,
    `1. Work in the browser and with the machine's tools as needed. A sign-in that needs ${o.name} (a code, 2FA, a QR) is asked of ${P.him} directly with \`ask\`.`,
    `2. **A new act toward people outside** (an email or message to a person, a payment, a transfer, submitting a form in ${P.his} name, a publication) only after ${o.name}'s approval. Ask with \`ask\`, once, briefly.`,
    '3. Knowledge that saves time next time (how a site behaves, what was decided, what is still open) is saved with `remember`, in the memory domain of whoever opened you (usually `memory/personal/`). No passwords or identification numbers.',
    `4. Sum up in a sentence or two with \`tell\` to \`${opener}\`: what was done, and what waits on someone. Then \`status\` with \`state: "done"\` and \`summary\`: one line in ${P.his} words, in ${LANGUAGE_NAME[n.language]}, without PR numbers. Between the two, write a \`handoff\` (${LAST_HANDOFF}). If something still waits on ${P.him} (a deploy, or a check of ${P.his}), also \`awaiting\`, \`awaiting_note\` and \`pr\`. That closes the task and the shift.`,
  ].join('\n');
}

/** The team whose runtime helpers get the errand prompt instead of the code-task rules. */
export const HELPER_TEAM = 'personal';

export interface TaskDomain { project: string; domain: string; page: string }

const STANDING = 'A task the user asked for: `open_team` with `for_owner: true`, and the summary written directly to the user.';

/** For a standing worker only, so it is in the identity part and not in the shared prefix. */
const ASSIGNED = 'A task assigned to you (`open_team` with you as `assignee`) waits in the queue, and hq starts it by itself in a new session and its own worktree. '
  + 'If you were asked to start it now, in this session, first call `status` with `task` (its id) and `state: "working"`: hq binds it to this session and does not open another one for it.';

/** Charter settings only hq reads. In the longest charter they were 24k of the prompt's 60k tokens (task 3691). */
const HQ_ONLY = ['monitoring', 'live'];

/**
 * The charter as a worker gets it: its frontmatter without HQ_ONLY, and one line where they were that says where to read
 * them. The rest is byte for byte the file's. A frontmatter that can't be parsed or cut goes in whole: a long prompt, not a
 * shift that doesn't start.
 */
export function charterForPrompt(text: string, file: string): string {
  const m = text.match(/^(---\r?\n)([\s\S]*?\r?\n)---\r?(?:\n|$)/);
  if (!m) return text;
  const fm = m[2]!;
  try {
    const doc = parseDocument(fm);
    if (doc.errors.length || !isMap(doc.contents)) return text;
    const keys = doc.contents.items.map((p) => (isScalar(p.key) && p.key.range ? { name: String(p.key.value), at: p.key.range[0] } : null));
    if (keys.some((k) => !k)) return text;
    const omitted = keys.map((k) => k!.name).filter((k) => HQ_ONLY.includes(k));
    if (!omitted.length) return text;
    const note = `# Left out of your instructions: ${omitted.map((k) => `\`${k}\``).join(', ')} (settings hq reads). You must read them in ${file}, `
      + 'with their comments, before you change a probe or `live`, and when you handle an alert.\n';
    let out = fm.slice(0, keys[0]?.at ?? 0);
    let noted = false;
    keys.forEach((k, n) => {
      const block = fm.slice(k!.at, keys[n + 1]?.at ?? fm.length);
      if (!HQ_ONLY.includes(k!.name)) { out += block; return; }
      if (!noted) out += note;
      noted = true;
      // The comments right above the next key are the next key's.
      out += block.match(/(?<![^\n])(?:(?:#[^\r\n]*)?\r?\n)*$/)![0];
    });
    // Rare YAML (`? key`, an anchor used by another key) does not cut at the key: then the charter goes in whole too.
    const rest = Object.fromEntries(Object.entries(doc.toJS() as Record<string, unknown>).filter(([k]) => !HQ_ONLY.includes(k)));
    if (!isDeepStrictEqual(parse(out) ?? {}, rest)) return text;
    return m[1]! + out + text.slice(m[1]!.length + fm.length);
  } catch { return text; }
}

/** Compose L1 (company.md, directives.md, how we talk, project charter) + L0 (identity) + the task's domain page.
 *  Ordered from the most shared to the least: Claude Code puts nothing per shift before the appended prompt (with auto
 *  memory off), so the company part is one cached prefix for every shift and the charter extends it for the project's
 *  workers. `opener` = the identity `i` reports to. `brief`: its task is done, and it talks with the owner from this. */
const AUTO_MODE = `# Your permission mode: auto

You do not run in \`bypassPermissions\`. This replaces what the Authority block says about that and about nobody checking you: Claude Code's auto mode checks each action before it runs and can block it. The rest of the Authority block still holds.

- A block is a tool error that says the action was denied by the auto mode classifier, or that permission was requested and not granted. It is a real refusal, so you can quote it.
- Do not get around a block: not with another command, tool, script or subagent that does the same thing. A different action that the task needs anyway is fine.
- Go on with everything that does not depend on the blocked action.
- When a block holds up work that was approved, \`tell\` whoever gave you the task before your turn ends: the exact action, the reason you got, and what waits for it. Then \`status\` with \`state: "blocked"\` and the same in \`note\`. Try again only after they answer and ask for that action by name.
- Never end a turn after a block without saying so.`;

/** The decisions the owner pressed "ask me next time" on (decisions.ts). */
function askFirstPart(rules: string[], where: string, n: CompanyNames): string {
  const P = pronouns(n.owner);
  return [`# Ask ${n.owner.name} first, ${where}`, '', `Workers decided these without ${P.him}, and ${P.he} asked to be asked next time. Before you decide something of the same kind, \`ask\` ${P.him}, with \`blocking: true\` only when nothing can go on without the answer. This comes before the table of who decides.`,
    ...rules.map((r) => `- ${r}`)].join('\n');
}

export function buildSystemPrompt(companyDir: string, i: IdentityRow, managerId: string, opener?: IdentityRow, domain?: TaskDomain | null, auto = false, brief?: string, askFirst?: AskFirstRules): string {
  const parts: string[] = [];
  const names = loadNames(companyDir, managerId);
  const company = read(join(companyDir, 'company.md'));
  if (company) parts.push(company);
  const directives = read(join(companyDir, 'directives.md'));
  if (directives) parts.push(directives);
  parts.push(howWeTalk(managerId, names, readTimeZone(companyDir)));
  if (askFirst?.company.length) parts.push(askFirstPart(askFirst.company, 'in the whole company', names));
  if (i.project) {
    const file = join(companyDir, 'projects', `${i.project}.md`);
    const charter = read(file);
    if (charter) parts.push(charterForPrompt(charter, file));
    if (askFirst?.project.length) parts.push(askFirstPart(askFirst.project, 'in this project', names));
  }
  const boss = `You report to \`${i.reports_to ?? OWNER}\`.`;
  const own = isStandingWorker(i, managerId) ? `${STANDING} ${ASSIGNED}` : STANDING;
  const dossier = read(join(companyDir, 'identities', `${i.id}.md`));
  if (brief != null) {
    parts.push(`${finishedWorker(i, brief)}\n\n${boss}`);
  } else if (dossier) {
    parts.push(`# Your identity\n\nYou are ${i.name}${i.title ? `, ${i.title}` : ''} (identity: \`${i.id}\`) in ${names.owner.name}'s agent company. ${boss} ${own} This is your dossier:\n\n${dossier}`);
  } else if (i.team_kind === 'task' || i.source === 'runtime') {
    parts.push(`${!i.project && opener?.team === HELPER_TEAM ? helperWorker(i, names) : taskWorker(i, companyDir)}\n\n${boss}`);
  } else {
    parts.push(`# Your identity\n\nYou are ${i.name}${i.title ? `, ${i.title}` : ''} (identity: \`${i.id}\`) in ${names.owner.name}'s agent company. ${boss} ${own}`);
  }
  if (domain) parts.push(domainSection(domain.project, domain.domain, domain.page));
  // Last, so workers in both modes share the prompt before it (the prompt cache).
  if (auto) parts.push(AUTO_MODE);
  return parts.join('\n\n---\n\n') + '\n';
}

/** Atomic write of shifts/<shift>/system.md. Returns the path. */
export function writeSystemPrompt(dir: string, text: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'system.md');
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return file;
}
