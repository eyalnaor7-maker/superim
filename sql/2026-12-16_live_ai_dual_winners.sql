-- Idea 1: AI-guided live supermarket search with dual winners (closest match + best value per 100g/ml/unit).
-- Idempotent: safe to run more than once.

BEGIN;

ALTER TABLE public.substitutes ADD COLUMN IF NOT EXISTS ai_score_2 int;
ALTER TABLE public.substitutes ADD COLUMN IF NOT EXISTS ai_reason_2 text;
ALTER TABLE public.substitutes ADD COLUMN IF NOT EXISTS sub2_type text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'substitutes_sub2_type_check'
          AND conrelid = 'public.substitutes'::regclass
    ) THEN
        ALTER TABLE public.substitutes
            ADD CONSTRAINT substitutes_sub2_type_check
            CHECK (sub2_type IS NULL OR sub2_type IN ('best_value', 'closest'));
    END IF;
END $$;

COMMIT;
