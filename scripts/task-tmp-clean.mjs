#!/usr/bin/env node
// The /tmp/t<N> of one task that closed (task 3209): hq runs it as a child process as it closes the task's worktree, here
// and on a node over ssh (scheduler.ts closeTaskTmp, RemoteWorkspaces.removeTaskTmp): one path in both places, and the
// /proc scan, du and rm of gigabytes never run on hq's event loop. A file of its own, not a flag of disk-clean.mjs: a node
// on an older engine says the file is missing, and does not run a whole cleaning in its place.
//
//   node scripts/task-tmp-clean.mjs <task> --worktree <path> [--tmp <dir>] [--docker <bin>]   → one line of JSON (cleanTaskTmp)
import { cleanTaskTmp } from './disk-clean.mjs';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
console.log(JSON.stringify(await cleanTaskTmp(Number(argv[0]), { worktree: opt('--worktree'), tmp: opt('--tmp'), dockerBin: opt('--docker') })));
