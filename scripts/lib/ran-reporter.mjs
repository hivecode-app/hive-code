// A node:test reporter for ci-tests.mjs: a line for each test file that ran. A file with no test in it has no summary of its own.
export default async function* ran(source) {
  for await (const { type, data } of source) {
    if (type === 'test:summary' && data.file) yield `${JSON.stringify({ file: data.file, tests: data.counts.tests, skipped: data.counts.skipped })}\n`;
  }
}
