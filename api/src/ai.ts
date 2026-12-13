import { env } from './env';
import { jpegSize, shrinkJpeg } from './images';
import { parseRateCon, pdfText, validate, type RateConFields } from './ratecon';
import { wallTimeToIso } from './stop-zone';

/**
 * Document AI for HaulBook, through OpenRouter (one key, any model, automatic fallbacks).
 * A direct ANTHROPIC_API_KEY still works if OPENROUTER_API_KEY isn't set.
 *
 *  - Rate cons: PDF text + rules first (free, ~8 ms). If the answer doesn't hold together, or the rate con is a
 *    photo or scan, a cheap vision model reads it; if that answer fails the same checks, a strong model retries.
 *  - POD check (signed? readable? a delivery document?): Jev, TypeSafe's decision model (~0.1 s). If Jev isn't
 *    sure either way, a vision model decides.
 *  - Sorting driver scans by type: Jev, from the text the phone read.
 */

type Page = { data: Uint8Array; contentType: string };

export class AiUnavailable extends Error {
  constructor() {
    super('AI document reading is not configured (set OPENROUTER_API_KEY).');
  }
}

export const aiProvider = () => (env.openrouterKey ? 'openrouter' : env.anthropicKey ? 'anthropic' : null);
const OR = env.openrouterBase;
const orHeaders = () => ({
  authorization: `Bearer ${env.openrouterKey}`,
  'content-type': 'application/json',
  'HTTP-Referer': env.publicUrl || 'https://haulbook.app',
  'X-Title': 'HaulBook',
});

// ---------------------------------------------------------------- structured outputs from a vision model

