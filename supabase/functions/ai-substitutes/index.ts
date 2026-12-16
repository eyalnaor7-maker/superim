// ai-substitutes v7: AI-guided live supermarket search + dual-winner scoring (closest match + best value).
// Modes:
//   1. { quota: true } -> returns remaining daily quota.
//   2. { mode: 'plan_queries', items, unknown } -> generates 2 human-shopper Hebrew search queries per missing item.
//   3. { items, unknown, liveCandidates? } -> merges live in-stock candidates with DB ai_candidates_v3,
//      scores 0..100 via Gemini, picks Winner 1 (closest) + Winner 2 (best_value), auto-saves new products/store_products,
//      and saves dual winners to public.substitutes (never overwriting approved catalog substitutes).
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';

const DAILY_LIMIT = 3;
const MIN_AI_SCORE = 60;
const BEST_VALUE_MIN_SCORE = 70;
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const STORES = ['shufersal', 'rami_levy', 'victory', 'machsanei_hashuk'];
const POPUP_STORE: Record<string, string> = {
  shufersal: 'shufersal',
  ramiLevy: 'rami_levy',
  rami_levy: 'rami_levy',
  victory: 'victory',
  machsaneiHashuk: 'machsanei_hashuk',
  machsanei_hashuk: 'machsanei_hashuk',
};

type LiveStoreOffer = { store: string; storeCode: string | null; price: number };
type Cand = {
  barcode: string;
  name: string;
  stores: string;
  unit_qty?: number | null;
  unit_type?: string | null;
  pre_score?: number | null;
  isLive?: boolean;
  minPrice?: number | null;
  pricePer100?: number | null;
  liveOffers?: LiveStoreOffer[];
};
type ScoredPick = {
  barcode: string;
  score: number;
  reason: string;
  role: 'closest' | 'best_value';
};

