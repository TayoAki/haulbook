// Live AI tests: rate con reading (rules → fast → strong) and the POD check (Jev → vision model).
// Needs a server running with OPENROUTER_API_KEY. Skipped unless AI_TESTS=1. Test files come from the rate con benchmark.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

const API = (Bun.env.API_URL ?? 'http://127.0.0.1:3100') + '/v1';
const BENCH = Bun.env.BENCH_DIR ?? '/home/claude/bench';
const on = Bun.env.AI_TESTS === '1' && existsSync(`${BENCH}/data/truth.json`);
const truth: any[] = on ? JSON.parse(readFileSync(`${BENCH}/data/truth.json`, 'utf8')) : [];

async function office() {
  const r = await fetch(`${API}/auth/setup`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupKey: Bun.env.SETUP_KEY ?? 'setup-local', companyName: 'Reed Transport LLC', mcNumber: 'MC 1048837', name: 'AI test', email: `ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'password123' }) });
  return ((await r.json()) as any).token as string;
}
async function readRateCon(token: string, path: string, type: string) {
  const f = new FormData();
  f.append('files', new File([readFileSync(path)], path.split('/').pop()!, { type }));
  const t0 = performance.now();
  const r = await fetch(`${API}/ai/rate-con`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: f });
  return { status: r.status, ms: performance.now() - t0, j: (await r.json()) as any };
}
const day = (iso: string) => new Date(new Date(iso).getTime() + 6 * 36e5).toISOString().slice(0, 10); // back to Central date

describe.skipIf(!on)('rate con reading', () => {
  test('emailed PDF is read from its own text, no AI', async () => {
    const t = await office();
    const want = truth.find((x) => x.file === '09');
    const r = await readRateCon(t, `${BENCH}/data/pdf/09.pdf`, 'application/pdf');
    expect(r.status).toBe(200);
    expect(r.j.source).toBe('rules');
    expect(r.j.fields.loadNumber).toBe(want.loadNumber);
    expect(r.j.fields.rate).toBe(want.rate);
    expect(day(r.j.fields.pickupAt)).toBe(want.pickupDate);
  });
  test('phone photo goes to the vision model', async () => {
    const t = await office();
    const want = truth.find((x) => x.file === '03');
    const r = await readRateCon(t, `${BENCH}/data/photo/03.jpg`, 'image/jpeg');
    expect(r.status).toBe(200);
    expect(r.j.source).not.toBe('rules');
    expect(r.j.fields.loadNumber).toBe(want.loadNumber);
    expect(r.j.fields.rate).toBe(want.rate);
  }, 120_000);
  test('multi-stop rate con returns its extra stops', async () => {
    const t = await office();
    const want = truth.find((x) => x.layout === 'multistop' && x.extraStops === 2) ?? truth.find((x) => x.layout === 'multistop');
    const r = await readRateCon(t, `${BENCH}/data/pdf/${want.file}.pdf`, 'application/pdf');
    expect(r.status).toBe(200);
    expect((r.j.stops ?? []).length).toBe(want.extraStops);
  }, 120_000);
});

describe.skipIf(!on)('POD check', () => {
  for (const [file, signed] of [['signed_photo_2.jpg', true], ['unsigned_photo_2.jpg', false]] as const) {
    test(`${signed ? 'signed' : 'unsigned'} POD is flagged right (Jev)`, async () => {
      const t = await office();
      const l: any = await (await fetch(`${API}/loads`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
        body: JSON.stringify({ loadNumber: `AI-${Math.random().toString(36).slice(2, 7)}`, pickupNumber: 'PU 1', pickupCity: 'Memphis, TN', deliveryCity: 'Chicago, IL', pickupAt: new Date().toISOString(), deliveryAt: new Date(Date.now() + 864e5).toISOString(), rate: 2000 }) })).json();
      const f = new FormData();
      f.append('type', 'pod');
      f.append('ocrText', 'BILL OF LADING BOL 99812 PU 55031 Received in good condition by consignee Receiver signature');
      f.append('files', new File([readFileSync(`${BENCH}/pods/${file}`)], file, { type: 'image/jpeg' }));
      const up = await fetch(`${API}/loads/${l.id}/documents`, { method: 'POST', headers: { authorization: `Bearer ${t}` }, body: f });
      expect(up.status).toBe(201);
      const doc: any = await up.json();
      // The check runs after the upload: poll for it.
      let check: any = null;
      for (let i = 0; i < 60 && !check; i++) {
        await Bun.sleep(500);
        const snap: any = await (await fetch(`${API}/snapshot`, { headers: { authorization: `Bearer ${t}` } })).json();
        check = snap.documents.find((d: any) => d.id === doc.id)?.check ?? null;
      }
      expect(check).not.toBeNull();
      expect(check.signed).toBe(signed);
      expect(check.by).toBe('jev');
    }, 60_000);
  }
});