async function viaOpenRouter<T>(models: string[], pages: Page[], prompt: string, schema: object, maxTokens: number) {
  const parts = pages.map((p) => {
    const b64 = Buffer.from(p.data).toString('base64');
    if (p.contentType.includes('pdf')) return { type: 'file', file: { filename: 'document.pdf', file_data: `data:application/pdf;base64,${b64}` } };
    const media = p.contentType.includes('png') ? 'image/png' : p.contentType.includes('webp') ? 'image/webp' : 'image/jpeg';
    return { type: 'image_url', image_url: { url: `data:${media};base64,${b64}` } };
  });
  const res = await fetch(`${OR}/chat/completions`, {
    method: 'POST',
    headers: orHeaders(),
    body: JSON.stringify({
      model: models[0],
      // OpenRouter tries the next model if the first is down or rate-limited.
      ...(models.length > 1 ? { models } : {}),
      messages: [{ role: 'user', content: [...parts, { type: 'text', text: prompt }] }],
      response_format: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema } },
      temperature: 0,
      // Generous: some hosts spend tokens before answering, and a cut-off answer is empty.
      max_tokens: maxTokens,
      usage: { include: true },
    }),
    signal: AbortSignal.timeout(90_000),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${body?.error?.message ?? 'request failed'}`);
  const text = body.choices?.[0]?.message?.content;
  if (!text) throw new Error(`OpenRouter: empty answer from ${body.model ?? models[0]} (${body.choices?.[0]?.finish_reason ?? 'no reason'})`);
  return { data: JSON.parse(text) as T, model: String(body.model ?? models[0]), cost: Number(body.usage?.cost ?? 0) };
}

async function viaAnthropic<T>(pages: Page[], prompt: string, schema: object, maxTokens: number) {
  const blocks = pages.map((p) => {
    const data = Buffer.from(p.data).toString('base64');
    if (p.contentType.includes('pdf')) return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
    const media = p.contentType.includes('png') ? 'image/png' : p.contentType.includes('webp') ? 'image/webp' : 'image/jpeg';
    return { type: 'image', source: { type: 'base64', media_type: media, data } };
  });
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: env.aiModel, max_tokens: maxTokens, messages: [{ role: 'user', content: [...blocks, { type: 'text', text: prompt }] }], output_config: { format: { type: 'json_schema', schema } } }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { content: { type: string; text?: string }[] };
  return { data: JSON.parse(body.content.find((b) => b.type === 'text')?.text ?? '{}') as T, model: env.aiModel, cost: 0 };
}

/** tier "fast" = cheap model (+ fallbacks); "strong" = the stronger model for second tries. */
export async function structured<T>(tier: 'fast' | 'strong', pages: Page[], prompt: string, schema: object, maxTokens = 4000) {
  if (env.openrouterKey) {
    const models = tier === 'fast' ? [env.aiModelFast, ...env.aiFallbackModels] : [env.aiModelStrong, env.aiModelFast];
    return viaOpenRouter<T>([...new Set(models.filter(Boolean))], pages, prompt, schema, maxTokens);
  }
  if (env.anthropicKey) return viaAnthropic<T>(pages, prompt, schema, maxTokens);
  throw new AiUnavailable();
}

// ---------------------------------------------------------------- Jev (System One decision model)

type JevQuestion = { type: 'noul'; instructions: string } | { type: 'choice'; instructions: string; criteria: Record<string, string> };
type JevAnswer = { type: 'noul'; noul: number } | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number };

async function jev(state: string | Record<string, string>, questions: Record<string, JevQuestion>, image?: Uint8Array) {
  const body: any = { model: env.jevModel, state, questions };
  if (image) body.assets = { page: { type: 'image', format: 'jpg', data_base64: Buffer.from(image).toString('base64') } };
  const res = await fetch(`${OR}/systemone`, {
    method: 'POST',
    headers: { ...orHeaders(), ...(image ? { 'TypeSafe-Danger-Zone-Images': 'true' } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.answers) throw new Error(`Jev ${res.status}: ${j?.error?.message ?? 'no answers'}`);
  return j.answers as Record<string, JevAnswer>;
}

/** A Jev image: JPEG only, 280–1568 px a side. Returns null if this page can't go to Jev. */
function jevImage(p: Page) {
  if (!/jpe?g/.test(p.contentType)) return null;
  const small = shrinkJpeg(p.data);
  const s = jpegSize(small);
  return s && s.width >= 280 && s.height >= 280 ? small : null;
}

// ---------------------------------------------------------------- rate confirmations

const FIELDS = ['loadNumber', 'pickupNumber', 'brokerName', 'pickupCity', 'pickupAt', 'deliveryCity', 'deliveryAt', 'rate', 'miles', 'commodity', 'weightLbs', 'pickupAddress', 'deliveryAddress'] as const;
export type RateConField = (typeof FIELDS)[number];

export interface RateCon extends RateConFields {
  lowConfidence: RateConField[];
  /** How it was read: "rules" (PDF text, no AI), or the model that read it. */
  source: string;
  cost: number;
}

const rateConPrompt = (today: Date) => `This is a freight broker's rate confirmation sent to a trucking carrier. Extract the load details.
Rules:
- loadNumber: the broker's load / order / shipment number.
- pickupNumber: the shipper's pickup / PU / confirmation number (not the load number). Empty string if none.
- Cities as "City, ST". pickupCity is the first pickup, deliveryCity the final delivery; any stops in between go in stops, in order. Never repeat the first pickup or the final delivery in stops: a two-stop load has stops = [].
- pickupAddress / deliveryAddress and each stop's address: the facility's street address as printed, "Street, City, ST ZIP". pickupName / deliveryName and each stop's name: the shipper / consignee / facility name. "" if not printed; never the broker's own office address.
- pickupAt / deliveryAt: the scheduled appointment as local time "YYYY-MM-DDTHH:mm" (no timezone). If only a date, use 08:00. Today is ${today.toISOString().slice(0, 10)}; infer the year from it.
- rate: the total agreed carrier pay in US dollars, all in (line haul plus fuel if it is part of the agreed total). Never a detention, layover, TONU or penalty amount.
- fuelSurcharge: the fuel surcharge in dollars when the rate con lists it as its own line that is part of the total rate; 0 if not listed separately.
- deliveryNumber: the consignee's delivery / appointment / PO number the driver gives at delivery (not the load or pickup number). "" if none.
- equipment: the trailer type required: van, reefer, flatbed, step_deck, tanker, power_only or other. "" if not stated.
- temperature: for reefer loads, the setting as printed, like "34°F" or "-10°F to 0°F". "" if none.
- instructions: up to 300 characters of instructions the driver must follow (check-in calls, tarps, seals, lumper, no-touch, appointment rules). Not payment, invoicing or legal terms. "" if none.
- Use "" or 0 for anything the document does not state.
- lowConfidence: list every field you guessed, inferred, or could not read clearly.`;

const str = { type: 'string' }, num = { type: 'number' };
const RATE_CON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    loadNumber: str, pickupNumber: str, brokerName: str, brokerEmail: str, brokerMc: str,
    pickupCity: str, pickupAt: str, deliveryCity: str, deliveryAt: str,
    rate: num, miles: num, commodity: str, weightLbs: num,
    pickupAddress: str, pickupName: str, deliveryAddress: str, deliveryName: str,
    fuelSurcharge: num, deliveryNumber: str, equipment: { type: 'string', enum: ['', 'van', 'reefer', 'flatbed', 'step_deck', 'tanker', 'power_only', 'other'] }, temperature: str, instructions: str,
    stops: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { city: str, type: { type: 'string', enum: ['pickup', 'delivery'] }, address: str, name: str }, required: ['city', 'type', 'address', 'name'] } },
    lowConfidence: { type: 'array', items: { type: 'string', enum: [...FIELDS] } },
  },
  required: ['loadNumber', 'pickupNumber', 'brokerName', 'brokerEmail', 'brokerMc', 'pickupCity', 'pickupAt', 'deliveryCity', 'deliveryAt', 'rate', 'miles', 'commodity', 'weightLbs', 'pickupAddress', 'pickupName', 'deliveryAddress', 'deliveryName', 'fuelSurcharge', 'deliveryNumber', 'equipment', 'temperature', 'instructions', 'stops', 'lowConfidence'],
};

/** Map validate()'s field names onto the form's. */
const asLow = (bad: string[]) => bad.filter((b): b is RateConField => (FIELDS as readonly string[]).includes(b));

/**
 * Read a rate con. Order: PDF text + rules (free) → fast model → strong model, stopping at the first answer that
 * passes validate(). Without any AI key, the rules answer is still returned with its doubtful fields flagged.
 */
export async function readRateCon(pages: Page[], opts: { carrierMc?: string; carrierName?: string; today?: Date } = {}): Promise<RateCon> {
  const today = opts.today ?? new Date();
  // 1. The PDF's own text. Only trusted from a real text layer: phone OCR text is too noisy to skip the AI check.
  let rules: RateConFields | null = null;
  const pdf = pages.find((p) => p.contentType.includes('pdf'));
  if (pdf) {
    const text = await pdfText(pdf.data);
    if (text.replace(/\s/g, '').length > 200) {
      rules = parseRateCon(text, opts.carrierMc, opts.carrierName);
      const bad = validate(rules, today);
      if (!bad.length) return { ...rules, lowConfidence: [], source: 'rules', cost: 0 };
      if (!aiProvider()) return { ...rules, lowConfidence: asLow(bad), source: 'rules', cost: 0 };
    }
  }
  if (!aiProvider()) throw new AiUnavailable();

  // 2. Cheap model, then 3. strong model if the answer doesn't hold together.
  let best: RateCon | null = null;
  let spent = 0;
  for (const tier of ['fast', 'strong'] as const) {
    try {
      const r = await structured<RateConFields & { lowConfidence: RateConField[] }>(tier, pages, rateConPrompt(today), RATE_CON_SCHEMA);
      spent += r.cost;
      const bad = validate(r.data, today);
      const out: RateCon = { ...r.data, stops: r.data.stops ?? [], lowConfidence: [...new Set([...(r.data.lowConfidence ?? []), ...asLow(bad)])], source: r.model, cost: spent };
      if (!bad.length) return out;
      if (!best || bad.length < validate(best, today).length) best = out;
    } catch (e) {
      console.error(`rate con ${tier} model failed`, e);
    }
  }
  if (best) return best;
  if (rules) return { ...rules, lowConfidence: asLow(validate(rules, today)), source: 'rules', cost: spent };
  throw new Error('Could not read the rate confirmation. Fill in the details by hand.');
}

// ---------------------------------------------------------------- POD check

export interface PodCheck {
  isDeliveryDocument: boolean;
  legible: boolean;
  signed: boolean;
  note: string;
  by?: string;
  /** Per page, in the order sent: the printed page number and count, and the receiver's signature block (pagecheck.ts). */
  pages?: PodPageAnswer[];
}

export interface PodPageAnswer { photo: number; pageNumber: number; pageCount: number; receiverSignatureBlock: boolean; receiverSigned: boolean; signatureOnPage: number }

const POD_PAGE_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      photo: { type: 'integer' }, pageNumber: { type: 'integer' }, pageCount: { type: 'integer' },
      receiverSignatureBlock: { type: 'boolean' }, receiverSigned: { type: 'boolean' }, signatureOnPage: { type: 'integer' },
    },
    required: ['photo', 'pageNumber', 'pageCount', 'receiverSignatureBlock', 'receiverSigned', 'signatureOnPage'],
  },
};

const noteFor = (c: Omit<PodCheck, 'note'>) =>
  !c.isDeliveryDocument ? 'This does not look like a delivery receipt' : !c.signed ? 'No receiver signature found' : !c.legible ? 'Page is hard to read' : '';

/**
 * Jev answers yes/no with a probability. A "signed?" answer at or beyond the threshold (default 0.85 / 0.15) is
 * trusted; anything in between goes to a vision model.
 */
export async function checkPod(pages: Page[], ocrText = ''): Promise<PodCheck> {
  if (env.openrouterKey) {
    const img = pages.map(jevImage).find(Boolean);
    if (img) {
      try {
        const a = await jev({ page: 'page' }, {
          delivery: { type: 'noul', instructions: 'Is this page a bill of lading, delivery receipt or proof of delivery?' },
          signed: { type: 'noul', instructions: 'Is there a handwritten or electronic receiver / consignee signature in the delivery section of this document?' },
          legible: { type: 'noul', instructions: 'Could a billing clerk read the load details, consignee and date on this page?' },
        }, img);
        const p = (k: string) => (a[k] as { noul: number }).noul;
        const hi = env.jevThreshold, lo = 1 - env.jevThreshold;
        // "Signed?" decides: in testing Jev scored signed pages 0.73–0.99 and unsigned 0.01–0.02.
        // "A delivery document?" only counts when Jev is sure it is NOT one. Its "legible?" answer tracks the
        // signature rather than the print quality, so readability comes from the phone's text first.
        const signedSure = p('signed') >= hi || p('signed') <= lo;
        const deliverySure = p('delivery') >= 0.5 || p('delivery') <= lo;
        if (signedSure && deliverySure) {
          const text = ocrText.replace(/\s/g, '').length;
          const c = { isDeliveryDocument: p('delivery') > lo, signed: p('signed') >= hi, legible: text ? text > 150 : p('legible') > lo };
          // Not signed: the signature may be on a page we don't have. The vision model reads the page markers.
          if (!c.signed && c.isDeliveryDocument) {
            try { return await visionPodCheck(pages); } catch (e) { console.error('POD page check failed, keeping Jev answer', e); }
          }
          return { ...c, note: noteFor(c), by: 'jev' };
        }
      } catch (e) {
        console.error('Jev POD check failed, using a vision model', e);
      }
    }
  }
  return visionPodCheck(pages);
}

async function visionPodCheck(pages: Page[]): Promise<PodCheck> {
  const r = await structured<PodCheck>('fast', pages, `These are photos of a trucking proof of delivery (a signed bill of lading or delivery receipt) that a factoring company will review.
Answer:
- isDeliveryDocument: is this a bill of lading / delivery receipt / POD?
- legible: could a billing clerk read the load details, consignee and date?
- signed: is there a receiver / consignee signature (handwritten or electronic) in the delivery section?
- note: one short sentence for the office if anything is wrong (e.g. "No receiver signature found", "Page is blurry"), otherwise "".
- pages: one entry per page in the order given (photo = 1, 2, ...; each page of a PDF counts). pageNumber and pageCount: the printed "Page X of Y" / "X/Y" marker (0 if none is printed). receiverSignatureBlock: the page has the receiver / consignee signature area. receiverSigned: someone signed there. signatureOnPage: if the page says the receiver signs on another page ("see page 2"), that page number, else 0.`, {
    type: 'object',
    additionalProperties: false,
    properties: { isDeliveryDocument: { type: 'boolean' }, legible: { type: 'boolean' }, signed: { type: 'boolean' }, note: { type: 'string' }, pages: POD_PAGE_SCHEMA },
    required: ['isDeliveryDocument', 'legible', 'signed', 'note', 'pages'],
  }, 2000);
  return { ...r.data, pages: Array.isArray(r.data.pages) ? r.data.pages : [], by: r.model };
}

// ---------------------------------------------------------------- sorting driver scans

const DOC_CRITERIA: Record<string, string> = {
  pod: 'Signed proof of delivery, or a bill of lading signed by the receiver at delivery',
  bol: 'Bill of lading at pickup, not yet signed for delivery',
  lumper: 'Lumper or unloading receipt',
  scale: 'Scale or weight ticket',
  rate_con: "A broker's rate confirmation",
  other: 'Anything else (fuel receipt, toll, inspection, letter)',
};

/** What kind of paperwork a "scan anything" upload is, from the text the phone read. null if Jev isn't sure. */
export async function classifyDocument(ocrText: string): Promise<{ type: string; confidence: number } | null> {
  if (!env.openrouterKey || ocrText.replace(/\s/g, '').length < 40) return null;
  try {
    const a = await jev(ocrText.slice(0, 6000), { type: { type: 'choice', instructions: 'What kind of trucking paperwork is this?', criteria: DOC_CRITERIA } });
    const ans = a.type as { choice: string; confidence: number };
    return ans.confidence >= env.jevThreshold ? { type: ans.choice, confidence: ans.confidence } : null;
  } catch (e) {
    console.error('Jev classify failed', e);
    return null;
  }
}

/** "2026-12-12T08:00" (the stop's local time, no zone) -> ISO, in the given IANA zone (see stopZone), daylight saving included. */
export function localToIso(s: string, timeZone = 'America/Chicago') {
  return wallTimeToIso(s, timeZone);
}

