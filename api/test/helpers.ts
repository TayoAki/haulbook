// Shared steps for tests that talk to the API over HTTP.
import { SQL } from 'bun';
import { beforeAll, expect } from 'bun:test';

const json = { 'content-type': 'application/json' };

/**
 * Add an office login the way Settings does, and make it usable with the given password.
 * With email on, the server sends an invitation and the person chooses their own password from its link. Clicking
 * that link is stood in for here: a one-time invitation token is written to the test database and used at once.
 * Without email (or without DATABASE_URL) the server sets the password straight away, as before.
 */
export async function addOfficeLogin(api: string, officeToken: string, u: { name: string; email: string; password: string; confirmExtraSeat?: boolean }) {
  const res = await fetch(`${api}/users`, { method: 'POST', headers: { ...json, authorization: `Bearer ${officeToken}` }, body: JSON.stringify(u) });
  const body = (await res.json().catch(() => null)) as any;
  if (res.status === 201 && body?.pending) await acceptInvitation(api, body.id, u.password);
  return { status: res.status, json: body };
}

/** Stands in for the link in an invitation email: sets the password of a login that is waiting for one. */
export async function acceptInvitation(api: string, userId: string, password: string) {
  const token = `test-${crypto.randomUUID()}`;
  const hash = new Bun.CryptoHasher('sha256').update(token).digest('hex');
  const db = new SQL(Bun.env.DATABASE_URL!);
  try {
    await db`insert into password_resets ("tokenHash", "userId", "expiresAt", kind) values (${hash}, ${userId}, now() + interval '1 hour', 'invite')`;
  } finally {
    await db.close();
  }
  const r = await fetch(`${api}/auth/password/reset`, { method: 'POST', headers: json, body: JSON.stringify({ token, password }) });
  expect(r.status).toBe(200);
}

/**
 * For a test file that runs its own fake map service: start the file with the server's shared map caches empty.
 * Places, routes and nearest cities are cached for every company together, and each test file's fake answers
 * differently (one says roads are 1.15 times the straight line, another 1.25; one labels a city "memphis, tn").
 * Without this, what a file sees depends on which file ran before it. Call it once, at the top of the file.
 */
export function ownMapCaches() {
  beforeAll(async () => {
    if (!Bun.env.DATABASE_URL) return;
    const db = new SQL(Bun.env.DATABASE_URL);
    try {
      for (const table of ['route_cache', 'route_matrix_cache', 'route_cost_cache', 'near_cities', 'places']) await db.unsafe(`delete from ${table}`);
    } finally {
      await db.close();
    }
  });
}
