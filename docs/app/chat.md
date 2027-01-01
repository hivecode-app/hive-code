# The conversation screen

One conversation per worker. A new shift of the same worker continues it. The screen is `packages/app/lib/ui/chat/chat_screen.dart`, the rows are in `packages/app/lib/ui/chat/items.dart`, and the field is in `packages/app/lib/ui/chat/composer.dart`. What a tap opens outside the conversation is in [links.md](links.md).

Code comments cite the sections below by number. Keep the numbers when you edit.

## 1. Structure

From top to bottom:

- **Title bar.** Monogram, name and role. A status line appears only when it says something: offline with the last known state, stopped, or working with the current activity and a "Stop" link. What the line says must always be true, so with no connection it never claims the worker is working. A tap on the title opens the worker's sheet.
- **Finished bar**, for a worker that finished: when, a summary, and a link to the task.
- **The messages.** On a wide screen they sit in a 780px column. A side column opens when there is room (`kChatPanelFrom`), with tabs from `kChatTabsFrom`.
- **Decisions row** (`DecisionsRow`), above the composer. It counts the open questions and GO requests in this conversation (`chatDecisions`), and each tap brings the next one into view and lights it briefly. Tasks to check are not counted.
- **The composer** (section 3). When the owner has chosen to talk only with managers, `TalkThrough` takes its place in the other workers' conversations.

A jump button appears when the view is away from the end or there are unread messages. It shows the unread count, and points up when they are above.

## 2. What appears in the conversation

Every row is a `ChatItem` (section 8).

### 2.1 The owner's message

An outgoing bubble, up to 88% of the width. A quoted message shows as a strip above the text, and images show inside the bubble.

The icon next to the time is the delivery state (`Delivery`), mapped from what hq reports by `mapDelivery`:

| State | Icon | Meaning |
|---|---|---|
| `pendingConnection` | `schedule` | Still on the device, waiting for a connection |
| `queued` | `schedule` | hq has it, and it waits its turn |
| `delivered` | `check` | It reached the worker's session |
| `read` | `done_all` | The worker's turn has read it |
| `handled` | `done_all` | The worker answered it or acted on it |
| `forwarded` | `forward` | It was passed to another worker |
| `failed` | `error` | Not delivered, with "Try again" |

A line under the bubble appears only when there is something to know or do:

- The worker is inside a long tool: "Will arrive when {tool} finishes". After three minutes (`kLongWait`) it also shows the time so far and "Stop now".
- The message was sent for after the current step or the end of the queue: the line says so.
- It was passed on: a link to the message, or to the reply, in the other conversation.
- The server is too busy to bring back a finished worker: the owner chooses to wait or to send it to the lead (`POST /api/messages/:id/busy`).

"Try again" sends the same message id, so hq never stores it twice. A message still on the device can be retracted, and its text and files go back to the composer. The hq backend does not support taking back a message hq already has.

### 2.2 Live state

`LiveIndicator` is the last row, drawn from `LivePhase`. `EngineModel` sets these phases from hq's events:

- `thinking`: a label with moving dots.
- `tool`: the live sentence of the running tool, with elapsed time.
- `writing`: no row. The growing text is the sign, with a caret at its end.
- `idle`: nothing.

### 2.3 The worker's text

`TextBubble`: an incoming bubble with the name and role above it. It may take 92% of the width for long text or code, otherwise 88%.

The text is a subset of Markdown (`packages/app/lib/ui/chat/markdown.dart`): paragraphs, headings, nested lists, quotes, tables that scroll sideways, code blocks, inline code, bold and links. While text streams, an unclosed code fence is drawn as if it were closed, so the layout does not jump. A message over 40 lines folds to 30 with "Read more", but not while it streams.

Rows are cached, so a new token rebuilds only its own bubble. Keep it that way: rebuilding all rows per token is the main cost of a frame.

Cards for the tasks a turn opened (`TaskRefCard`) and for documents appear under the text they belong to.

### 2.3א When the worker's text is the reply

When the owner's message is in a turn, what the worker writes in that turn is the reply. The worker does not need to call `tell`, and the system prompt tells it so (`howWeTalk` in `packages/hq/src/system-prompt.ts`).

**What hq stores** (`onTurnEnd` in `packages/hq/src/mailbox.ts`):

- All text blocks written after the owner's first message in the turn was read are joined with blank lines and stored as one message, `<msg_id>-reply`. Its `ref` is the last of his messages read before the last block, and its `text_ref` is the engine's message id of that block.
- A replay after a restart does not store a second reply, and a turn that ended in an error stores none.
- A turn that was cut on his message (an error, quota, a run that was killed) and the turn `hq` sends back to that work count as one turn. What was written to him before the cut is part of the reply. The sign is `hq`'s message after an account switch or a quota stop (`goesOn`), and the app reads the same ids (`_goesOn` in `packages/app/lib/data/engine_model.dart`).
- `tell`, `ask` and `request_go` in the same turn are separate messages. They do not cut the reply.
- His message becomes `handled` only when something reached him after it was read: text, a tool call or a stored message. A later message that got nothing stays unanswered.
- In a turn he did not start, the final text after the last tool is kept as a quiet note: no alert, not unread, and it answers nothing. If the worker already reached him in that turn with a message, no note is kept. `noteSkip` drops notes that say nothing or are in the wrong language.

