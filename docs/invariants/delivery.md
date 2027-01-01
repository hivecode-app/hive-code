# Message delivery: invariants

What must stay true about messages between workers and the owner. A PR that changes behavior here changes this page too.

Each rule names its test. Without a file name, the test is in [`invariants-delivery.test.ts`](../../packages/hq/test/invariants-delivery.test.ts). Other files are in `packages/hq/test/` unless a path is given. None of them is skipped. Code comments cite rules by number, so keep the numbers.

A message is `queued`, then `delivered` (the worker's CLI accepted it), `seen` (read into the conversation) and `handled` (answered). `failed` is final. hq stores a message before it tries to send it.

## Delivery

**1. An owner's message to a worker whose task is open arrives, or the owner sees that it did not.** A failure is `failed` with a reason in `messages.error`, and an open `delivery_failure` item with the same reason. A shift that ends before it came up writes its reason on the messages waiting for it. The first reason stays: a late `failed` frame does not replace it. A message with no `delivered` after `deliveryTimeoutMs` (60 seconds) gets one retry, which restarts the worker, and then fails.
- Test: `owner message to a worker not done is delivered or visibly failed with a reason`
- Test: `owner message to a worker not done is delivered or visibly failed with a reason: what comes after the failure keeps its reason`, also run with the suffix ` (codexLean)`
- Test: `no delivered in 60s → retry with resurrection (resume) → visible failure in both inboxes` (`mailbox.test.ts`)

**2. Every check for waiting mail agrees.** There is one definition, `pendingFor` in `mailbox.ts`, with `hasPendingMail` for one or more identities. The scheduler, rest wakes, watchdog, rotation, stall watch and suspension use it. These wait:
- `queued`, unless it is `fyi` or parked on quota (rule 14).
- `delivered` to the worker's current shift, while the shift has had no event since. Otherwise a lost read echo would keep an idle worker up.

Rotation leaves out hq's own request for a handoff (`exceptRotate`).
- Test: `every pending-mail check agrees on the same messages` (it finds copies of the old query, not every private check)

**3. No message stays `delivered` after its shift ended.** What was read becomes `seen` and is never sent again. What was not read goes back to `queued` and reaches the next run once, even when no new message comes.
- `--resume` does not bring back what waited in the CLI's queue (`queue_lost_on_crash` in `adapter/contract.yaml`). So when the CLI exits, the host compares its open lines with the transcript, or with the rollout file for Codex. A line found there is reported `started`. One that was accepted but not read is `failed` with `resend`, and hq queues it again. The transcript decides. As a second guard the line goes again under the same uuid: if it had opened a turn of its own after all, for example when the transcript could not be read, Claude skips it, and the worker is idle again. One that joined an open turn, or was merged with other lines, is not skipped, and can then be answered twice. The uuid is kept within one shift: a new shift sends under a new one.
- A host that was killed reports this on its next start. If nobody starts it, hq reads the rest of its log, and only once its unit is gone, because a shift marked `dead` may still be running.
- If the host never said, `delivery-read.ts` decides. For Claude only an answer from the worker counts as read. For Codex, work after the delivery counts too.
- A message lost twice fails visibly. An `fyi` goes back to waiting for a turn. If a Codex turn fails before it read the message and the worker is still up, hq sends it once more to the same shift.
- The brief of a run that ended is closed, because the next run sends its own. After a rest or an account switch the same session goes on, so the brief follows the general rule.
- hq's notes about the shift itself (`nudge-<shift>-`, `rotate-<shift>-`) close quietly with it.
- The host resumes a Claude session only if its transcript exists. Otherwise it starts a new conversation under the same session id.

Tests:
- Test: `no message stays delivered after its shift ended`
- Test: `no message stays delivered after its shift ended: one read without its echo is seen, never sent again`
- Test: `no message stays delivered after its shift ended: what waited in the CLI as it stopped reaches the worker once, what was read does not come back`
- Test: `no message stays delivered after its shift ended: a worker resting on its task is woken by what its CLI never read (#555)`
- Test: `no message stays delivered after its shift ended: an old failed frame in the log decides nothing about what was delivered since`
- Test: `no message stays delivered after its shift ended: hq's own note about the shift closes quietly`
- Test: `no message stays delivered after its shift ended: an account switch keeps the brief its worker never began on`
- Test: `#26: with nobody resuming the worker, the sweep brings it back for the lost message; lost twice, it fails visibly` (`mailbox.test.ts`)
- Test: `hq asks to resume a session that has no transcript: a new conversation, and its first line is taken` (`packages/shift-host/test/lifecycle.test.ts`)
- Test: `a restart after an init with no transcript (killed before the first turn) starts a new conversation` (same file)
- Test: `Codex turn that failed before it read the message: sent once more to the same shift, which is never stopped, then a visible failure` (`stop-resend.test.ts`)
- Test: `a message claude read without our knowing is sent again under its own uuid, and is not answered twice` (`packages/shift-host/test/crash-queue.test.ts`)
- Test: `a message claude skips, because it had read it, is seen and leaves no turn open`, and `while another turn runs, a message claude skips does not end it` (`held-e2e.test.ts`)
- More cases: `stop-resend.test.ts`, `held-e2e.test.ts` (with a real shift-host), and `crash-queue.test.ts` and `codex-queue.test.ts` in `packages/shift-host/test/`.

**4. Only what reached nobody is `message.undelivered`.** A message passed on to the one responsible is `message.forwarded`. A worker's message returned to its sender is `message.bounced`. The error watch does not listen to those two.
- Test: `a successful forward to the responsible worker is not message.undelivered`

**5. Every top-level text the worker writes after reading the owner's message, in that turn, is stored exactly once.** The text is the reply (`<message>-reply`). A `tell`, `ask` or GO request in the same turn is a separate item and cuts nothing. A turn that ended in an error stores no reply. See rule 21 for the other turns.
- Test: `every top-level text of his turn is stored exactly once`

**6. A worker is shown each message once, not in the prime and again on stdin.** The prime (`writePrime` in `shifts.ts`, printed by `packages/hooks/src/prime.ts`) lists only what was read and not handled (`seen`). What is `queued` comes on stdin.
- Test: `a message is shown to the worker once, not in prime and again on stdin`

**7. An `fyi` message does not wake its worker and does not wait forever.** It goes in with the next turn. After `fyiExpireMs` (24 hours) it closes `failed`, with no notice to anyone, because old news may be acted on. hq's own `fyi` notes do not expire. A bare thank-you or receipt between workers is treated as `fyi` (`isBareAck`).
- Test: `an fyi message does not wake its worker and does not wait forever`
- Test: `fyi from hq: wakes nobody, not after a restart nor a send that was cut off, never expires, and goes in with the next turn marked with its age` (`mailbox.test.ts`)

**8. A message to the worker of a closed task does not restart its work, and reaches someone.** The owner's message goes to the one responsible, unless the worker can still talk (rule 22). A worker's message returns to its sender with the reason. System notes close quietly. The one responsible is whoever opened the task, then the project's lead, then the manager (`responsibleFor`).
- Test: `a message to a closed task worker never wakes it, and reaches someone`
- Test: `a message to a closed task never wakes its worker: the close note its CLI never read closes quietly`

**9. The owner's message cuts a running turn only when it asks to stop.** `isStopRequest` recognizes the request, and the host cuts only a tool that is safe to cut. Every other `now` message goes on the wire as `next`, because the CLI ends the open turn on a `now` line.
- Test: `his message cuts a running turn only when it asks to stop`
- Test: `` only his stop request asks the host to stop the worker if safe; what it waits for reaches the app; every other `now` goes in as `next` `` (`mailbox.test.ts`)

**10. A failure item closes once the message reached its worker after all.** That is a late ack of the same id, or a later message to the same worker that carries it: by `ref`, or by quoting its opening (at least 20 characters, not by hq). On a late ack the message stays `failed`, hq logs `message.late_ack`, and a sender that was told of the failure hears that it arrived.
- Test: `a failure card closes once the message reached its worker after all`

**11. A worker's `tell` to the worker of a closed task is refused by the tool, in the same turn.** The refusal names the one responsible and says to open a new team. Messages from the owner and hq are not refused, nor is the manager's message on a question that was escalated to it. If hq does not answer the check within 2 seconds, the message is sent and bounces as in rule 8.
- Test: `a tell to a closed task worker is refused by the tool, in the same turn`

**12. A wake the worker set is sent at its time, even with other mail waiting.** It is kept in hq's database, so it survives a rest and a new shift.
- Only hq's own rest wake waits for pending mail, or for the owner's answer to the worker's question. The question about a fallen model (`model-low-…`) does not hold it (`ASKER_WAITS` in `inbox.ts`).
- If no turn took the wake within 10 minutes, whoever opened the task hears it once, never the owner. A wake that `failed` is passed on at the next sweep.
- If Claude refused the wake's turn for quota, it goes again under a new id (`requeue`).
- While the task is suspended, the wake waits.

Tests:
- Test: `a worker's wake is sent at its time, also with a message waiting`
- Test: `a wake read without its echo (Codex never sends one) is taken, not escalated; one that failed reaches the opener at once` (`wakes.test.ts`)
- Test: `a wake whose turn Claude refused for quota was not taken: it goes again under a new id, and the opener hears when` (`wakes.test.ts`)
- Test: `the rest wake waits for his answer to a question, but not for the one about a fallen model` (`wakes.test.ts`)
- Test: `with the question about a fallen model open, his words in the chat still go where they would; with a ref they answer it` (`asks-inbox.test.ts`)

## Quota

**13. A message for an idle live shift on a blocked account is not sent there while another account is open.** The shift comes up on the open account in the same session, and the message is delivered there (`leaveBlocked` in `accounts.ts`). This holds with the `accounts` automation off. If the move fails, the shift is stopped and hq wakes it on the open account.
- Test: `a message for a live shift on a blocked account brings it up on an open account, same session, the automation off too` (`invariants-accounts.test.ts`)
- Test: `a live shift on a blocked account whose move fails is stopped and comes up on the open account, never a turn there` (same file)

**14. When the meter shows every account blocked, messages are still delivered.** A real refusal shows as the run's error. A message parks only when another account is open, the move to it failed, and stopping the shift failed too. It then stays `queued` with an `error` that starts with `חונה על מכסה` (parked on quota). It is not a failure and does not count as waiting mail (rule 2). `retryParked` tries it again.
- Test: `every account blocked by the meter: a message still goes into a turn, nothing parks` (`invariants-accounts.test.ts`)
- Parking itself has no test of its own. `park` and `retryParked` in `mailbox.ts` keep it.

## Closing a task, questions and GO requests

**15. What reaches a task worker as its task closes is acted on or passed on.** `status` with `done` does not close the task while a message that asks something was not taken before the call. The worker hears why, acts, and calls `done` again.
- "Taken" is measured by when the worker began on the message, not by when it was written. A message delivered after the shift's last echo sits in the CLI's queue behind the turn. With no echo (Codex), only what was delivered after the call counts as not taken.
- In the close itself, rule 8 applies. An answer or GO is forwarded with the task, what the card asked and its links.
- An unanswered message from the owner, or an open GO request, also keeps the task open.

Tests:
- Test: `what reaches a task worker as it closes is acted on or passed on, never lost`
- Test: `#118: a turn that ends without answering him keeps the task open, and the worker hears what he waits for` (`owner-waiting.test.ts`)
- Test: `status done while its GO request is open: refused in the call` (`op-reply.test.ts`)

**16. Words the owner writes under a quote are about what was quoted.** A quote of anything else answers no question and decides no GO, even if only one is open, and `withdraw_go` does not accept it as approval. A quote of the question or the GO itself is about that card, even when others are open. Only a clear yes or no closes a GO. Without a quote, the words answer the worker's one open question. If no question is open, a clear yes approves its one open GO.
- `pointsAt` in `mailbox.ts` is the one place that decides this. It reads `quote`, then `ref` (a `task-<n>` ref is not a quote), then a body that starts with `>`. A reply from a notification in an app that does not name the item (an `app-<uuid>` id) answers nothing.
- An access request is never decided by words in the chat.

Tests:
- Test: `words he wrote under a quote answer only what he quoted`
- Test: `a reply typed in a notification, from an app that does not say which, answers nothing else`
- Test: `quoting the question or the GO itself answers it, also when others are open`

**17. A message sent twice with the same `msg_id` changes nothing the second time, also across a restart.** If the first one became an answer, the resend returns that answer and is not decided again. Every path in `tell` that turns a message into an answer must go through `answerOnce`, which records the `msg_id` in `answered_by_message` in the same transaction.
- While `hq` starts, a message sent to it waits until the shifts of before are held again. One whose client gave up meanwhile is not begun, and the client sends it again under the same id.
- Test: `a message sent twice changes nothing after the first time, also across a restart of hq (#749)`
- Test: `a start: the port answers reads while the nodes are still asked and the first fill has not run; what writes waits for the shifts` (`load-paths.test.ts`)

**18. A question that is open when its asker's task ends passes to the one responsible.** They hear it once. If they close too, it goes on to the next one.
- The question does not change, and none closes by itself. Who gets the answer is decided when the answer comes. An answer the asker never took before the close is forwarded with its question.
- Every way a task ends must go through `taskEnded` in `scheduler.ts`. It passes on open GO requests too.
- `withdraw_ask` and `withdraw_go` share one rule (`mayClose`): the asker, their manager, the company manager, or the one responsible for a closed task. Whoever would have had the answer to a withdrawn question is told.

Tests:
- Test: `a question open when its task ends passes to the one responsible, however the task ended`
- Test: `a question open when its task ends: a shift that died mid-task keeps it, one read after the close passes on`
- Test: `a question passed to a task worker that closes too goes on to the next one responsible`
- Test: `an answer its asker never took before the close reaches the one responsible with the question it answers`
- Test: `a question is closed only by its asker, their manager, whoever is responsible for its closed task, or the company manager`
- Test: `the manager decides an escalated question of a closed worker, and the one responsible hears the decision`

## Conversations

**19. A new conversation after a safeguards stop does not get from hq again what was stopped.** It goes on from the `handoff` (`fresh-conversation.ts`). The brief is not sent again, and what the old conversation read appears in the prime by id only.
- What is still waiting, or was read after the `handoff` and left open, is delivered whole (`carryOver`). With no echo, the delivery time decides.
- It starts only on request, once per stop: from the owner, the worker's manager or the company manager. The worker's own request counts only if the owner wrote to it after the stop.
- Another stop after the `handoff` asks for a new one.
- What hq writes to the owner in the worker's name (about this, or about a quota stop) is not the worker's answer. Queries that look for one use `OWN_WORDS` in `inbox.ts`.

Tests, all in `fresh-conversation.test.ts`:
- Test: `a task goes on in the new conversation: it stays running, its brief is not sent again, and closing it does not quote what he wrote before the stop`
- Test: `what hq tells him about it, in the worker's name, does not answer what he asked the worker`
- Test: `a message read with no echo goes over by when it was delivered: before the handoff by id only, after it whole`
- Test: `a host that never reported its exit: what came after the handoff and may not have been read goes over whole, what came before it by id only`
- Test: `a stop after the handoff was written: another handoff is asked for before the new conversation starts`

**20. A dictated message reaches its worker marked as dictated, on every path.** The mark is the field `messages.dictated`, never part of the text. `envelope` adds the note for the worker, and the prime writes `(dictated)` after the sender. A new path that turns a message into an answer must pass the field on.
- Test: `a dictated message reaches its worker marked, on every way it can take, and the mark is never in its text` (`dictate-live.test.ts`)

**21. A turn answers only the owner's messages that were read in it, or in the cut turn it goes on with.** A turn goes on with a cut one when it read `hq`'s message that sends the worker back to that work (`goesOn`: after an account switch or a quota stop), right after turns that ended in an error or whose run was killed. Then his messages from there are answered here, with what was already written to him before the cut. `_goesOn` in `engine_model.dart` goes by the same ids, so the two change together. No other turn reaches back. A message left over from a turn that ended in an error stays unanswered, and a later turn's text is not its reply. A message read after the last thing that reached the owner stays unanswered too. In a turn the owner did not start, the final text is kept as a quiet `note`, which alerts nobody and answers nothing. No note is kept if the turn already sent the owner a message, or if the text is empty, a bare waiting line or in the wrong language. Tests, all in `owner-reply.test.ts`:
- Test: `his message left from an errored turn does not make a later, unrelated turn a reply`
- Test: `his message read after all the text of the turn is not what the reply answers: it stays unanswered`
- Test: `a note answers nothing: his message waiting from an errored turn stays unanswered`
- Test: `the quota ran out on his message, and the turn after the account switch asks and answers: its text is the reply`
- Test: `a turn cut on purpose or by an error after a card to him: the turn that goes on is the reply, on the end of a quota stop too`
- Test: `a run killed on his message, with no result: the turn hq sent on is the reply, one a teammate opened is not`
- Test: `an old message of his, its turn's result pruned: neither a teammate's turn nor one hq sends on after a rest answers it`

**22. The owner can still talk to a finished worker, and nobody else can.** The worker comes up for conversation only. If it cannot (`chatRefusal`: it never ran, ran on Codex or ran on another machine), or breaks off before answering, the message goes to the one responsible. If the server is too busy, the message waits until the owner chooses between waiting and the one responsible. Tests, all in `finished-chat.test.ts`:
- Test: `his message brings the same session up, to talk only and with nothing of its request changed; then it is finished again`
- Test: `others do not bring it up, nor reach it while it talks with him`
- Test: `it breaks off before it answered: a dead process or a turn that failed passes on what he wrote`
- Test: `the server is busy: he sends it to the lead, at once or after he chose to wait, and the other message goes on waiting`

**23. Workers' messages that can wait are gathered, so a standing worker is woken once for all of them.** The first goes at once. Those that follow within `gatherMs` (10 minutes) go in together, or earlier with any other turn. The owner's messages, `now` messages, answers, escalations and replies to what the recipient sent are never held (`heldUntil`). Tests, both in `mailbox.test.ts`:
- Test: `a worker's message that can wait: the first goes at once, what follows inside the window goes in together`
- Test: `a gathered message rides along with a shift that comes up, and with a turn already running`

**24. Mail to a suspended worker waits for its return, without failing.** Only the owner's message wakes it, and the task stays suspended.
- Test: `mail to a suspended worker: the owner is answered at once and it stays suspended; the rest waits for its return` (`suspend.test.ts`)

## Files of this area

- In `packages/hq/src/`: `mailbox.ts`, `asked.ts`, `delivery-read.ts`, `wakes.ts`, `fresh-conversation.ts`, the end of a shift and `writePrime` in `shifts.ts`, and `delivery_failure` in `inbox.ts`.
- `packages/hooks/src/prime.ts`, `packages/mcp-company/src/tools.ts` (`tell`, `ask`, `withdraw_ask`, `withdraw_go`), `packages/shared/src/shift-protocol.ts` and `packages/shift-host/src/host.ts` (the delivery states).
- `packages/app/lib/data/engine_model.dart`: which streamed text the app keeps.
