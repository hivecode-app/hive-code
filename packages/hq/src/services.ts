// Standing services (task 3074): a container a project keeps running on a machine on purpose, one the owner reaches by a
// link, and not the leftover of a task. Declared in its charter (`services:`), never by name in the code (dir-0050). A task
// that updates one starts it under a lease, and the lease ends when the command returns: without this the unreserved watch
// told the project's lead after every update that it was left over (resources.md §32). hq knows the service by its container
// name on its machine: it is not left over, it counts as its project's in the resources picture (dir-0038), and that picture
// says when it is not running.

export interface ServiceDecl {
  /** the container's name, as `docker ps` shows it */
  name: string;
  /** the machine it runs on: an hq machine name (`local`, a node), or hq's own server's host name; null = the charter's `machine` */
  machine: string | null;
  port: number | null;
  /** one line: what it is, for whoever reads the resources picture */
  what: string | null;
}

export interface Service extends ServiceDecl { project: string; machine: string }

/** A container's name (docker's own rule). */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** The `services:` list of a charter. An entry without a container name is dropped, not guessed. */
export function parseServices(v: unknown): ServiceDecl[] {
  const s = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : null);
  const out: ServiceDecl[] = [];
  for (const x of Array.isArray(v) ? v : []) {
    const o = (x ?? {}) as Record<string, unknown>;
    const name = s(o.name);
    if (!name || !NAME.test(name)) continue;
    const port = typeof o.port === 'number' && Number.isInteger(o.port) && o.port > 0 && o.port < 65536 ? o.port : null;
    out.push({ name, machine: s(o.machine), port, what: s(o.what) });
  }
  return out;
}