**What the app shows:**

- The streamed text and the stored reply are one bubble. The adapter stamps each delta with its message id (`StreamState` in `packages/adapter/src/normalize.ts`), so the final text replaces the streamed one. The app then matches the stored reply by `text_ref` (`streamedAs`) and does not add a second bubble. When the stream is not loaded, the stored message is shown.
- In a turn he is not in, text written after a `tell`, `ask` or `request_go` to him is dropped when the turn ends, because it repeats what he already got. If his message joins the turn, what follows stays.
- When the model's safeguards stop a request, the raw error text is neither stored as a reply nor shown. One plain line says the request was not answered.

Tests: `packages/hq/test/owner-reply.test.ts`.

### 2.4 Tool calls

Consecutive tool calls between two texts are one row, a `ToolGroup`. The app builds its sentence, in `packages/app/lib/data/engine_model.dart`:

- `liveLabel`: what runs now, such as reading a file.
- `summarizeTools`: the finished row, such as how many files were read and commands ran, which failed, and how long it took.
- `toolLabel`, `toolDetail` and `toolIcon`: one line per tool when the row is open.

The row's icon is the outcome: success, error, stopped or running. A group that failed is open when it first appears. All others start folded.

An open row shows one detail per tool (`toolDetail`): the file path, the search pattern, the address, the query or the description. Any other tool shows its label alone. A `Bash` row shows its description instead of the raw command. The command itself is in the details. A tap on a tool line opens the details (`openToolDetails`): a sheet on a phone, a side panel on a wide screen. hq keeps only the start of a long result.

These calls get no row, because their result is already in the conversation or they say nothing to the owner: `tell` to the owner, `ask`, `request_go`, `ToolSearch`, `TodoWrite` and `ExitPlanMode`. Tools used inside a subagent are not shown either.

`mcp__browser__browser_ask_user` becomes a `HandoffCard`, with a button that opens the browser and one that says it is done.

### 2.6 Diff

`DiffBody` draws a unified diff, always left to right. Every changed line has a line number, a `+` or `−` sign and a gentle background. Changed words are bold and underlined, so color is never the only sign. Long lines wrap. `DiffCardView` adds a head with the path, or the number of files, and the count of added and removed lines. Tool details use the same `DiffBody`.

### 2.7 Terminal and tests

`TerminalCard`: the command on one line with a copy button, then the last lines of output. ANSI colors are not drawn. A line that contains `FAIL` is bold instead. A non-zero exit code is written in words.

`TestResultCard`: passed, failed and skipped counts, the duration, and for each failure its name, place and reason.

### 2.8 Questions and GO requests

A question (`AskCard`) and a GO request (`GoCard`) appear in the conversation of the worker that asked. The same item also appears in the waiting list and in the notification, and an answer in any of them closes it in all.

**Question.** The headline is bold, with the whole question under it. The label says whether work is waiting for the answer. The answer buttons are `DecisionKeys`: two sit side by side only when both labels are short, otherwise they stack at full width. Another button lets the owner write a different answer, as a quote of the card. On a wide screen the number keys answer the newest open question.

**GO.** The title, who asks, and the full request, with one button that opens the approval. Every open GO keeps its own button, also when the same worker sent a newer one. `hq` tells the worker which of its requests are still open (`result.open_gos`), and the worker closes the ones it replaced with `withdraw_go`.

**Answering.** A button or a quote of the card answers it. Plain text in that worker's conversation can answer too, and hq decides (`tell` in `packages/hq/src/mailbox.ts`):

- When the worker has exactly one open question, the text is its answer.
- When the worker has one open GO and no open question, only a clear yes approves it. An access request is never approved this way, only on its card.
- Text that quotes something else is about that, and answers nothing that happens to be open.

After an answer the card folds at once to one line, with a few seconds to undo it. A tap opens the whole question again, with the chosen option marked. An answer is not queued while offline.

**Left unanswered.** After 48 hours (`RETURN_AFTER_MS` in `packages/hq/src/inbox.ts`) an item goes back to the manager. A question that blocks nothing then leaves the owner's list. A blocking question or a GO stays until he answers. When a manager decided, the card says so.

`CheckCard` is a finished task the owner should check, with buttons for works, does not work and not relevant.

### 2.11 Code block

`CodeBlock`: always left to right, in a fixed-width font, with the language and a copy button on top. Long lines scroll sideways. A block over 20 lines folds. There is no syntax highlighting.

## 3. Composer

