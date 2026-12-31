// Tool catalogue of the `company` MCP server (B.4, B.3, B.6). Every tool but
// recall is a write: it goes to the local WAL, and is answered with hq's verdict, or {queued:true} when hq does not answer in time (rpc.ts).
import { DEFAULT_NAMES, g, isWrongLanguageTitle, languageReason, wrongLanguageLines, UI_TERMS, uiTermsLine } from '@company/shared';
import type { CompanyNames, OpName, OwnerLanguage } from '@company/shared';

type Schema = Record<string, unknown>;

export interface ToolDef {
  name: OpName | 'recall' | 'request_access' | 'resources' | 'reserve' | 'release';
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, Schema>; required: string[]; additionalProperties: boolean };
}

const s = (description: string): Schema => ({ type: 'string', description });
const strs = (description: string): Schema => ({ type: 'array', items: { type: 'string' }, description });
const oneOf = (values: string[], description: string): Schema => ({ type: 'string', enum: values, description });

function tool(name: ToolDef['name'], description: string, properties: Record<string, Schema>, required: string[]): ToolDef {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

/** The catalogue, its texts naming the owner, the manager and the composer from org.yaml (CompanyNames). */
export function buildTools(n: CompanyNames = DEFAULT_NAMES): ToolDef[] {
  const O = n.owner.name;
  // English pronouns by the owner's gender (names.owner.gender).
  const G = (male: string, female: string) => g(n.owner, male, female);
  const he = G('he', 'she'), He = G('He', 'She'), him = G('him', 'her'), his = G('his', 'her'), himself = G('himself', 'herself');
  // What the interface shows him has no internal term (owner, 08/11). One dictionary: packages/shared/src/ui-terms.json.
  const WORDS = ' no internal terms or acronyms, in ' + his + ' words: ' + uiTermsLine() + '. ';
  const NO_TERMS = ' no internal terms like ' + UI_TERMS.slice(0, 3).map((t) => t.term).join(', ') + '. ';
  // "What to check" (#108): what a finished task still waits for, shown to him until a deploy or his "checked" clears it.
  const awaitingArgs: Record<string, Schema> = {
    awaiting: oneOf(['deploy', 'check', 'verify', 'none'], 'What the task still waits on ' + him + ' for: deploy = merged, waits for GO or a deploy (clears by itself: hq reads what runs in production from `live:` in the project charter, and clears once every part the PR touches runs it; a deploy report that mentions it also clears it), '
      + 'check = already in production and ' + O + ' has to check something ' + himself + ' (clears when ' + he + ' marks "Done"), verify = to check before release, e.g. a TestFlight build, none = nothing, clears. Without it: waits on nothing. '
      + 'check and verify reach ' + him + ' at once as a message in ' + his + ' chat with you, with "Works" and "Doesn\'t work", and "Doesn\'t work" goes to whoever opened the task. deploy never reaches ' + him + ': deploys are combined into one GO request per project (request_go), and after 6 hours with no deploy and no GO request hq reminds you. '
      + 'Only what truly waits on ' + him + ' and blocks: without ' + his + ' check or without the deploy the work is not finished. A suggestion, an "if you like", or anything that can be done without ' + him + ' does not go in awaiting: put it in a tell.'),
    awaiting_note: s('With awaiting: one line in ' + his + ' words, what waits or what to check, opening with what is asked,' + NO_TERMS + 'e.g. "Check on the phone that a photo is sent and shows up in the chat"'),
    pr: s('The merged PR. A full url is best: in a project with several repos a number alone does not say which. Once it runs in production, deploy clears by itself'),
  };

  // Time estimates (estimates.ts): a promise of "X will be ready in Y" goes in these fields, not only in the text. hq keeps the register,
  // answers with the company's calibration in a message, and closes it with the real time.
  const etaArgs: Record<string, Schema> = {
    eta_min: { type: 'number', description: 'Estimate: in how many minutes what is in eta_what will be ready. Or eta_at' },
    eta_at: s('Estimate: at what time it will be ready, HH:MM or a full date and time (ISO). A time with no zone is read in the company\'s time zone (`timezone` in org.yaml, named in your instructions), not the server\'s clock. Or eta_min'),
    eta_kind: oneOf(['small-fix', 'feature', 'investigation', 'report', 'build', 'deploy', 'release'],
      'The kind of work the estimate is for. release = store release or a release chain, deploy = server rollout, build = a build or CI'),
    eta_what: s('What will be ready, one line in the owner\'s language,' + NO_TERMS + 'e.g. "The change is ready for review"'),
    eta_done: { type: 'boolean', description: 'What was promised in eta_what is ready: closes the open estimate with the real time (without eta_what: the latest one)' },
  };

  return [
    tool('show', 'Show the user something in the app, in one of two kinds. '
      + '(1) A document, the default for anything ' + he + ' reads (a report, research, a comparison, a plan, a summary): send only the content, as Markdown, in markdown or in path (an .md file, or a directory with index.md and its images). The app draws it in its one reading design, with a table of contents, so no HTML, no styling and no contents list of your own. ' + He + ' can comment on a section, and the message reaches you with the section\'s name. Kept with no time limit. '
      + 'Start with one # title, then ## and ### sections with short, distinct names. Tables, lists, quotes, code, **bold** and https links work; an image is ![what it shows](file.png) on a line of its own. HTML shows as plain text. '
      + 'When ' + he + ' has to decide on several sections, end each with a line [choice: Take | Leave] (2 to 4 options, in ' + his + ' language): ' + he + ' marks them in the document and sends you all of them together. A single question goes in ask, not here. '
      + '(2) A page, only when ' + he + ' has to see a screen or try something (a mockup, a prototype): free HTML, in html or in path (a file, or a directory with index.html). External requests are blocked by default; navigation and links may reach the network. Deleted 30 days after its last update. '
      + 'Use show instead of publishing under /qa/. With an existing id the same card gets a new version, of the same kind. Read the warnings it returns', {
      markdown: s('A document: its text, when it has no images'),
      path: s('Absolute path to a file, or to a directory with index.md (a document) or index.html (a page), inside the task directory or /tmp'),
      html: s('A page: inline HTML, instead of path'),
      title: s('The title ' + he + ' sees on the card'),
      id: s('An existing artifact to update with a new version'),
      note: s('What changed in this version'),
      network: { type: 'boolean', description: 'Pages only. Default false; true allows network access and marks it on the card' },
    }, ['title']),
    tool('tell', 'Send a message to a teammate by identity. When the message promises a time ("ready in an hour"), record it in the eta_min or eta_at, eta_kind and eta_what fields, not only in the text; '
      + 'hq answers with a suggestion based on how such estimates turn out in practice. When it is ready: eta_done (with eta_what to name which one). '
      + 'A tell to the worker of a closed task is refused at once, with who is responsible for that task.', {
      files: strs('Up to 20 file paths: the task directory, /tmp, or the files of the message you are answering. They are copied into the chat; if it came back queued, keep the sources until acknowledged'),
      to: s('Recipient identity, e.g. "dana"'),
      body: s('Message text'),
      urgency: oneOf(['now', 'next', 'later'], 'now wakes at once (does not cut a running turn), next is the default, later goes to the end of the queue'),
      fyi: { type: 'boolean', description: 'To ' + O + ': a badge only, no sound and no notification. Between workers: does not wake, delivered with the next turn. For an update that asks nothing of the recipient and nobody waits on ("waiting on X", "passed it to Dana"). It does not wake the recipient, '
        + 'and is delivered with its next turn. Not for a question, a request, a "merged" or anything someone waits on' },
      ref: s('Id of the message being answered, e.g. m-8812'),
      new_conversation: { type: 'boolean', description: 'Only for a worker whose request the safeguards stopped, by its manager or the company manager: after a new handoff and the end of its turn, it goes on in a new conversation on its own model. '
        + 'Once for a stop; you get one line with the model it runs on. Do not write in body what was stopped, also not in other words' },
      ...etaArgs,
    }, ['to', 'body']),
    tool('ask', 'Ask ' + O + ' or the manager a question. ' + He + ' sees it as a message in ' + his + ' chat with you: the headline first, buttons from options under it, '
      + 'and the details (question) folded. Whatever ' + he + ' types in that chat while the question is open is the answer.', {
      headline: s('A short first line in ' + his + ' words: what changes for ' + him + ' or what is needed from ' + him + ',' + WORDS
        + 'e.g. "App update: photos in the chat"'),
      question: s('The question with the details (folded under the headline)'),
      blocking: { type: 'boolean', description: 'Whether work stops until answered' },
      options: strs('The answers ' + he + ' can press: give them whenever the answer is one of a few (yes and no, colours, ways to go), 2 to 5, each short and in ' + his + ' language. ' + He + ' can always write something else. Without: only when the answer is free text'),
      ref: s('Context: a related message or task id'),
    }, ['headline', 'question']),
    tool('remember', 'Store knowledge in company memory. When it changes or cancels something already recorded (a decision that was reversed, a fact that is no longer true, "waiting for X" once X is done), '
      + 'first find the old record with recall and name it in replaces: otherwise the next worker gets both and cannot tell which holds. A decision is replaced by whoever may decide it, and what ' + O + ' decided only on ' + his + ' word (put it in quote).', {
      scope: oneOf(['company', 'project', 'personal'], 'Scope'),
      kind: oneOf(['directive', 'lesson', 'decision', 'fact', 'trap', 'command'], 'Kind'),
      text: s('The knowledge itself'),
      quote: s('Verbatim source quote. In a decision: only ' + O + '\'s own words, checked word for word against the message in source'),
      source: s('Source reference, e.g. m-8812'),
      basis: oneOf(['said', 'derived', 'alone'], 'With kind decision, where it comes from: said = ' + O + ' decided it (quote and source), derived = it follows from what ' + he + ' said or decided (source: the message, the decision or dir-…), alone = decided without ' + him + ' (why). '
        + he.charAt(0).toUpperCase() + he.slice(1) + ' sees every decision in the app and can change it, so record only where there was more than one reasonable way and a real doubt between them, and write text, why and rejected in ' + his + ' language and words. What ' + he + ' answers to ask, and a GO, are recorded by hq: do not record them again'),
      why: s('With kind decision: the reason, one or two lines'),
      rejected: s('With kind decision: what else was considered and why not, one or two lines'),
      options: strs('With kind decision: the other ways that were reasonable, up to 5 short texts in ' + his + ' language, e.g. ["Blue", "Green"]. ' + He + ' sees each as a button, and pressing one changes the decision to it, so each must stand by itself and be possible'),
      replaces: strs('Ids of records this one replaces, the ref recall returned (e.g. "noa-1:example-id"). The whole old record leaves recall and the start of a shift, so repeat in text whatever in it still holds. '
        + 'It is kept: recall with its id shows it and what replaced it. Not for memory files (use file) or dir-… directives (a PR to the contract)'),
      restores: strs('Undo: ids of replaced records that are in force again; text says why. If the record that replaced them is wrong, name it in replaces in the same call'),
      review_at: s('YYYY-MM-DD: when to check this again, for what is true only for now (a version, a workaround, "waiting for X"). From that day recall marks the record with review_due; it is not hidden'),
      project: s('Project, when scope=project'),
      domain: s('Domain, when scope=personal'),
      file: s('Update a memory file: a relative path under memory/, e.g. memory/projects/lumo-bot/open-ron.md. Your project\'s registries '
        + '(open-*.md, *-actions.md, customers.md), and the open-*.md of a company team in your domain (memory/company/<team>/), land on main at once; other files go to one rolling PR for review. Do not edit files in the main checkout'),
      mode: oneOf(['append', 'replace'], 'With file: append adds text at the end of the file (default), replace makes text the whole file. '
        + 'Before replace, read the file with recall using the path as query: it comes back whole, including updates still pending, and with base_sha'),
      base_sha: s('With replace on a registry: the base_sha recall returned for the path. If the file changed since, the update does not land and hq sends you the new content'),
    }, ['scope', 'kind', 'text']),
    tool('recall', 'Search company memory. In ONE call pass both a Hebrew and an English phrasing of the same question in `queries` (memory is written in both languages) '
      + '(e.g. ["מספר החירום של ביטוח הבריאות", "health insurance emergency number"]); do not retry with another language. '
      + 'The first item comes with the full record, the rest as snippets. Records that were replaced do not come up; the id of one (replaces) returns it whole, with replaced_by. '
      + 'review_due: its review date passed, so check it before you rely on it, then remember what you found with replaces.', {
      query: s('Search terms or a record id'),
      queries: strs('Reformulations: at least one Hebrew and one English, up to 8, short'),
      scope: s('company | project:<p> | personal:<domain> | archive'),
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max results (default 8)' },
    }, []),
    tool('handoff', 'Shift handoff for the next session: state, decisions and what comes next. A task worker writes one before status done: ' + O + '\'s later questions about the task are answered from it. '
      + 'Facts only, a line each.', {
      state: s('Current state, one line'),
      asked: s('What was asked, with what changed on the way'),
      done: strs('What was done'),
      decisions: strs('Decisions made, each with its reason'),
      rejected: strs('What was tried or considered and dropped, and why'),
      checked: strs('What was checked, how and with what result'),
      not_checked: strs('What was not checked'),
      refs: strs('The PR and the main files'),
      next: strs('Next steps'),
      waiting_on: strs('Who or what it waits on'),
      open_questions: strs('Open questions'),
      warnings: strs('Warnings'),
      confidence: oneOf(['low', 'medium', 'high'], 'Confidence'),
      reason: s('Why handing off, e.g. context, end_of_day'),
      task: s('Task id'),
      new_conversation: { type: 'boolean', description: 'Only when ' + O + ' asked you to go back to your model after the safeguards stopped a request here: when this turn ends, a new conversation starts from this handoff, on the model set for you. '
        + 'Only what is in the handoff goes over: all the open work, who asked for it and how to close it. What was stopped: one general line with the decision about it, not quoted and not in other words' },
    }, ['state']),
    tool('status', 'Update your working status. With state "done" the task closes; always give summary: it is the line ' + O + ' sees under "Since you were here" and "What finished". '
      + 'Without summary ' + he + ' sees only the task title. '
      + 'If something still waits on ' + him + ' (a deploy after approval, or something ' + he + ' must check ' + himself + '), add awaiting and awaiting_note; check or verify reach ' + him + ' as a message in the chat with "Works" and "Doesn\'t work". '
      + 'The task closes when the turn ends, and only if you answered every message ' + O + ' sent you, nothing is left uncommitted in its worktree and its PR is merged. Otherwise hq tells you what is missing and it stays open. '
      + 'A time estimate ("ready in 40 minutes") goes in the eta_min or eta_at, eta_kind and eta_what fields; after done or eta_done it closes with the real time. '
      + 'A time you committed to ("run the tests at 06:00", "check the CI in 20 minutes") goes in wake_at and wake_reason: hq keeps it and wakes you then, also after you rested or your shift rotated. '
      + 'A timer inside the session (CronCreate, ScheduleWakeup, Monitor, a loop in the background) dies when the session rests.', {
      state: s('State, e.g. working | blocked | idle | done. On the second server: needs-local when the task needs an emulator, the browser or the main server itself, and it moves there'),
      note: s('Short note. With blocked: on whom and on what you wait. A team lead that ends a turn waiting for ' + O + '\'s answer to a question asked in plain text sends it: hq then does not wake the lead about a project that stands still'),
      task: s('A task assigned to you that you work on in this session, e.g. "1672": hq binds it to this session (running) and does not open another one for it. '
        + 'Send it once, with state "working", the moment you start on an assigned task that hq has not started for you (you were asked to start now). Refused if the task is not yours or this session is on another open task'),
      summary: s('With done: one line in ' + his + ' words on what changed for ' + him + ', no PR or task numbers.' + WORDS + 'e.g. "Photos in the chat upload from the phone too"'),
      proof: { type: 'array', items: { type: 'object' }, description: 'With done, when the task has "Done when": one item for each, in the same order or with its exact text in check: {proven: true, how: "how you know"} or {proven: false, how: "why not"}. A condition you got later, not in that list, also goes with its text in check. In ' + his + ' words, one line each: ' + he + ' sees it' },
      not_checked: strs('With done: what you did not check, one short line each, in ' + his + ' words, e.g. "Not tried on a real phone". ' + He + ' sees it when the task closes'),
      decisions: { type: 'array', items: { type: 'object' }, description: 'With done: the decisions you made in the task that ' + he + ' might want to change and that are not recorded yet, each {what, basis: "said"|"derived"|"alone", why, rejected, options, quote, source} as in remember. '
        + 'Only where there was more than one reasonable way and a real doubt between them: something asked for that was given up, something ' + he + ' will see or feel, a choice that is hard to go back from. Not how the code is written, and not what was done. In ' + his + ' words, up to 10. [] = there were none, and that is a good answer' },
      stopped: s('With done, only when the work ends on purpose without being finished or merged (dropped, or an experiment): why, one line in ' + his + ' words. Without it hq keeps the task open while files are uncommitted or its PR is not merged'),
      ...awaitingArgs,
      ...etaArgs,
      wake_at: s('When hq wakes you: HH:MM (the next one, in the time zone eta_at is read in), or a date and time. Up to two weeks ahead'),
      wake_reason: s('With wake_at: why, one line in the owner\'s language, e.g. "Run the tests on the device"'),
      wake_cancel: { type: 'boolean', description: 'true cancels the wakes you set' },
    }, ['state']),
    tool('open_team', 'Open a task team: it is queued, a fresh worker starts in a free slot and reports back to you when done. With assignee the task goes to the standing worker whose domain it is: '
      + 'its own worktree and a fresh session, and if that worker is in the middle of another task it waits in their queue. If hq rejects it (e.g. a dormant project or an invalid assignee), the rejection and the reason come back as an error. '
      + 'A task that is part of a larger effort: name starts with the effort\'s name, e.g. "Generic product, phase 4: one app per server". The effort is yours, and your chat is its home. '
      + 'Priority: priority 0-3 (0 most urgent, default 2). Without priority, a name starting with p0 or p1 (also "p0:", or after a space or bracket) gets that priority.', {
      for_owner: { type: 'boolean', description: 'true for a task the user asked for: when done, the summary is sent to the user automatically if you did not report yourself' },
      name: s('The task title, as it appears to ' + him + ' in the tasks tab:' + NO_TERMS + 'Priority goes in priority, not p0 in the title. Part of a larger effort: the effort\'s name first, e.g. "Generic product, phase 4: …"'),
      purpose: s('What exactly to do and how you know it is done'),
      about: s('One line in ' + his + ' words: what the task will change for ' + him + ',' + NO_TERMS + 'e.g. "A notification when a driver does not confirm a ride within 5 minutes". '
        + 'This is what ' + he + ' sees on the task page. The purpose is for the worker and is not shown to ' + him),
      source_kind: oneOf(['quote', 'goal', 'rule'], 'Where the task comes from: quote = the owner asked for it, goal = a goal the owner approved, rule = a standing rule. A task with none of them is a proposal (proposal: true)'),
      source: s('The source itself: with quote, ' + his + ' words as they are and not a retelling; with goal or rule, the goal or the rule in one line. Without a source the task opens and you get a warning'),
      source_ref: s('Where the source is: with quote, the msg_id of ' + his + ' message (several: separated by commas); with goal or rule, e.g. dir-0014 or a memory ref'),
      goal: s('Why the task exists, one line in the owner\'s language: what should be better when it is done. The worker gets it with the source, the related decisions and the tasks beside it, after the purpose'),
      done_when: strs('What must be true when the task is done: 1 to 3 short lines, in plain words ' + he + ' understands, each something that can be checked, e.g. "A photo sent from the phone shows up in the chat". One line is enough for a small task. The worker says for each whether it was proven, and ' + he + ' sees it when the task closes. Without it the task opens and you get a warning'),
      no_code: { type: 'boolean', description: 'true for a task whose result is not code (research, design, an inquiry): no PR is expected, and the worker is told to skip the PR, review and merge steps' },
      proposal: { type: 'boolean', description: 'true for a proposal: the task does not start until ' + O + ' presses "Start" in the tasks tab. For an idea ' + he + ' did not ask for, not for a task ' + he + ' asked for' },
      priority: { type: 'integer', minimum: 0, maximum: 3, description: 'Priority 0-3, 0 most urgent, default 2. Overrides a p0/p1 title prefix' },
      project: s('The project, e.g. agent-company (default: yours)'),
      ref: s('Ticket, e.g. hivecode-app/hive-code#11'),
      repo: s('The checkout from the charter (name), if the project has more than one. Default: the first'),
      domain: s('The part of the project the task is in, e.g. notifications: the worker starts with that domain\'s page, memory/projects/<project>/domains/<domain>.md. '
        + 'Only a domain that has a page (a wrong one is rejected with the list). Several tasks can share a domain at once, when they do not touch the same files. Without: no page'),
      assignee: s('The standing worker of the project whose domain it is, e.g. ido. Without: a temporary worker'),
      members: strs('Identities of the team members'),
      needs: { type: 'array', items: { type: 'string', enum: ['emulator', 'browser', 'main-server'] }, description: 'Only what the second server lacks: emulator (an Android emulator: it has no KVM), browser (the shared browser), main-server (the main server itself: an hq deploy, its state dir, a service that runs there). '
        + 'Code, tests, flutter, docker, building and pushing an image, kubectl, a deploy to dev, the projects\' keys and SOPS are on the second server too, so they are not a need (hq sends such a task first to a server set up with the keys). Without: runs on whichever server has room' },
      engine: { type: 'string', enum: ['claude', 'codex'], description: 'Which engine the worker runs on. Default claude. codex only in a project whose charter turns it on (`codex: { tasks: on-request }`), with no assignee, '
        + 'and for code work with a clear check (tests, typecheck). Not for production, a browser or a conversation. When the Codex quota is used up, hq rejects with the reason and does not fall back to Claude' },
      permission_mode: { type: 'string', enum: ['bypassPermissions', 'auto'], description: 'The permission mode of this task\'s fresh Claude worker, over the default in the work settings. '
        + 'auto: Claude Code checks each action and can block it. Not with assignee or engine codex' },
      model: s('With engine codex only: the Codex model, e.g. gpt-6-astra. Default: the charter\'s'),
    }, ['name', 'purpose']),
    tool('close_team', 'Close a task team: the task closes, its shift stops and the work is preserved. Only its worker, whoever opened it, their manager, the project\'s lead when no one opened it, the worker\'s manager or ' + n.manager.name + '. '
      + 'awaiting and awaiting_note override what the worker marked, and can be set on a task that is already closed: that is how a stuck "waiting for deploy" is cleared (awaiting: none), '
      + 'by the same people or the project\'s lead, since `status` only reaches your own open task.', {
      team: s('The task id (t22), the worker\'s identity (lumo-t22) or its name'),
      reason: s('Reason, sent to the worker before the stop'),
      summary: s('One line in ' + his + ' words on what changed for ' + him + ', no PR or task numbers,' + NO_TERMS + 'e.g. "Michal is on the Lumo Bot team". '
        + 'Overrides what the worker wrote. Give it when the worker gave none, or ' + he + ' sees only the task title'),
      force: { type: 'boolean', description: 'Close even when ' + O + ' is still waiting for an answer from the worker (without it hq warns and does not close)' },
      ...awaitingArgs,
    }, ['team']),
    tool('suspend_team', 'Put a running task aside so a more urgent one that waits for room can start. Its worker finishes the step it is on, writes a handoff and frees its slot (a few minutes at most). '
      + 'The work stays in its worktree and branch, and the task comes back by itself, in the same conversation, when there is room. Prefer the least urgent task and one that just started, not one about to merge. '
      + 'A project\'s lead decides between tasks of the project; between projects, ' + n.manager.name + '. hq rejects with the reason when it would not help.', {
      team: s('The running task to suspend: its id (t22) or the worker\'s identity'),
      for: s('The more urgent task that waits for room (t23). Required unless resume'),
      reason: s('Why, one line for the worker'),
      resume: { type: 'boolean', description: 'End the suspension of `team` early: it comes back as soon as there is room' },
    }, ['team']),
    tool('withdraw_ask', 'Close an ask of yours that was decided another way, so it does not stay in ' + O + '\'s "Needs you" list. The card is removed; no answer is sent. '
      + 'Before you close your task, close the asks you no longer need: one left open passes to whoever is responsible for the task. '
      + 'Only whoever asked, their manager, whoever is responsible for their closed task or ' + n.manager.name + '.', {
      ask: s('The ask id (the ref ask returned, or inbox-<n>)'),
      note: s('Why it closed, one line in the owner\'s language'),
    }, ['ask']),
    tool('withdraw_go', 'Close a GO request of yours that was already decided, so it does not stay in ' + O + '\'s "Needs you" list. '
      + 'approved_in_chat: ' + he + ' approved in the chat (e.g. "go ahead, let\'s fix it") and no tap is needed: message is required, the msg_id of ' + his + ' own message written after the card opened. '
      + 'hq checks the message is really from ' + him + ' and keeps its quote as the evidence for the GO; a message that reads as a refusal does not approve. '
      + 'withdrawn: the request is no longer relevant, the card goes away and no GO is recorded. Only whoever opened the request, their manager or ' + n.manager.name + '. An access request (request_access) is not closed this way.', {
      ref: s('The GO id (the ref request_go returned, or inbox-<n>)'),
      outcome: oneOf(['approved_in_chat', 'withdrawn'], 'approved_in_chat = approved in the chat, withdrawn = cancelled'),
      message: s('With approved_in_chat: the msg_id of ' + O + '\'s message (what is in brackets in the header of the message you got)'),
      note: s('Why, one line in the owner\'s language'),
    }, ['ref', 'outcome']),
    tool('request_go', 'Request a go-ahead before acting. ' + He + ' sees it as a message in ' + his + ' chat with you with an "Approve" button: the headline first, and the details (what) folded. '
      + 'A clear yes or no in the chat (or the button) closes the request; anything else ' + he + ' types reaches you as an ordinary message and the request stays open. If the decision was already made in the chat and ' + he + ' did not tap the card, close it with withdraw_go. Do not close the task while it is open. '
      + 'When the company\'s fault list has something about the same server, component or action, hq adds it to the request and returns it here in `result.past`: read it, and if it changes what you ask, withdraw_go and ask again.', {
      action: oneOf(['release', 'deploy', 'publish', 'run'], 'What you ask to do; sets the title when there is no headline'),
      headline: s('A short first line that says what is asked of ' + him + ': it starts with "Decide whether…" (in the owner\'s language). It is also the notification title.' + WORDS
        + 'e.g. "Decide whether to release the app update: photos in the chat"'),
      what: s('The details: what ships, risk and how to roll back (folded)'),
      pr: s('PR url or number. A full link becomes the "Code change" button on the decision'),
      report: s('Link to the full report (https), if any. The "Full report" button on the decision'),
      risk: oneOf(['low', 'medium', 'high'], 'Risk level'),
      tasks: { type: 'array', items: { type: 'integer' }, description: 'The task ids this GO covers (e.g. [2087, 2089]). A GO that bundles several merged tasks into one release or deploy lists them all here: '
        + 'the text to ' + him + ' has no numbers, and without them each task is reminded as stuck with no GO after 6 hours' },
    }, ['what']),
    tool('compose_home', 'Compose the head of ' + O + '\'s conversations screen: which blocks, in what order and with what wording. Only ' + (n.composer ? `${n.composer.name} and ${n.manager.name}` : n.manager.name) + '. '
      + 'The app draws each block from a fixed component and fills it from live data, so data is referenced by id, and the text is in the owner\'s language,' + WORDS
      + 'The block vocabulary: '
      + 'headline {text} one sentence. What waits on ' + him + ' is shown in its own pinned row at the top of the conversations ("3 need you"), so do not write in it how much waits on ' + him + ' · alert {shift: shift id} a fault with no decision, e.g. a stuck shift · '
      + 'tasks {tasks: [task ids] or "open"} in progress and queued: open tasks with who opened them, who works on them and the state. "open" shows all of them, a list shows specific tasks (e.g. an urgent one) · '
      + 'lanes {projects: [ids]} the day\'s lanes · '
      + 'project {project, note?} two lines · quiet {projects: [ids]} one line at the end, "Also quiet: …", for projects that did not move · people {identities: [ids], caption?} · since {items: [up to 3: a sentence, or {text, task: task id}]}, with task the line leads to the chat with whoever did the task · '
      + 'note {text, icon} a note of yours, icon is a Material Symbol name. Any block can have emphasis: normal|quiet|strong (typography only). '
      + 'Decisions (GO requests, questions, checks, faults with an answer) are not on the home: they are in the "Needs you" row at the top of the conversations, and waiting, asked, awaiting and alert on inbox are not shown (if they come, they are skipped quietly). '
      + 'An unknown block, a missing field or a reference that does not exist is rejected with the reason. What closes disappears by itself. '
      + 'A recipe older than 30 minutes is replaced by hq\'s default. '
      + 'Example: [{"type":"headline","text":"A quiet morning, two tasks running"},'
      + '{"type":"lanes","projects":["agent-company","lumo"]},{"type":"project","project":"lumo","note":"Waiting for approval to release 2.6.10"},'
      + '{"type":"note","text":"Worth checking the 2.6.10 release","icon":"rocket_launch","emphasis":"quiet"}]', {
      blocks: { type: 'array', items: { type: 'object' }, description: 'The blocks, in order' },
      reason: s('Why this composition, one line'),
    }, ['blocks']),
    tool('request_access', 'Run a command on a company server, cluster or database in your name, without holding the keys. hq builds the command itself from closed lists, runs it and returns the output. '
      + 'resource: `kube:<name>` (kubectl in a forced namespace), `ssh:<name>` (a command from a list), `build:<name>` (docker build and push of a commit to the registry of the resource; argv = [repo, full sha, Dockerfile path, full tag, optional context]; returns a digest, and a push is not a deploy) or `hq:query` (SELECT on hq.db). argv: the words of the command, without the prefix (`["get","pods"]`, not `kubectl get pods`). '
      + 'Allowed: get, describe, logs --tail, rollout status|history|restart|undo, set image, scale, delete pod/<name>, exec <pod> -- <command>. Not supported: `-f`, port-forward, apply, an interactive shell. The flags --kubeconfig, --token, --as and `-n` of another namespace are always rejected. '
      + 'Outside production (dev, ci, hq:query) everything runs at once. In production a read runs at once, and every change or exec, every time, reaches ' + O + ' as a card with the exact command: the answer is status pending; carry on with what does not depend on it, and come back with request. '
      + 'Do not know which resource? Do not guess: a name that does not exist comes back unfit, and its hint lists the resources open to the task and the commands allowed on each. '
      + 'A long command comes back after up to 90 seconds with status running and request; keep calling with the same request (the output is kept). A command not on the list comes back unfit with a suggestion: do not try to work around it, and if there is no alternative, `status` with needs-local.', {
      resource: s('kube:<name> | ssh:<name> | build:<name> | hq:query'),
      argv: strs('The words of the command without the prefix, e.g. ["rollout","status","deploy/api","--timeout=5m"]; for hq:query one SQL string'),
      why: s('Why, one line in the owner\'s language: ' + he + ' sees it on the card'),
      request: s('acc-N: continue a request that came back pending or running'),
      cancel: s('acc-N: cancel a request that waits or runs'),
      wait: { type: 'number', description: 'Seconds to wait for the result or approval, up to 100 (default 90)' },
    }, []),
    tool('resources', 'The servers\' resource state, read-only: per machine memory, load and disk, who holds them by project (including unidentified ones with their cgroup or container name), and who waits for room. '
      + 'Call it before a full build, a full `flutter test`, docker or smoke, and after something got stuck on "the server is busy". A part that was not measured says so, and must not be read as healthy. Memory by project is the cgroup\'s anon memory (no page cache), so the sum is close to "used".', {}, []),
    tool('reserve', 'Reserve a place before a heavy command on the shared server: a full build, a full `flutter test`, `docker build`/`compose up` or smoke. hq returns one of three answers: '
      + 'granted (there is room: run it with the line it gives, `company-run --lease <lease> -- <command>`, over ssh when it is on another machine, and the reservation is released by itself when the command ends), '
      + 'queued (no room now: the answer comes back within up to 90 seconds with who holds it, the place in the queue and an estimate; carry on with what does not depend on it and come back with `lease` to keep the same place in the queue) '
      + 'or unavailable (there will be no room, the class is not defined, or your machine has no ssh to the one you asked for; with an alternative). An urgent task (p0) is not overtaken: while one waits to start on the machine because it is loaded, a new reservation of lower priority there waits in the queue behind it, and whoever holds one hears from hq to finish soon or stop and `release` (hq stops nothing itself). '
      + 'Say how long it will take in minutes (default: the class\'s timeout, 30 minutes for the company\'s classes), up to the class\'s upper ceiling (max_minutes in the heavy block of the charter; a class that sets none: 60 minutes); more than that is unavailable, with the reason. '
      + 'Whoever waits sees who holds and the minutes asked. While company-run runs and beats, the reservation is renewed past the minutes asked, up to the upper ceiling, and you hear so once. '
      + 'A reservation is released by itself at the end of the command, at the upper ceiling, when nobody runs under it, and when the shift closes. Long work runs under a reservation too: do not run it without one. '
      + 'A container the command starts (`docker run -d`, `docker compose up -d`) gets the reservation\'s labels and keeps running after it is released: remove it when done (`docker rm -f`, `compose down`), or run what still needs it under a new reservation; hq tells you about one left running without a reservation.', {
      class: s('The class: build | test-full | docker | smoke, or a class the project charter defines in its heavy block'),
      machine: s('The machine (default: your shift\'s), local or a node name'),
      note: s('What you run, one line in the owner\'s language: shown to whoever waits'),
      lease: s('lease-N: continue a lease that came back queued, from the same place in the queue'),
      wait: { type: 'number', description: 'Seconds to wait for a place, up to 100 (default 90)' },
      minutes: { type: 'number', description: 'How long the command will take, in minutes, up to the class\'s upper ceiling (default: the class\'s timeout). The queue and the estimate of whoever waits use it' },
    }, []),
    tool('release', 'Release a reservation (`reserve`) when the place is no longer needed, or leave the queue. Not needed after `company-run`: it releases by itself when the command ends.', {
      lease: s('lease-N, the lease id'),
    }, ['lease']),
    tool('open_ticket', 'Open an issue in a repo.', {
      repo: s('owner/repo'),
      title: s('Title'),
      body: s('Body'),
      labels: strs('Labels'),
    }, ['repo', 'title', 'body']),
  ];
}

/** For validation and tests: the catalogue's shape does not depend on the names. */
export const TOOLS: readonly ToolDef[] = buildTools();

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name as string, t]));

