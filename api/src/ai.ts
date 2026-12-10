import { env, has } from './env';

/**
 * Document reading with the Claude API (structured JSON outputs).
 * Two jobs: read a rate confirmation into load fields, and check a proof of delivery.
 */

type Page = { data: Uint8Array; contentType: string };

function contentBlocks(pages: Page[]) {
  return pages.map((p) => {
    const data = Buffer.from(p.data).toString('base64');
    if (p.contentType.includes('pdf')) return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
    const media = p.contentType.includes('png') ? 'image/png' : p.contentType.includes('webp') ? 'image/webp' : 'image/jpeg';
    return { type: 'image', source: { type: 'base64', media_type: media, data } };
  });
}

async function callClaude<T>(pages: Page[], prompt: string, schema: object, maxTokens = 1024): Promise<T> {
  if (!has.ai()) throw new AiUnavailable();
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: env.aiModel,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: [...contentBlocks(pages), { type: 'text', text: prompt }] }],
      output_config: { format: { type: 'json_schema', schema } },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { content: { type: string; text?: string }[] };
  const text = body.content.find((b) => b.type === 'text')?.text ?? '{}';
  return JSON.parse(text) as T;
}

export class AiUnavailable extends Error {
  constructor() {
    super('AI document reading is not configured (set ANTHROPIC_API_KEY).');
  }
}

const FIELDS = ['loadNumber', 'pickupNumber', 'brokerName', 'pickupCity', 'pickupAt', 'deliveryCity', 'deliveryAt', 'rate', 'miles', 'commodity', 'weightLbs'] as const;

export interface RateCon {
  loadNumber: string;
  pickupNumber: string;
  brokerName: string;
  brokerEmail: string;
  brokerMc: string;
  pickupCity: string;
  pickupAt: string;
  deliveryCity: string;
  deliveryAt: string;
  rate: number;
  miles: number;
  commodity: string;
  weightLbs: number;
  lowConfidence: (typeof FIELDS)[number][];
}

export function readRateCon(pages: Page[], today = new Date()) {
  const str = { type: 'string' };
  const num = { type: 'number' };
  return callClaude<RateCon>(
    pages,
    `This is a freight broker's rate confirmation sent to a trucking carrier. Extract the load details.
Rules:
- loadNumber: the broker's load / order / reference number.
- pickupNumber: the shipper's pickup or PU number (not the load number). Empty string if none.
- Cities as "City, ST".
- pickupAt / deliveryAt: the scheduled appointment as local time "YYYY-MM-DDTHH:mm" (no timezone). If only a date, use 08:00. Today is ${today.toISOString().slice(0, 10)}; infer the year from it.
- rate: the total agreed carrier pay in US dollars (line haul including fuel surcharge if it is part of the agreed total).
- Use "" or 0 for anything the document does not state.
- lowConfidence: list every field you guessed, inferred, or could not read clearly.`,
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        loadNumber: str, pickupNumber: str, brokerName: str, brokerEmail: str, brokerMc: str,
        pickupCity: str, pickupAt: str, deliveryCity: str, deliveryAt: str,
        rate: num, miles: num, commodity: str, weightLbs: num,
        lowConfidence: { type: 'array', items: { type: 'string', enum: [...FIELDS] } },
      },
      required: ['loadNumber', 'pickupNumber', 'brokerName', 'brokerEmail', 'brokerMc', 'pickupCity', 'pickupAt', 'deliveryCity', 'deliveryAt', 'rate', 'miles', 'commodity', 'weightLbs', 'lowConfidence'],
    },
  );
}

export interface PodCheck {
  isDeliveryDocument: boolean;
  legible: boolean;
  signed: boolean;
  note: string;
}

export function checkPod(pages: Page[]) {
  return callClaude<PodCheck>(
    pages,
    `These are photos of a trucking proof of delivery (a signed bill of lading or delivery receipt) that a factoring company will review.
Answer:
- isDeliveryDocument: is this a bill of lading / delivery receipt / POD?
- legible: could a billing clerk read the load details, consignee and date?
- signed: is there a receiver / consignee signature (handwritten or electronic) in the delivery section?
- note: one short sentence for the office if anything is wrong (e.g. "No receiver signature found", "Page is blurry"), otherwise "".`,
    {
      type: 'object',
      additionalProperties: false,
      properties: { isDeliveryDocument: { type: 'boolean' }, legible: { type: 'boolean' }, signed: { type: 'boolean' }, note: { type: 'string' } },
      required: ['isDeliveryDocument', 'legible', 'signed', 'note'],
    },
    300,
  );
}

/** "2026-12-12T08:00" (local, no zone) -> ISO. Treats it as US Central if no zone given; the office confirms the time anyway. */
export function localToIso(s: string, tzOffset = '-06:00') {
  if (!s) return '';
  if (/[zZ]|[+-]\d\d:\d\d$/.test(s)) return new Date(s).toISOString();
  const d = new Date(`${s.length === 10 ? `${s}T08:00` : s}:00${tzOffset}`);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}