A rounded field that grows up to six lines. Attach and camera are inside it, and the round button beside it is a microphone when the field is empty and send when it is not. On web and desktop, Enter sends. Each conversation keeps its own draft on the device.

**Files.** From the camera, gallery, files or clipboard, up to 20 in one message (`AppStore.maxImages`) and up to `maxImageBytes` each. Images are made smaller unless the owner asks for the original size. Content shared from another app goes through `packages/app/lib/ui/media/share_review.dart`, where the owner chooses the conversation. It then waits in that conversation's composer, so nothing is sent without him seeing it.

**Dictation.** The text goes into the field and is never sent by itself. The recording is kept so a failed transcription can be tried again. The message is marked `dictated`, and hq tells the worker, so it can allow for misheard words.

**When it arrives.** A tap on send always means now. A long press while the worker is busy offers three choices: now, after the current step, and at the end of the queue.

"Now" joins the worker's turn when the running tool finishes. It does not cut the tool. Only a message that asks to stop (`isStopRequest` in `packages/hq/src/mailbox.ts`) may cut a running tool, and only a tool that is safe to cut (`packages/shift-host/src/safe-tools.ts`).

**Stop** is in the title bar, not beside send, so it is not pressed by mistake. It calls `POST /api/shifts/:id/interrupt`. While a command is running, the app asks first and shows the command.

**Finished worker.** The owner chooses whether the message goes to the worker or to its lead, and a line says how long the worker still remembers the conversation.

## 4. Gestures

- **Long press** selects a message and opens the selection bar: quote, copy, select text, ask why, share.
- **Swipe**, in either direction, quotes the message.
- On desktop, text is selected with the mouse.

The quote appears as a strip above the field, and its id goes to hq with the message (`quotedId`). What is written under a quote of an open question or GO is the answer to it. Quoting anything else only points at it.

## 5. Right to left text

Hebrew and English mix in one message, so direction is decided for each line, list item, heading and quote, not for the whole message. The rules are in `packages/app/lib/ui/bidi.dart`:

- `paragraphDirection`: the first strong letter decides, but inline code and addresses do not vote, and a line that starts with an English word and is mostly Hebrew is right to left.
- `isolateLtr`: inside a right to left line, paths, identifiers, versions and numbers with units are isolated, so the punctuation around them stays in place.

Use `Rich` (`packages/app/lib/ui/common.dart`) for text from a worker or the owner, and `ltr()` (`packages/app/lib/theme/tokens.dart`) for a single path or name inside a sentence. Inline code is a background on the text itself and not a separate widget, because a widget breaks the order of the line. Code, diffs and terminal output are always left to right.

Tests: `packages/app/test/bidi_test.dart`, `packages/app/test/bidi_corpus_test.dart` and `packages/app/test/bidi_order_test.dart`.

## 6. Search

Search in a conversation is local, over the items that are loaded. It shows the position among the matches, with up and down buttons, and the match is marked. A match inside a folded run opens the run. `Ctrl+K`, or `Cmd+K`, opens the search of the whole app.

## 7. Loading, reconnect and offline

- **Opening** a conversation loads its messages, its recent events and its cards: `/api/messages`, `/api/events` and `/api/cards`. Live events that arrive meanwhile are held and applied after. The last messages of recent conversations are cached on the device, so they appear before the network answers.
- **Live updates** come on `/ws`. After a reconnect the app asks for everything after the last `seq` it has. `EngineModel` ignores an event with a `seq` it has already applied, so a replay never adds a duplicate. Streaming deltas are live only and are not replayed.
- **Offline**, messages are saved on the device and sent in order, with the same ids, when the connection returns.
- **Position.** The conversation opens at the first unread message. New content never moves what the owner is reading. The view follows the end only when it is already there (`packages/app/lib/ui/chat/chat_scroll.dart`).
- **Read.** A message counts as read when its end was on the screen, or when it filled the screen.

## 8. Item shapes

`ChatItem` is a sealed class in `packages/app/lib/model/models.dart`, with an `id`, a time and a `seq`. The app builds the items. hq serves events, stored messages and cards, not ready rows.

Stored messages become `UserMsg`, `InternalMsg` and `TextMsg`. Engine events become `TextMsg`, `ToolGroup`, `HandoffCard`, `ErrorLine` and `ShiftMarker`. Cards come from `/api/cards`, the inbox and `ask` events. A kind the app does not know becomes an `UnknownItem`, never dropped.

`DiffCard`, `TestResultCard`, `TerminalCard`, `PrCard` and `DecidedCard` are also items. Only the demo data (`packages/app/lib/data/fake_backend.dart`) creates them.

The id's prefix says where an item came from: `t:` engine text, `msg:` a stored message, `g:` a tool group, `ask:`, `go:` and `check:` cards, `shift:` a shift, `r:` an error. Keep ids stable: quotes, search and the scroll position all depend on them.