/** Minimal JSON Schema check for our flat schemas. Returns an error or null. */
export function validateArgs(def: ToolDef, args: unknown): string | null {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return 'arguments must be an object';
  const a = args as Record<string, unknown>;
  for (const r of def.inputSchema.required) {
    if (a[r] === undefined || a[r] === null || a[r] === '') return `missing required argument: ${r}`;
  }
  for (const [k, v] of Object.entries(a)) {
    const p = def.inputSchema.properties[k];
    if (!p) return `unknown argument: ${k}`;
    if (v === undefined || v === null) continue;
    switch (p.type) {
      case 'string':
        if (typeof v !== 'string') return `${k} must be a string`;
        if (Array.isArray(p.enum) && !p.enum.includes(v)) return `${k} must be one of ${p.enum.join('|')}`;
        break;
      case 'boolean':
        if (typeof v !== 'boolean') return `${k} must be a boolean`;
        break;
      case 'integer':
        if (!Number.isInteger(v)) return `${k} must be an integer`;
        if (typeof p.minimum === 'number' && (v as number) < p.minimum) return `${k} must be >= ${p.minimum}`;
        if (typeof p.maximum === 'number' && (v as number) > p.maximum) return `${k} must be <= ${p.maximum}`;
        break;
      case 'array':
        if ((p.items as Schema | undefined)?.type === 'object') {
          if (!Array.isArray(v) || v.some((x) => typeof x !== 'object' || x === null || Array.isArray(x))) return `${k} must be an array of objects`;
        } else if ((p.items as Schema | undefined)?.type === 'integer') {
          if (!Array.isArray(v) || v.some((x) => !Number.isInteger(x))) return `${k} must be an array of integers`;
        } else if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return `${k} must be an array of strings`;
        break;
    }
  }
  return null;
}

