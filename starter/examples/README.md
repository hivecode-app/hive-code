# Examples to copy

What the manager copies and adapts in the setup conversation ([skills/setup](../company/skills/setup/SKILL.md)), and what any worker copies when adding a project or an identity later. The examples show form, not content: the names, URLs and commands here are made up.

| File | What is in it |
|---|---|
| [org-additions.yaml](org-additions.yaml) | What goes into `company/org.yaml` for every active project: an entry in `projects`, a team, a team lead. And in addition a monitoring team |
| [projects/example-app.md](projects/example-app.md) | A project charter: `checkouts`, `commands`, `ci_check`, a deviation with a reason, and a basic probe |
| [projects/old-site.md](projects/old-site.md) | A charter of a dormant project: no team and no checkouts |
| [identities/aviv.md](identities/aviv.md) | A dossier of a project team lead, with the five sections the check requires |
| [identities/hadar.md](identities/hadar.md) | A dossier of the monitoring team lead |
| [memory/domains/](memory/domains/INDEX.md) | A domain page, for `memory/projects/<p>/domains/`: what a worker in that part of the project must know |

**The probe** sits in the project's charter, in the `monitoring` list. hq's probe-runner runs it when the `prod-probes` automation of the monitoring team lead is on. The simplest kind is `http` (GET, no tokens), as in the example. `tls_valid` checks that an ordinary client accepts the certificate each address serves: `tls_valid: {endpoints: [{host: 203.0.113.7, servername: app.example.com}], min_days: 14}`. The other kinds are described in `packages/hq/src/probes.ts`. A kind `hq` does not know is recorded as "not supported" and is not swallowed silently.

`company check` runs on these examples in the engine's tests (`scripts/check-contract.test.mjs`): they are inserted into the skeleton, and the resulting contract must pass.
