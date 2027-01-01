# `request_access`: hq runs a command for a worker

A worker may run on a machine that has no keys, no `.env` and no `kubectl`. Instead of copying them there, it calls the `request_access` tool. `hq`, on the main server, builds the command itself from closed lists, runs it and returns the output.

The code: `packages/hq/src/access-policy.ts` (the lists) and `packages/hq/src/access.ts` (approval, running, the log). The tests: `packages/hq/test/access-policy.test.ts` and `packages/hq/test/access.test.ts`.

## The call

| Field | What it is |
|---|---|
| `resource` | `kube:<name>`, `ssh:<name>`, `build:<name>` or `hq:query` |
| `argv` | The words of the command. For `kube` without `kubectl`: `["rollout","status","deploy/api"]`. For `hq:query`, one SQL string |
| `why` | One line in the owner's language. The owner sees it on the card |
| `request`, `cancel` | `acc-N`: go on with a request that came back `pending` or `running`, or cancel it |
| `wait` | Seconds to wait for the result: 90 by default, up to 100 |

The answer has `status` (`done`, `failed`, `running`, `pending`, `denied`, `unfit` or `cancelled`), `output` (the last 200 lines, up to 20,000 characters), `exit_code`, and a `hint` when the command is not on the lists.

**The output is not masked.** A worker that reads a secret sees it, in production too. Put in the catalog only what your workers may read.

## Who approves

| The request | What happens |
|---|---|
| On a resource that is not production, read or write | Runs at once (`auto:non-prod`) |
| A read in production | Runs at once (`auto:read`, or `auto:grant` when the project's charter has a matching `access:` entry) |
| A write or an `exec` in production | A card for the owner with the exact command, every time. An approval runs it once |
| Not on the lists | `unfit`, with a hint. Nothing runs |
| `--kubeconfig`, `--token`, `--as`, `--server`, `-A`, or `-n` of another namespace | `denied`, always |

A resource is production when its `env` is `prod` or missing.

An `access:` entry in a charter's front matter is a record of what the owner already said. It is not needed for a read, and it does not remove the card of a write:

```yaml
access:
  - resource: kube:shop-prod
    verbs: [read]
    quote: "the owner's words"
    date: '2026-01-15'
```

## The catalog

`~/.local/state/agent-company/access/catalog.json` on the main server. It only points at keys that are already on that machine. `hq` reads it again when it changes. An entry that is not whole is not loaded, and the event `access.catalog_problems` says why.

```json
{
  "resources": {
    "kube:shop-dev":  { "type": "kube", "namespace": "shop-dev",  "kubeconfig": "/home/me/.kube/dev.yaml",  "env": "dev",  "projects": ["shop"] },
    "kube:shop-prod": { "type": "kube", "namespace": "shop-prod", "kubeconfig": "/home/me/.kube/prod.yaml", "env": "prod", "projects": ["shop"] },
    "ssh:builder": {
      "type": "ssh", "host": "builder.example.com", "user": "ops", "key": "/home/me/.ssh/builder", "env": "ci",
      "allow": [
        { "argv": ["docker", "images"] },
        { "argv": ["docker", "logs", "--tail=*", "*"] },
        { "argv": ["docker", "restart", "*"], "class": "write" }
      ]
    },
    "build:images": { "type": "build", "registry": "ghcr.io/example/", "env": "registry" },
    "hq:query": { "type": "hq-query", "env": "internal" }
  }
}
```

Write full paths: nothing expands `~` for `kubectl`. With `projects`, only tasks of those projects may use the resource.

### `kube`

The namespace, the kubeconfig and the context come from the catalog, never from the worker.

- **Read:** `get`, `describe`, `logs` (with `--tail`, `--since` or `--limit-bytes`), `top pods`, `rollout status`, `rollout history`.
- **Write:** `rollout restart`, `rollout undo`, `set image`, `scale`, and `delete` of one pod.
- **Exec:** `exec <pod> -- <command>`, not interactive.

`get` and `describe` take a closed list of kinds, secrets and config maps included. `all` is not in it.

### `ssh`

Only what `allow` lists. The first pattern that matches decides the class (`read` by default, `write` or `exec`), so put a narrow read before a wide write.

- A word matches itself. A `*` inside a word stands for safe text, `*` alone is one word, and `**` at the end is all the rest.
- A star never stands for a flag or for `..`. To allow a flag with any value, name it up to the `=`: `--tail=*`.
- Words may have only letters, digits and `._:/=@,+%-`. Free text and flags are allowed only in a `**` that comes after a `--` in the pattern, which is a command that runs inside a pod.
- Every word reaches the other side as one word, as it was written. The remote shell does not interpret it.

**A read query in a pod.** `kubectl … exec <pod> -- psql … -c "<sql>"`, on a pattern of class `exec`, counts as a read when the SQL is one statement that only reads. `hq` runs it in a read-only transaction with a 30-second limit, so PostgreSQL itself refuses a write. Any other `psql` stays an `exec`. With `psql_users` (`{"shop-db": "readonly"}`) a read in the pods of that CloudNativePG cluster (`shop-db-1`, `shop-db-2`) connects as that role, whatever `-U` says.

### `build`

`docker build` and `docker push` of one commit, for a worker that does not hold the registry's login. `scripts/access-build.sh` clones the commit to a temporary directory, builds, pushes, and prints the digest on the last line.

- `argv`: `[repo, full sha, Dockerfile path, tag, optional context]`, for example `["example/shop", "<40 characters>", "deploy/Dockerfile", "ghcr.io/example/shop-api:dev-1a2b3c4"]`.
- The repository belongs to the registry's owner, or is named in `owners`. The script also checks with `gh` that you may push to a repository of someone else.
- The paths are relative, without `..`. The tag is under `registry`, which must start with `ghcr.io/`. The script accepts only a tag under `ghcr.io/<the account gh is signed in as>/`. For another owner, such as an organization, set `COMPANY_BUILD_OWNER` in the environment of `hq`, or `COMPANY_BUILD_REGISTRY` for another path.
- It waits for a place in the `docker` class, like any heavy run. Until there is one, the answer is `pending`.
- A push is not a deploy, so give the resource an `env` other than `prod`.

### `hq:query`

One `SELECT` on `hq.db`, in a process of its own, read only, up to 200 rows and 10 seconds. The tables that hold devices, passkeys, pairing codes, push tokens, accounts and browser handoffs are closed.

## Running and the log

Every command runs as a unit of its own (`company-access-<id>`), so a restart of `hq` does not lose it: the worker comes back with `request`. Up to 6 run at once, for up to 10 minutes each (25 for a build).

The output is in `~/.local/state/agent-company/access/jobs/<id>.log`, up to 1MB. Every request is a row in `access_requests`, with the events `access.requested`, `access.granted`, `access.denied`, `access.unfit`, `access.ran` and `access.revoked`. `GET /api/access?days=7` lists them.