/** Everything a person reads goes out in the owner's language (dir-0002, #51): message text by line, titles whole.
 *  `open_ticket` is not here: an issue is written to GitHub, and that is English. */
const PERSON_TEXT: Partial<Record<ToolDef['name'], string[]>> = {
  show: ['note'], tell: ['body'], ask: ['question'], withdraw_ask: ['note'], withdraw_go: ['note'], request_go: ['what'], open_team: ['purpose', 'goal'], status: ['stopped'], request_access: ['why'], reserve: ['note'],
};
const PERSON_TITLE: Partial<Record<ToolDef['name'], string[]>> = {
  show: ['title'], open_team: ['name'], ask: ['headline'], request_go: ['headline'],
  tell: ['eta_what'], status: ['awaiting_note', 'eta_what', 'wake_reason'], close_team: ['awaiting_note'],
};
/** compose_home: every text a block shows him (headline, note, caption, since items) is in his language too. */
const BLOCK_TEXT = ['text', 'note', 'caption'];

/** The fixed Hebrew answers hq parses (mailbox.ts MANAGER_DECISION, the caught-fault answers): written as is in any
 *  company, so they are taken out before the language check. */
const FIXED_MARKERS = /החלטתי במקומך\s*[:,\-–]?\s*(?:לטפל|לא עכשיו)?/g;

