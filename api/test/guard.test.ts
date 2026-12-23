// The process-level guard (src/guard.ts): an error that escapes every route must not end the server.
// Each case runs a small program in its own process and checks that it lived to print its last line.
import { describe, expect, test } from 'bun:test';

async function run(program: string) {
  const proc = Bun.spawn([process.execPath, '-e', program], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe' });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { out, code };
}

const GUARD = `import { keepServing } from '../src/guard'; keepServing((what, err) => console.log('LOGGED', what, String(err)));`;
const LAST_LINE = `setTimeout(() => console.log('still serving'), 300);`;

describe('keepServing', () => {
  test('an error thrown inside a timer or socket callback is logged and the process lives', async () => {
    const r = await run(`${GUARD} setTimeout(() => { throw new Error('thrown in a callback'); }, 10); ${LAST_LINE}`);
    expect(r.out).toContain('LOGGED');
    expect(r.out).toContain('thrown in a callback');
    expect(r.out).toContain('still serving');
    expect(r.code).toBe(0);
  });

  test('a rejected promise nobody awaits is logged and the process lives', async () => {
    const r = await run(`${GUARD} Promise.reject(new Error('nobody is listening')); ${LAST_LINE}`);
    expect(r.out).toContain('LOGGED');
    expect(r.out).toContain('nobody is listening');
    expect(r.out).toContain('still serving');
    expect(r.code).toBe(0);
  });
});
