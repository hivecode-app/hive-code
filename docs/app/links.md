# What leads where

When a line on a screen has a worker behind it, a tap opens the conversation with that worker, because the owner's next step is usually to ask about it. The rule is in `packages/app/lib/ui/entity_link.dart`, and every screen uses it instead of its own.

## Who a line leads to

`chatTargetOf` picks the worker:

1. The worker on the task. The exception is a task worker whose task is done: its work is over, so the line leads to whoever opened the task.
2. With no such worker, whoever opened the task (`openedBy`).
3. With no known opener, the finished task worker after all.
4. With none of these, the line is not a link.

An id counts only if it belongs to a worker the app knows and can open a conversation with (`canChat`). hq itself has no conversation. `chatTargetOfTicket` applies the rule to a task on the board.

## How a link looks and behaves

`EntityLink` wraps the line:

- No link color and no underline. A press shows a ripple.
- A screen reader hears who the conversation is with.
- With no worker behind the line, it is plain content and does not react.
- A row of its own is at least `kLinkRow` high (48). A line inside a card that has its own tap is at least `kLinkLine` (40). Such lines are stacked, and a near miss should open the card, not another worker.

## What each place opens

| Place | Tap opens |
|---|---|
| "Since" lines on the home (`packages/app/lib/ui/blocks/since.dart`) and "Since your last visit" on the status screen | The conversation, by the rule for a finished task |
| Project card (`packages/app/lib/ui/blocks/project.dart`): the line of a running task | Its worker |
| Project card: the last line of a quiet project | Who did it, by the rule for a finished task |
| Project card: anywhere else | The project |
| Day timeline (`packages/app/lib/ui/blocks/lanes.dart`): a mark | Its details under the chart. A tap on the details opens the conversation, and the close button returns the legend |
| Day timeline: a project's name | The project |
| Task to check (`packages/app/lib/ui/blocks/awaiting.dart`) | The conversation, by the rule for a finished task |
| Open task (`packages/app/lib/ui/blocks/tasks.dart`) and a task row on the project page | The worker on it, or who opened it if it is still in the queue |
| A worker in the people block (`packages/app/lib/ui/blocks/people.dart`) | The conversation |
| A question the owner asked (`packages/app/lib/ui/blocks/asked.dart`) | The conversation, at the message |
| Something that waits for the owner, on the status screen | The page of that item |

A timeline mark that stands for several finished tasks leads to no one, because there is no single worker behind it.

An estimate that has passed opens the conversation with the worker that gave it, at the message where it did (`packages/app/lib/ui/blocks/estimate.dart`).

## Inside a conversation

A row of a message between workers opens the whole message first. From there, the names and the quoted message lead to the other conversations. Everything else that reacts to a tap is in [chat.md](chat.md).

## For whoever writes the home screen

`compose_home` takes each item of a "since" block as a sentence, or as `{text, task}`. Only an item with a `task` can lead to a worker, so give the task when there is one. hq's default home always does.

Tests: `packages/app/test/entity_link_test.dart`.
