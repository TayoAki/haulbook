// Preloaded for every `bun test` run (api/bunfig.toml). Test files run in one process and share modules, so the API's own
// pool (../src/db), opened by tests that import API modules in-process, is closed once after every file has run.
// The pool connects lazily: closing it when no test used it opens nothing.
import { afterAll } from 'bun:test';

afterAll(async () => {
  if (!Bun.env.DATABASE_URL) return;
  await (await import('../src/db')).sql.close();
});
