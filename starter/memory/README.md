# The company's memory

One memory, shared by the whole company. There are no partitions. What is loaded into each worker is decided by relevance, and everything else is available to every worker through `recall`. Every domain has an **owner** who is responsible for the knowledge in it being correct and up to date. Ownership does not block reading.

**The source of truth is our data, not the transcript.** The transcript is a read-only archive.

## The layers

| Layer | What is in it | Where it is kept |
|---|---|---|
| **L0: identity** | Name, title, personality, role, authority | `company/identities/<id>.md`, `company/org.yaml` |
| **L1: company law** | The Authority block, the directives, the default charter and the project charter | `company/directives.md`, `company/company.md`, `company/projects/<p>.md` |
| **L2: shift** | The last handoff: what I did, what was decided, what the next step is | store |
| **L3: company** | Permanent facts: machines, conventions, the design book | [company/](company/INDEX.md) |
| **L3: project** | Technical lessons, decisions, traps, commands | [projects/](projects/INDEX.md) |
| **L3: domain** | What a worker in one part of a project must know and cannot see in the code: where it lives, decisions, traps, how to check | `projects/<p>/domains/<domain>.md` |
| **L4: archive** | All the transcripts, handoffs and messages | `~/.claude/projects` (read-only), store |

## Domain pages

A task opened with `domain` (`open_team`) starts with that domain's page in its prompt, whole. Everything else is found with `recall`.

- **Short.** It is there on every turn. Over 6,000 characters it is cut.
- **Only what the code does not say.** No description of the files, no summary of the README.
- **The worker updates it** with `remember` and `file`, one line at a time. Only the project's own workers and the manager can write to it, and the next worker sees the line at once. It is written into the file by the `memory-files` automation, in a PR.
- **The team lead** owns the pages: opens one when a second task in the same area repeats a question, and removes what stopped being true.

## Rules

- **Every directory has an `INDEX.md`**: a line per file, with a one-line summary. `company check` fails if a link points to a file that does not exist. A file not listed in the index gets a warning.
- **Facts only.** Every fact has a date ("as of …"). A fact that went stale is marked, not deleted silently.
- **A new decision replaces the old one.** Before you record a change, find the old record with `recall` and name it in `replaces`. It leaves the search and the start of a shift, and stays in the history: `recall` with its id shows it and what replaced it. The whole record is replaced, so repeat what in it still holds. `restores` undoes it.
- **A decision says where it comes from** (`basis`), and goes in the owner's decision log. What counts as one is in [company.md](../company/company.md).
- **True only for now?** Give the record a `review_at` date. From that day it is marked, not hidden: whoever meets it checks it and records what they found.
- **No secrets.** No passwords, tokens, keys, ID numbers or bank accounts. Write where they are, not the value.
- **Write only through `remember`** or a PR.
- **A directive** of the owner is not memory. It goes into `company/directives.md`.
- **A conflict** between two facts becomes a question to the owner, not a silent decision.
