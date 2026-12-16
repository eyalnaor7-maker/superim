-- Stage 3: Weighted keyword + pack-size + dietary scoring for AI substitute candidate retrieval
-- and score/reason transparency in public.substitutes.
-- Idempotent: safe to run more than once.

BEGIN;

ALTER TABLE public.substitutes ADD COLUMN IF NOT EXISTS ai_score int;
ALTER TABLE public.substitutes ADD COLUMN IF NOT EXISTS ai_reason text;

CREATE OR REPLACE FUNCTION public.ai_candidates_v3(
    p_name text,
    p_exclude text,
    p_limit int DEFAULT 15,
    p_missing_stores text[] DEFAULT NULL
)
RETURNS TABLE (barcode text, name text, stores text, unit_qty numeric, unit_type text, pre_score numeric)
LANGUAGE plpgsql STABLE SET search_path = public, extensions AS $$
DECLARE
    v_qty numeric;
    v_type text;
    v_gf boolean := (p_name ~ '(לל"ג|לל״ג|ללא גלוטן)');
    v_lf boolean := (p_name ~ '(נטול לקטוז|נטו\.לקטוז|ללא לקטוז|דל לקטוז)');
    v_tokens text[];
    v_stopwords constant text[] := ARRAY[
        'של','עם','על','את','בלי','ללא','בצורת','בטעם','בסגנון','מחיטת','עשיר','עשירה',
        'מועשר','מועשרת','טרי','טריה','חדש','מארז','שקית','קופסה','בקבוק','פחית','אריזה',
        'גרם','גר','ליטר','מל','קג','יח','יחידות','שומן','אחוז','מהדרין','בדץ','בדצ','כשר','פרווה','חלבי'
    ];
BEGIN
    SELECT u.qty, u.utype INTO v_qty, v_type FROM public.parse_product_unit(p_name) u;

    -- Extract ALL meaningful Hebrew/alphanumeric tokens (skipping punctuation, numbers, stopwords)
    SELECT coalesce(array_agg(DISTINCT tok), '{}'::text[])
    INTO v_tokens
    FROM (
        SELECT lower(trim(t)) AS tok
        FROM unnest(regexp_split_to_array(
            regexp_replace(coalesce(p_name, ''), '[^א-תa-zA-Z0-9]+', ' ', 'g'),
            '\s+'
        )) AS t
        WHERE char_length(trim(t)) >= 2
          AND trim(t) !~ '^\d+$'
          AND lower(trim(t)) <> ALL (v_stopwords)
    ) s;

    RETURN QUERY
    WITH matched AS (
        SELECT
            p.barcode,
            p.name,
            p.unit_qty,
            p.unit_type,
            string_agg(DISTINCT sp.store_name, ',' ORDER BY sp.store_name) AS stores,
            count(DISTINCT sp.store_name) FILTER (
                WHERE p_missing_stores IS NOT NULL AND sp.store_name = ANY (p_missing_stores)
            ) AS missing_store_hits,
            coalesce(max(sub.chosen_count), 0) AS pop_picks,
            -- Count how many meaningful tokens from the original product name appear in the candidate name
            (
                SELECT count(*)::numeric
                FROM unnest(v_tokens) AS tk
                WHERE p.name ILIKE '%' || tk || '%'
            ) AS token_hits,
            -- Pack-size proximity score (0..25)
            CASE
                WHEN v_qty IS NULL OR p.unit_qty IS NULL THEN 8
                WHEN p.unit_type <> v_type THEN -15
                WHEN p.unit_qty BETWEEN v_qty * 0.90 AND v_qty * 1.10 THEN 25
                WHEN p.unit_qty BETWEEN v_qty * 0.75 AND v_qty * 1.30 THEN 18
                WHEN p.unit_qty BETWEEN v_qty * 0.55 AND v_qty * 1.65 THEN 8
                ELSE -20
            END AS size_score,
            -- Avoid recommending gluten-free / lactose-free specialty items when original is regular
            CASE
                WHEN NOT v_gf AND p.name ~ '(לל"ג|לל״ג|ללא גלוטן)' THEN -22
                WHEN NOT v_lf AND p.name ~ '(נטול לקטוז|נטו\.לקטוז|ללא לקטוז)' THEN -15
                ELSE 0
            END AS diet_penalty,
            extensions.similarity(p.name, p_name) AS trgm_sim
        FROM public.products p
        JOIN public.store_products sp ON sp.barcode = p.barcode
        LEFT JOIN public.substitutes sub ON sub.substitute_barcode_1 = p.barcode
        WHERE p.barcode <> coalesce(p_exclude, '')
          AND (
              p.name OPERATOR(extensions.%) p_name
              OR EXISTS (
                  SELECT 1 FROM unnest(v_tokens) AS tk
                  WHERE p.name ILIKE '%' || tk || '%'
              )
          )
          -- Hard dietary guard when original requires gluten-free or lactose-free
          AND (NOT v_gf OR p.name ~ '(לל"ג|לל״ג|ללא גלוטן)')
          AND (NOT v_lf OR p.name ~ '(נטול לקטוז|נטו\.לקטוז|ללא לקטוז|דל לקטוז)')
          -- Wide pre-filter on pack size (0.55x..1.65x) so Gemini can score 400g vs 500g accurately
          AND (
              v_qty IS NULL OR p.unit_qty IS NULL
              OR (p.unit_type = v_type AND p.unit_qty BETWEEN v_qty * 0.55 AND v_qty * 1.65)
          )
        GROUP BY p.barcode, p.name, p.unit_qty, p.unit_type
        HAVING (
            p_missing_stores IS NULL
            OR cardinality(p_missing_stores) = 0
            OR bool_or(sp.store_name = ANY (p_missing_stores))
        )
    )
    SELECT
        m.barcode,
        m.name,
        m.stores,
        m.unit_qty,
        m.unit_type,
        round((
            (m.token_hits * 22.0)
            + (m.trgm_sim * 30.0)
            + m.size_score
            + m.diet_penalty
            + least(m.missing_store_hits * 4.0, 12.0)
            + least(m.pop_picks * 1.5, 8.0)
        )::numeric, 1) AS pre_score
    FROM matched m
    ORDER BY pre_score DESC, m.trgm_sim DESC
    LIMIT least(coalesce(p_limit, 15), 25);
END $$;
REVOKE ALL ON FUNCTION public.ai_candidates_v3(text, text, int, text[]) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_candidates_v3(text, text, int, text[]) TO service_role;

COMMIT;