// Lightweight Hebrew pack-size parser (mirrors unit_pricing.js for server-side price-per-100 calculation).
const MULTI_RE = /(\d+(?:\.\d+)?)\s*[*×xX]\s*(\d+(?:\.\d+)?)\s*(ק["״']{0,2}ג|קילו(?:גרם)?|גרם|גר['׳]?|ג['׳]?|מ["״']{0,2}ל|מל|ליטר|ל['׳]|יח(?:ידות|ידה|['׳])?|kg|gr|g|ml|l|pcs?|units?)?(?=$|[\s,.)\-\/])/i;
const UNIT_FIRST_MULTI_RE = /(\d+(?:\.\d+)?)\s*(ק["״']{0,2}ג|קילו(?:גרם)?|גרם|גר['׳]?|ג['׳]?|מ["״']{0,2}ל|מל|ליטר|ל['׳]|kg|gr|g|ml|l)\s*[*×xX]\s*(\d+(?:\.\d+)?)(?=$|[\s,.)\-\/])/i;
const WEIGHT_VOL_RE = /(?:^|[\s,(/\-])(\d+(?:\.\d+)?)\s*(ק["״']{0,2}ג|קילו(?:גרם)?|גרם|גר['׳]?|ג['׳]|מ["״']{0,2}ל|מל|ליטר|ל['׳]|kg|gr|g|ml|l)(?=$|[\s,.)\-\/])/i;
const ATTACHED_G_RE = /(?:^|[\s,(/\-])(\d+(?:\.\d+)?)ג(?=$|[\s,.)\-\/])/;
const COUNT_RE = /(?:^|[\s,(/\-])(\d+(?:\.\d+)?)\s*(יחידות|יחידה|יח['׳]?|טבליות|קפסולות|שקיות|גלילים|pcs?|units?)(?=$|[\s,.)\-\/])/i;

function normUnitToken(raw: string): { unit: 'g' | 'ml' | 'unit'; mult: number } | null {
  const u = String(raw || '').trim().toLowerCase().replace(/["״''׳]/g, '');
  if (!u) return null;
  if (u === 'קג' || u === 'קילו' || u === 'קילוגרם' || u === 'kg') return { unit: 'g', mult: 1000 };
  if (u === 'גרם' || u === 'גר' || u === 'ג' || u === 'g' || u === 'gr') return { unit: 'g', mult: 1 };
  if (u === 'ליטר' || u === 'ל' || u === 'l') return { unit: 'ml', mult: 1000 };
  if (u === 'מל' || u === 'ml') return { unit: 'ml', mult: 1 };
  if (/^(יח|יחידה|יחידות|טבליות|קפסולות|שקיות|גלילים|pc|pcs|unit|units)$/.test(u)) return { unit: 'unit', mult: 1 };
  return null;
}

function parseUnitInfo(name: string): { qty: number; unit: 'g' | 'ml' | 'unit' } | null {
  const text = String(name || '').trim();
  if (!text) return null;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  let m = text.match(UNIT_FIRST_MULTI_RE);
  if (m) {
    const a = parseFloat(m[1]), b = parseFloat(m[3]), norm = normUnitToken(m[2]);
    if (a > 0 && b > 0 && norm) return { qty: round(a * b * norm.mult), unit: norm.unit };
  }
  m = text.match(MULTI_RE);
  if (m) {
    const a = parseFloat(m[1]), b = parseFloat(m[2]);
    const norm = m[3] ? normUnitToken(m[3]) : { unit: 'g' as const, mult: 1 };
    if (a > 0 && b > 0 && norm) return { qty: round(a * b * norm.mult), unit: norm.unit };
  }
  m = text.match(WEIGHT_VOL_RE) || text.match(ATTACHED_G_RE);
  if (m) {
    const val = parseFloat(m[1]);
    const norm = m[2] ? normUnitToken(m[2]) : { unit: 'g' as const, mult: 1 };
    if (val > 0 && norm) return { qty: round(val * norm.mult), unit: norm.unit };
  }
  m = text.match(COUNT_RE);
  if (m) {
    const val = parseFloat(m[1]);
    if (val > 0) return { qty: round(val), unit: 'unit' };
  }
  return null;
}

function computePricePer100(price: number | null | undefined, qty: number | null | undefined, unit: string | null | undefined): number | null {
  if (!(Number(price) > 0) || !(Number(qty) > 0) || !unit) return null;
  const p = Number(price), q = Number(qty);
  if (unit === 'g' || unit === 'ml') return Math.round(((p / q) * 100) * 100) / 100;
  if (unit === 'unit') return Math.round((p / q) * 100) / 100;
  return null;
}

function normBarcodeKey(raw: unknown): string {
  const digits = String(raw ?? '').trim().replace(/^P_/, '').replace(/\D/g, '').replace(/^0+/, '');
  return /^\d{4,14}$/.test(digits) ? 'P_' + digits : '';
}

function isSameProduct(bcA: string, bcB: string): boolean {
  const a = bcA.replace(/^P_/, '').replace(/^0+/, '');
  const b = bcB.replace(/^P_/, '').replace(/^0+/, '');
  if (!a || !b) return false;
  if (a === b) return true;
  const shortA = a.replace(/^7290+/, '');
  const shortB = b.replace(/^7290+/, '');
  return Boolean(shortA && shortA === shortB);
}

function mergeCandidates(dbCands: Cand[], rawLive: unknown, excludeBarcode: string): Cand[] {
  const map = new Map<string, Cand>();

  if (Array.isArray(rawLive)) {
    for (const entry of rawLive.slice(0, 30)) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      const key = normBarcodeKey(obj.barcode);
      const name = String(obj.name ?? '').trim().slice(0, 140);
      const store = POPUP_STORE[String(obj.store ?? '')] || '';
      const price = Number(obj.price);
      const storeCode = obj.storeCode != null ? String(obj.storeCode).trim().slice(0, 60) : null;
      if (!key || !name || !store || !(price > 0) || !Number.isFinite(price)) continue;
      if (excludeBarcode && isSameProduct(key, excludeBarcode)) continue;

      const parsed = parseUnitInfo(name);
      const existing = map.get(key);
      if (!existing) {
        const unit_qty = Number(obj.unit_qty) > 0 ? Number(obj.unit_qty) : (parsed?.qty ?? null);
        const unit_type = (obj.unit_type === 'g' || obj.unit_type === 'ml' || obj.unit_type === 'unit') ? obj.unit_type : (parsed?.unit ?? null);
        map.set(key, {
          barcode: key,
          name,
          stores: store,
          unit_qty,
          unit_type,
          isLive: true,
          minPrice: price,
          pricePer100: computePricePer100(price, unit_qty, unit_type),
          liveOffers: [{ store, storeCode, price }],
        });
      } else {
        const offers = existing.liveOffers || [];
        const prevOffer = offers.find(o => o.store === store);
        if (!prevOffer) offers.push({ store, storeCode, price });
        else if (price < prevOffer.price) { prevOffer.price = price; prevOffer.storeCode = storeCode || prevOffer.storeCode; }
        existing.liveOffers = offers;
        const storeSet = new Set(existing.stores.split(',').filter(Boolean));
        storeSet.add(store);
        existing.stores = Array.from(storeSet).sort().join(',');
        existing.isLive = true;
        if (existing.minPrice == null || price < existing.minPrice) {
          existing.minPrice = price;
          existing.pricePer100 = computePricePer100(price, existing.unit_qty, existing.unit_type);
        }
      }
    }
  }

  for (const c of dbCands) {
    const key = normBarcodeKey(c.barcode);
    if (!key || (excludeBarcode && isSameProduct(key, excludeBarcode))) continue;
    const existing = map.get(key);
    if (existing) {
      const storeSet = new Set([...existing.stores.split(','), ...String(c.stores || '').split(',')].filter(Boolean));
      existing.stores = Array.from(storeSet).sort().join(',');
      if (!existing.unit_qty && c.unit_qty) {
        existing.unit_qty = c.unit_qty;
        existing.unit_type = c.unit_type;
        existing.pricePer100 = computePricePer100(existing.minPrice, existing.unit_qty, existing.unit_type);
      }
    } else {
      map.set(key, { ...c, barcode: key });
    }
  }

  // Prioritize live in-stock candidates first (up to 18 total per product).
  const all = Array.from(map.values());
  all.sort((a, b) => Number(Boolean(b.isLive)) - Number(Boolean(a.isLive)) || Number(b.pre_score || 0) - Number(a.pre_score || 0));
  return all.slice(0, 18);
}

function normalizeScoredPicks(raw: unknown, allowed: Map<string, Cand>, maxCount: number): Omit<ScoredPick, 'role'>[] {
  if (!Array.isArray(raw)) return [];
  const out: Omit<ScoredPick, 'role'>[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    let bc = '';
    let score = 75;
    let reason = '';
    if (typeof entry === 'string' || typeof entry === 'number') {
      bc = String(entry);
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>;
      bc = String(obj.barcode ?? '');
      const parsedScore = Number(obj.score);
      if (Number.isFinite(parsedScore)) score = Math.round(Math.max(0, Math.min(100, parsedScore)));
      reason = String(obj.reason ?? '').slice(0, 180);
    }
    const key = normBarcodeKey(bc);
    if (!key || !allowed.has(key) || seen.has(key) || score < MIN_AI_SCORE) continue;
    seen.add(key);
    out.push({ barcode: key, score, reason });
  }
  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ca = allowed.get(a.barcode);
    const cb = allowed.get(b.barcode);
    return Number(Boolean(cb?.isLive)) - Number(Boolean(ca?.isLive));
  });
  return out.slice(0, maxCount);
}

function selectDualWinners(scored: Omit<ScoredPick, 'role'>[], allowed: Map<string, Cand>): ScoredPick[] {
  if (!scored.length) return [];
  const closest: ScoredPick = { ...scored[0], role: 'closest' };
  if (scored.length === 1) return [closest];

  const rest = scored.slice(1);
  const c1 = allowed.get(closest.barcode);
  const c1Metric = c1?.pricePer100 ?? c1?.minPrice ?? null;

  // Prefer high-similarity (>=70) candidates with live prices; fall back to >=60 if none qualify.
  const highPool = rest.filter(p => p.score >= BEST_VALUE_MIN_SCORE && (allowed.get(p.barcode)?.minPrice ?? 0) > 0);
  const pricedPool = highPool.length ? highPool : rest.filter(p => (allowed.get(p.barcode)?.minPrice ?? 0) > 0);

  if (pricedPool.length) {
    const valueSorted = [...pricedPool].sort((a, b) => {
      const ca = allowed.get(a.barcode)!;
      const cb = allowed.get(b.barcode)!;
      const ma = ca.pricePer100 ?? ca.minPrice ?? Infinity;
      const mb = cb.pricePer100 ?? cb.minPrice ?? Infinity;
      if (ma !== mb) return ma - mb;
      return b.score - a.score;
    });
    const bestVal = valueSorted[0];
    const cbv = allowed.get(bestVal.barcode)!;
    const bvMetric = cbv.pricePer100 ?? cbv.minPrice ?? null;
    const isCheaper = c1Metric == null || (bvMetric != null && bvMetric < c1Metric - 0.01);
    return [closest, { ...bestVal, role: isCheaper ? 'best_value' : 'closest' }];
  }

  return [closest, { ...rest[0], role: 'closest' }];
}

async function callGeminiJson(prompt: string): Promise<Record<string, unknown>> {
  const model = Deno.env.get('GEMINI_MODEL') || 'gemini-flash-latest';
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': Deno.env.get('GEMINI_API_KEY') || '' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    }),
  });
  if (!r.ok) throw new Error(`gemini ${r.status} ${(await r.text()).slice(0, 300)}`);
  const out = await r.json();
  return JSON.parse(out?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return reply({ error: 'bad_request' }, 405);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim().slice(0, 64);
  const log = (user_id: string | null, event: string, detail?: unknown) =>
    admin.from('security_log').insert({ user_id, event, detail: detail ?? null, ip }).then(() => {}, () => {});

  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const { data: { user } } = await admin.auth.getUser(jwt);
  if (!user) return reply({ error: 'not_signed_in' }, 401);

  let body: any;
  try { body = await req.json(); } catch { return reply({ error: 'bad_request' }, 400); }
  const { data: owner } = await admin.from('owners').select('user_id').eq('user_id', user.id).maybeSingle();
  const today = () => new Date().toISOString().slice(0, 10);

  if (body?.quota === true) {
    if (owner) return reply({ ok: true, remaining: null, limit: DAILY_LIMIT });
    const { data: used } = await admin.from('ai_usage').select('uses').eq('user_id', user.id).eq('day', today()).maybeSingle();
    return reply({ ok: true, remaining: Math.max(0, DAILY_LIMIT - Number(used?.uses ?? 0)), limit: DAILY_LIMIT });
  }

  const items = (Array.isArray(body?.items) ? body.items : [])
    .map((i: any) => ({
      barcode: String(i?.barcode ?? '').replace(/^P_/, ''),
      name: String(i?.name ?? '').slice(0, 120),
      missingIn: (Array.isArray(i?.missingIn) ? i.missingIn : []).filter((s: string) => STORES.includes(s)),
    }))
    .filter((i: any) => /^\d{4,14}$/.test(i.barcode) && i.name)
    .slice(0, 8);
  const unknown = (Array.isArray(body?.unknown) ? body.unknown : [])
    .map((u: any) => ({ store: POPUP_STORE[String(u?.store)] || '', code: String(u?.code ?? ''), name: String(u?.name ?? '').slice(0, 120) }))
    .filter((u: any) => u.store && /^[\w-]{1,40}$/.test(u.code) && u.name.length >= 2)
    .slice(0, 8 - items.length);
  if (!items.length && !unknown.length) return reply({ error: 'bad_request' }, 400);

  // ===== MODE: PLAN QUERIES (does not consume quota; checks eligibility first) =====
  if (body?.mode === 'plan_queries') {
    let remaining: number | null = null;
    if (!owner) {
      const { data: used } = await admin.from('ai_usage').select('uses').eq('user_id', user.id).eq('day', today()).maybeSingle();
      remaining = Math.max(0, DAILY_LIMIT - Number(used?.uses ?? 0));
      if (remaining <= 0) return reply({ error: 'daily_limit', remaining: 0 }, 429);
    }
    try {
      const entries = [
        ...items.map((it: any) => ({ id: it.barcode, name: it.name })),
        ...unknown.map((u: any, n: number) => ({ id: 'u' + n, name: u.name })),
      ];
      const planPrompt = `אתה עוזר קניות חכם לסופרמרקטים בישראל (שופרסל, רמי לוי, ויקטורי, מחסני השוק).
לכל מוצר, צור בדיוק 2 ביטויי חיפוש קצרים בעברית (1 עד 3 מילים) שקונה אנושי יקליד במנוע החיפוש של הסופר כדי למצוא תחליף זהה וגם מותג פרטי זול:
- ביטוי 1: סוג המוצר + תת-סוג/טעם/אחוז שומן חשוב, בלי שם מותג ובלי משקל (למשל "פתיתים אורז", "חטיף בוטנים", "קוטג 5%", "פלפל אדום"). אם המוצר "ללא גלוטן" או "ללא לקטוז", שמור את התגית בביטוי 1.
- ביטוי 2: קטגוריה רחבה או מילה נרדפת כדי למצוא גם מותגים פרטיים (למשל "פתיתים", "במבה", "ביסקוויט", "גמבה", "משקה שוקו").

החזר JSON בלבד בפורמט:
{"<מזהה>": ["ביטוי 1", "ביטוי 2"]}

מוצרים:
` + entries.map(e => `- ${e.id}: ${e.name}`).join('\n');

      const rawPlan = await callGeminiJson(planPrompt);
      const queries: Record<string, string[]> = {};
      for (const e of entries) {
        const arr = rawPlan?.[e.id] ?? rawPlan?.['P_' + e.id];
        const cleaned = (Array.isArray(arr) ? arr : [])
          .map(q => String(q ?? '').trim().slice(0, 40))
          .filter(q => q.length >= 2);
        const uniq = Array.from(new Set(cleaned)).slice(0, 2);
        if (uniq.length) queries[e.id] = uniq;
      }
      return reply({ ok: true, queries, remaining });
    } catch (e) {
      console.error('plan_queries failed', e);
      return reply({ error: 'unavailable' }, 502);
    }
  }

  // ===== MODE: SCORE & SAVE DUAL WINNERS =====
  let claimed = false;
  let remaining: number | null = null;
  if (!owner) {
    const { data: rem, error } = await admin.rpc('claim_ai_quota', { p_user: user.id, p_limit: DAILY_LIMIT });
    if (error || rem === null || rem < 0) {
      await log(user.id, 'ai_limit_reached');
      return reply({ error: 'daily_limit', remaining: 0 }, 429);
    }
    claimed = true;
    remaining = Number(rem);
  }

  const rawLiveMap = (body?.liveCandidates && typeof body.liveCandidates === 'object') ? body.liveCandidates : {};

  try {
    const lists: Record<string, Cand[]> = {};
    for (const it of items) {
      const { data, error } = await admin.rpc('ai_candidates_v3', {
        p_name: it.name,
        p_exclude: 'P_' + it.barcode,
        p_limit: 12,
        p_missing_stores: it.missingIn.length ? it.missingIn : null,
      });
      if (error) throw error;
      const liveForItem = rawLiveMap[it.barcode] ?? rawLiveMap['P_' + it.barcode] ?? [];
      lists[it.barcode] = mergeCandidates(data || [], liveForItem, 'P_' + it.barcode);
    }
    for (const [n, u] of unknown.entries()) {
      const otherStores = STORES.filter(s => s !== u.store);
      const { data, error } = await admin.rpc('ai_candidates_v3', {
        p_name: u.name,
        p_exclude: '',
        p_limit: 12,
        p_missing_stores: otherStores,
      });
      if (error) throw error;
      const liveForUnknown = rawLiveMap['u' + n] ?? [];
      lists['u' + n] = mergeCandidates(data || [], liveForUnknown, '');
    }

    const fmtCand = (c: Cand) => {
      const parts = [`- ${c.barcode} | ${c.name}`];
      if (c.unit_qty && c.unit_type) parts.push(`מידה: ${c.unit_qty}${c.unit_type}`);
      if (c.minPrice != null) {
        const uStr = c.pricePer100 != null ? ` (₪${c.pricePer100.toFixed(2)} ל-${c.unit_type === 'unit' ? "יח'" : '100' + c.unit_type})` : '';
        parts.push(`מחיר חי: ₪${c.minPrice.toFixed(2)}${uStr}`);
      }
      parts.push(`${c.isLive ? 'במלאי חי ב: ' : 'נמכר ב: '}${c.stores}`);
      return parts.join(' | ');
    };

    const prompt = `אתה מנוע ניקוד חכם להתאמת תחליפי סופרמרקט בישראל (כולל מותגים פרטיים ומוצרים חיים מהמדף).
לכל מוצר מקורי, פרק את השם למרכיבים ותן ציון מ-0 עד 100 לכל מועמד מתאים לפי מפת המשקלים הזו:
1. סוג המוצר העיקרי (למשל "פתיתים", "חטיף בוטנים/במבה", "ביסקוויט/פתיבר", "קוטג'", "חלב") — משקל 45 נקודות. חובה! הכר במילים נרדפות ישראליות (במבה=חטיף בוטנים, פתיבר=ביסקוויט, גמבה=פלפל אדום). אם זה מוצר מקטגוריה אחרת, הציון הוא 0 ואל תחזיר אותו.
2. כמות / משקל / נפח (למשל 400 גרם מול 500 גרם) — משקל 25 נקודות (זהה עד ±10% = 25, קרוב ±25% = 18-20, פער 25%-45% = 8-12, פער גדול יותר = 0).
3. תת-סוג / צורה / אחוז שומן / טעם (למשל "בצורת אורז", "5%", "3%", "קלאסי") — משקל 20 נקודות.
4. מאפיינים משניים (מותג, חיטת דורום, חלבון, כשרות) — משקל 10 נקודות. תנאי חובה: לעולם אל תחליף רגיל ב"ללא גלוטן" או "ללא לקטוז" ולהפך!

העדף מועמדים שמסומנים "במלאי חי" ברשתות שבהן המוצר חסר.
החזר לכל מוצר עד 5 מועמדים שעברו 60 נקודות (כדי שנוכל לבחור גם את הכי דומה וגם את הכי משתלם ל-100 גרם), ממוינים מהציון הגבוה לנמוך. אם אין אף מועמד מעל 60, החזר [].
החזר JSON בלבד בפורמט המדויק:
{"<מזהה מוצר>": [{"barcode": "<ברקוד מועמד>", "score": 88, "reason": "פירוט קצר בעברית"}]}
השתמש אך ורק בברקודים שמופיעים ברשימת המועמדים של אותו מוצר.

` + items.map((it: any) => `מוצר ${it.barcode}: ${it.name}. חסר ב: ${it.missingIn.join(', ') || 'לא ידוע'}.
מועמדים:
` + (lists[it.barcode].length ? lists[it.barcode].map(fmtCand).join('\n') : '(אין מועמדים)')).join('\n\n')
      + (unknown.length ? `

מוצרים שאינם במאגר (למשל מותג פרטי של רשת). לכל אחד בחר את המועמד האחד בעל הציון הגבוה ביותר (מעל 60), או []. המפתח הוא המזהה (u0, u1...).
` + unknown.map((u: any, n: number) => `מוצר u${n}: ${u.name} (מהרשת ${u.store}).
מועמדים:
` + (lists['u' + n].length ? lists['u' + n].map(fmtCand).join('\n') : '(אין מועמדים)')).join('\n\n') : '');

    const picks = await callGeminiJson(prompt);

    const ensureCatalogProduct = async (cand: Cand) => {
      const parsed = (!cand.unit_qty || !cand.unit_type) ? parseUnitInfo(cand.name) : null;
      await admin.from('products').upsert({
        barcode: cand.barcode,
        name: cand.name,
        ...(cand.unit_qty || parsed?.qty ? { unit_qty: cand.unit_qty ?? parsed?.qty } : {}),
        ...(cand.unit_type || parsed?.unit ? { unit_type: cand.unit_type ?? parsed?.unit } : {}),
      }, { onConflict: 'barcode', ignoreDuplicates: true });

      if (cand.liveOffers?.length) {
        const nowIso = new Date().toISOString();
        const rows = cand.liveOffers.map(o => ({
          barcode: cand.barcode,
          store_name: o.store,
          store_code: o.storeCode || cand.barcode.replace(/^P_/, ''),
          price: o.price,
          updated_at: nowIso,
        }));
        await admin.from('store_products').upsert(rows, { onConflict: 'barcode,store_name' });
      }
    };

    const found = [];
    for (const it of items) {
      const allowed = new Map(lists[it.barcode].map(c => [c.barcode, c]));
      const scored = normalizeScoredPicks(picks?.[it.barcode] ?? picks?.['P_' + it.barcode], allowed, 5);
      const winners = selectDualWinners(scored, allowed);
      if (!winners.length) continue;

      const origBc = 'P_' + it.barcode;
      const origUnit = parseUnitInfo(it.name);
      await admin.from('products').upsert({
        barcode: origBc,
        name: it.name,
        ...(origUnit ? { unit_qty: origUnit.qty, unit_type: origUnit.unit } : {}),
      }, { onConflict: 'barcode', ignoreDuplicates: true });

      for (const w of winners) {
        const cand = allowed.get(w.barcode);
        if (cand) await ensureCatalogProduct(cand);
      }

      const { data: existing } = await admin.from('substitutes')
        .select('status, substitute_barcode_1, substitute_barcode_2')
        .eq('original_barcode', origBc)
        .maybeSingle();

      const formatOut = (w: ScoredPick) => {
        const c = allowed.get(w.barcode);
        return {
          barcode: w.barcode,
          name: c?.name,
          score: w.score,
          reason: w.reason,
          role: w.role,
          isLive: Boolean(c?.isLive),
          price: c?.minPrice ?? null,
          pricePer100: c?.pricePer100 ?? null,
        };
      };

      if (existing?.status === 'approved' && existing.substitute_barcode_1) {
        if (!existing.substitute_barcode_2) {
          const extra = winners.find(w => w.barcode !== existing.substitute_barcode_1);
          if (extra) {
            await admin.from('substitutes').update({
              substitute_barcode_2: extra.barcode,
              ai_score_2: extra.score,
              ai_reason_2: extra.reason || null,
              sub2_type: extra.role,
            }).eq('original_barcode', origBc);
          }
        }
        found.push({ barcode: origBc, name: it.name, substitutes: winners.map(formatOut) });
        continue;
      }

      const w1 = winners[0];
      const w2 = winners[1] ?? null;
      const { error } = await admin.from('substitutes').upsert({
        original_barcode: origBc,
        substitute_barcode_1: w1.barcode,
        substitute_barcode_2: w2?.barcode ?? null,
        status: 'ai',
        ai_score: w1.score,
        ai_reason: w1.reason || null,
        ai_score_2: w2?.score ?? null,
        ai_reason_2: w2?.reason || null,
        sub2_type: w2?.role ?? null,
        neg_votes: 0,
      }, { onConflict: 'original_barcode' });
      if (error) { console.error('substitute not saved', it.barcode, error.message); continue; }
      found.push({ barcode: origBc, name: it.name, substitutes: winners.map(formatOut) });
    }

    for (const [n, u] of unknown.entries()) {
      const allowed = new Map(lists['u' + n].map(c => [c.barcode, c]));
      const scored = normalizeScoredPicks(picks?.['u' + n], allowed, 1);
      if (!scored.length) continue;
      const pick = scored[0];
      const cand = allowed.get(pick.barcode);
      if (cand) await ensureCatalogProduct(cand);
      const { error } = await admin.from('ai_matches').upsert({
        store_name: u.store,
        store_code: u.code,
        barcode: pick.barcode,
        name: u.name,
        neg_votes: 0,
      }, { onConflict: 'store_name,store_code' });
      if (error) { console.error('match not saved', u.code, error.message); continue; }
      found.push({
        code: u.code,
        name: u.name,
        substitutes: [{ barcode: pick.barcode, name: cand?.name, score: pick.score, reason: pick.reason, role: 'closest', isLive: Boolean(cand?.isLive) }],
      });
    }

    const liveCandidatesCount = Object.values(rawLiveMap).reduce((sum: number, arr: any) => sum + (Array.isArray(arr) ? arr.length : 0), 0);
    await log(user.id, 'ai_substitutes', {
      asked: items.length + unknown.length,
      found: found.length,
      live_candidates: liveCandidatesCount,
      owner: !!owner,
      top_scores: found.slice(0, 4).map(f => ({
        name: f.name,
        pick: f.substitutes?.[0]?.name,
        score: f.substitutes?.[0]?.score,
        value_pick: f.substitutes?.[1]?.role === 'best_value' ? f.substitutes[1].name : undefined,
      })),
    });
    return reply({ ok: true, found, remaining });
  } catch (e) {
    console.error('ai-substitutes failed', e);
    if (claimed) await admin.rpc('refund_ai_quota', { p_user: user.id });
    await log(user.id, 'ai_failed');
    return reply({ error: 'unavailable' }, 502);
  }
});
