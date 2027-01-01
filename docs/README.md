# Documentation

| Guide | |
|---|---|
| [Install](install.md) | Requirements, the installer step by step, pairing, backups |
| [Getting started](getting-started.md) | From the first screen to the first reviewed pull request |
| [Architecture](architecture.md) | How the pieces fit, in one page |
| [Runbook](RUNBOOK.md) | What runs on the server, and what to do when `hq` is slow, the disk fills up or the database has to be restored |
| [Access requests](request-access.md) | How a worker runs a command on a server or a cluster without holding its keys |
| Rules the code keeps | What must stay true in each area, and the test of each rule: [accounts](invariants/accounts.md), [message delivery](invariants/delivery.md), [worktrees](invariants/worktrees.md), [shared resources](invariants/resources.md) |
| The app | [The conversation screen](app/chat.md), [what leads where](app/links.md) |
| [Releasing](releasing.md) | The build on GitHub Actions, the Android signing key, updating a server |
| Decisions | Design decisions and their reasons: [more than one agent engine](decisions/0001-engine-agnostic.md), [the Claude Agent SDK](decisions/0002-claude-agent-sdk.md), [notifications without Firebase](decisions/0003-notifications-without-firebase.md) |
| [FAQ](faq.md) | Plans and usage, permissions, data, platforms |
| [Contributing](../CONTRIBUTING.md) · [Security](../SECURITY.md) · [Changelog](../CHANGELOG.md) | |

Screenshots in these docs come from `packages/app/test/readme_screenshots_test.dart`: the real app, rendered with a sample company. They are golden tests, so CI fails when a screen changes and they fall behind.