/** The rewrite request when a field that a person reads is not in the owner's language, else null. */
export function languageProblem(def: ToolDef, args: Record<string, unknown>, language: OwnerLanguage): string | null {
  for (const k of PERSON_TITLE[def.name] ?? []) {
    const v = args[k];
    if (typeof v === 'string' && isWrongLanguageTitle(v, language)) return languageReason(`${def.name}.${k} (title)`, [v], language);
  }
  for (const k of PERSON_TEXT[def.name] ?? []) {
    const v = args[k];
    const bad = typeof v === 'string' ? wrongLanguageLines(v.replace(FIXED_MARKERS, ' '), language) : [];
    if (bad.length) return languageReason(`${def.name}.${k}`, bad, language);
  }
  // The lines he reads when a task closes: what must be true, how it was proven, what was not checked.
  for (const k of ['done_when', 'proof', 'not_checked']) {
    if ((def.name !== 'open_team' && def.name !== 'status') || !Array.isArray(args[k])) continue;
    const texts = (args[k] as unknown[]).flatMap((x) => (x && typeof x === 'object' ? [(x as { how?: unknown }).how, (x as { check?: unknown }).check] : [x])).filter((v): v is string => typeof v === 'string');
    const bad = texts.flatMap((v) => wrongLanguageLines(v, language));
    if (bad.length) return languageReason(`${def.name}.${k}`, bad, language);
  }
  // The owner reads decisions in the app.
  const decisions = def.name === 'remember' && args.kind === 'decision' && args.file === undefined ? [args] : def.name === 'status' && Array.isArray(args.decisions) ? args.decisions as (Record<string, unknown> | null)[] : [];
  for (const d of decisions) {
    const bad = [d?.text, d?.why, d?.rejected].filter((v): v is string => typeof v === 'string').flatMap((v) => wrongLanguageLines(v, language));
    bad.push(...[d?.what, ...(Array.isArray(d?.options) ? d.options as unknown[] : [])].filter((v): v is string => typeof v === 'string' && isWrongLanguageTitle(v, language)));
    if (bad.length) return languageReason(def.name === 'status' ? 'status.decisions' : 'remember (decision)', bad, language);
  }
  if (def.name === 'compose_home' && Array.isArray(args.blocks)) {
    for (const [i, b] of (args.blocks as Record<string, unknown>[]).entries()) {
      const items = Array.isArray(b?.items) ? (b.items as unknown[]).map((x) => (x && typeof x === 'object' ? (x as { text?: unknown }).text : x)) : [];
      const texts = [...BLOCK_TEXT.map((k) => b?.[k]), ...items].filter((v): v is string => typeof v === 'string');
      for (const v of texts) if (isWrongLanguageTitle(v, language)) return languageReason(`compose_home.blocks[${i}]`, [v], language);
    }
  }
  return null;
}
