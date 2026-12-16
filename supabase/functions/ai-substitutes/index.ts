// ai-substitutes v6: Weighted attribute scoring substitute & private-label matcher powered by Google Gemini.
// Stage A: Postgres ai_candidates_v3 tokenizes all meaningful Hebrew words + scores pack size/diet/coverage.
// Stage B: Gemini scores each candidate 0..100 (Product Type 45 + Size/Weight 25 + Subtype/Shape/Fat% 20 + Extras 10).
// Signed-in users get 3 searches/day (owners unlimited). Approved catalog substitutes are never overwritten.
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';

const DAILY_LIMIT = 3;
const MIN_AI_SCORE = 60;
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
  victory: 'victory',
  machsaneiHashuk: 'machsanei_hashuk',
};

type ScoredPick = { barcode: string; score: number; reason: string };

function normalizePicks(raw: unknown, allowed: Map<string, string>, maxCount: number): ScoredPick[] {
  if (!Array.isArray(raw)) return [];
  const out: ScoredPick[] = [];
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
    if (!bc) continue;
    const key = bc.startsWith('P_') ? bc : 'P_' + bc.replace(/^P_/, '');
    if (!allowed.has(key) || seen.has(key) || score < MIN_AI_SCORE) continue;
    seen.add(key);
    out.push({ barcode: key, score, reason });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, maxCount);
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

  try {
    type Cand = { barcode: string; name: string; stores: string; unit_qty?: number | null; unit_type?: string | null; pre_score?: number | null };
    const lists: Record<string, Cand[]> = {};
    for (const it of items) {
      const { data, error } = await admin.rpc('ai_candidates_v3', {
        p_name: it.name,
        p_exclude: 'P_' + it.barcode,
        p_limit: 15,
        p_missing_stores: it.missingIn.length ? it.missingIn : null,
      });
      if (error) throw error;
      lists[it.barcode] = data || [];
    }
    for (const [n, u] of unknown.entries()) {
      const otherStores = STORES.filter(s => s !== u.store);
      const { data, error } = await admin.rpc('ai_candidates_v3', {
        p_name: u.name,
        p_exclude: '',
        p_limit: 15,
        p_missing_stores: otherStores,
      });
      if (error) throw error;
      lists['u' + n] = data || [];
    }

    const fmtUnit = (c: Cand) => (c.unit_qty && c.unit_type ? ` | מידה: ${c.unit_qty}${c.unit_type}` : '');
    const prompt = `אתה מנוע ניקוד חכם להתאמת תחליפי סופרמרקט בישראל.
לכל מוצר מקורי, פרק את השם למרכיבים ותן ציון מ-0 עד 100 לכל מועמד מתאים לפי מפת המשקלים הזו:
1. סוג המוצר העיקרי (למשל "פתיתים", "קוטג'", "חלב", "שמן זית") — משקל 45 נקודות. חובה! אם זה מוצר מקטגוריה אחרת (למשל "מקלוני אורז" או "עלי גפן" במקום "פתיתים") הציון הוא 0 ואל תחזיר אותו.
2. כמות / משקל / נפח (למשל 400 גרם מול 500 גרם) — משקל 25 נקודות (זהה עד ±10% = 25, קרוב ±25% כמו 400ג מול 500ג = 18-20, פער 25%-45% = 8-12, פער גדול יותר = 0).
3. תת-סוג / צורה / אחוז שומן / טעם (למשל "בצורת אורז", "5%", "3%", "קלאסי") — משקל 20 נקודות.
4. מאפיינים משניים (חיטת דורום, עשיר בחלבון, מותג, כשרות) — משקל 10 נקודות. שים לב: תגיות אלרגיה/תזונה ("ללא גלוטן" / "לל"ג", "ללא לקטוז") הן תנאי חובה — לא מחליפים רגיל ב"ללא גלוטן" ולהפך!

העדף מועמדים שנמכרים ברשתות שבהן המוצר חסר.
החזר לכל מוצר עד 2 מועמדים בעלי הציון הגבוה ביותר (רק מעל 60 נקודות), ממוינים מהגבוה לנמוך. אם אין אף מועמד מעל 60, החזר [].
החזר JSON בלבד בפורמט המדויק:
{"<מזהה מוצר>": [{"barcode": "<ברקוד מועמד>", "score": 88, "reason": "פירוט קצר של הניקוד בעברית"}]}
השתמש אך ורק בברקודים שמופיעים ברשימת המועמדים של אותו מוצר.

` + items.map((it: any) => `מוצר ${it.barcode}: ${it.name}. חסר ב: ${it.missingIn.join(', ') || 'לא ידוע'}.
מועמדים:
` + (lists[it.barcode].length ? lists[it.barcode].map(c => `- ${c.barcode} | ${c.name}${fmtUnit(c)} | נמכר ב: ${c.stores}`).join('\n') : '(אין מועמדים)')).join('\n\n')
      + (unknown.length ? `

מוצרים שאינם במאגר (למשל מותג פרטי של רשת). לכל אחד בחר את המועמד האחד בעל הציון הגבוה ביותר (מעל 60), או []. המפתח הוא המזהה (u0, u1...).
` + unknown.map((u: any, n: number) => `מוצר u${n}: ${u.name} (מהרשת ${u.store}).
מועמדים:
` + (lists['u' + n].length ? lists['u' + n].map(c => `- ${c.barcode} | ${c.name}${fmtUnit(c)} | נמכר ב: ${c.stores}`).join('\n') : '(אין מועמדים)')).join('\n\n') : '');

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
    const picks = JSON.parse(out?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');

    const found = [];
    for (const it of items) {
      const allowed = new Map(lists[it.barcode].map(c => [c.barcode, c.name]));
      const chosen = normalizePicks(picks?.[it.barcode] ?? picks?.['P_' + it.barcode], allowed, 2);
      if (!chosen.length) continue;

      const origBc = 'P_' + it.barcode;
      // Ensure original product exists in products table so substitutes FK never fails for new/external barcodes
      await admin.from('products').upsert({ barcode: origBc, name: it.name }, { onConflict: 'barcode', ignoreDuplicates: true });

      const { data: existing } = await admin.from('substitutes')
        .select('status, substitute_barcode_1, substitute_barcode_2')
        .eq('original_barcode', origBc)
        .maybeSingle();

      if (existing?.status === 'approved' && existing.substitute_barcode_1) {
        if (!existing.substitute_barcode_2) {
          const extra = chosen.find(c => c.barcode !== existing.substitute_barcode_1);
          if (extra) {
            await admin.from('substitutes').update({ substitute_barcode_2: extra.barcode }).eq('original_barcode', origBc);
          }
        }
        found.push({ barcode: origBc, name: it.name, substitutes: chosen.map(c => ({ barcode: c.barcode, name: allowed.get(c.barcode), score: c.score, reason: c.reason })) });
        continue;
      }

      const { error } = await admin.from('substitutes').upsert({
        original_barcode: origBc,
        substitute_barcode_1: chosen[0].barcode,
        substitute_barcode_2: chosen[1]?.barcode ?? null,
        status: 'ai',
        ai_score: chosen[0].score,
        ai_reason: chosen[0].reason || null,
        neg_votes: 0,
      }, { onConflict: 'original_barcode' });
      if (error) { console.error('substitute not saved', it.barcode, error.message); continue; }
      found.push({ barcode: origBc, name: it.name, substitutes: chosen.map(c => ({ barcode: c.barcode, name: allowed.get(c.barcode), score: c.score, reason: c.reason })) });
    }

    for (const [n, u] of unknown.entries()) {
      const allowed = new Map(lists['u' + n].map(c => [c.barcode, c.name]));
      const chosen = normalizePicks(picks?.['u' + n], allowed, 1);
      if (!chosen.length) continue;
      const pick = chosen[0];
      const { error } = await admin.from('ai_matches').upsert({
        store_name: u.store,
        store_code: u.code,
        barcode: pick.barcode,
        name: u.name,
        neg_votes: 0,
      }, { onConflict: 'store_name,store_code' });
      if (error) { console.error('match not saved', u.code, error.message); continue; }
      found.push({ code: u.code, name: u.name, substitutes: [{ barcode: pick.barcode, name: allowed.get(pick.barcode), score: pick.score, reason: pick.reason }] });
    }

    await log(user.id, 'ai_substitutes', {
      asked: items.length + unknown.length,
      found: found.length,
      owner: !!owner,
      top_scores: found.slice(0, 4).map(f => ({ name: f.name, pick: f.substitutes?.[0]?.name, score: f.substitutes?.[0]?.score }))
    });
    return reply({ ok: true, found, remaining });
  } catch (e) {
    console.error('ai-substitutes failed', e);
    if (claimed) await admin.rpc('refund_ai_quota', { p_user: user.id });
    await log(user.id, 'ai_failed');
    return reply({ error: 'unavailable' }, 502);
  }
});
