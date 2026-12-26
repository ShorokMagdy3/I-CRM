-- Add slug column as nullable first so existing rows can be backfilled
ALTER TABLE "Company" ADD COLUMN IF NOT EXISTS "slug" TEXT;

-- Backfill existing companies with a URL-safe unique slug derived from name (or id fallback)
WITH base_slugs AS (
  SELECT
    id,
    COALESCE(
      NULLIF(
        TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER("name"), '[^a-z0-9]+', '-', 'g')),
        ''
      ),
      'company'
    ) AS base_slug,
    ROW_NUMBER() OVER (
      PARTITION BY COALESCE(
        NULLIF(
          TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER("name"), '[^a-z0-9]+', '-', 'g')),
          ''
        ),
        'company'
      )
      ORDER BY "createdAt" ASC, id ASC
    ) AS rn
  FROM "Company"
  WHERE "slug" IS NULL
)
UPDATE "Company" c
SET "slug" = CASE
  WHEN b.rn = 1 THEN b.base_slug
  ELSE b.base_slug || '-' || SUBSTRING(c.id::text, 1, 8)
END
FROM base_slugs b
WHERE c.id = b.id;

ALTER TABLE "Company" ALTER COLUMN "slug" SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "Company_slug_key" ON "Company"("slug");
