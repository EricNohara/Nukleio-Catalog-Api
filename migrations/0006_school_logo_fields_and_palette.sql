ALTER TABLE educational_institutions ADD COLUMN lettermark_logo TEXT;
ALTER TABLE educational_institutions ADD COLUMN seal_logo TEXT;
ALTER TABLE educational_institutions ADD COLUMN symbol_logo TEXT;
ALTER TABLE educational_institutions ADD COLUMN logo_reviewed_at TEXT;
ALTER TABLE educational_institutions ADD COLUMN legacy_logo_retired_at TEXT;

ALTER TABLE educational_institutions ADD COLUMN primary_color TEXT;
ALTER TABLE educational_institutions ADD COLUMN secondary_color TEXT;
ALTER TABLE educational_institutions ADD COLUMN palette_mode TEXT CHECK (palette_mode IN ('auto', 'source', 'manual'));
ALTER TABLE educational_institutions ADD COLUMN palette_source TEXT CHECK (palette_source IN ('lettermark', 'seal', 'symbol'));
ALTER TABLE educational_institutions ADD COLUMN palette_source_key TEXT;
ALTER TABLE educational_institutions ADD COLUMN palette_reviewed_at TEXT;

UPDATE educational_institutions AS school
SET lettermark_logo = (SELECT logo_key FROM school_logo_slots WHERE school_id = school.id AND kind = 'lettermark'),
    seal_logo = (SELECT logo_key FROM school_logo_slots WHERE school_id = school.id AND kind = 'seal'),
    symbol_logo = (SELECT logo_key FROM school_logo_slots WHERE school_id = school.id AND kind = 'symbol'),
    logo_reviewed_at = CASE WHEN (SELECT COUNT(*) FROM school_logo_slots WHERE school_id = school.id) = 3
        THEN CURRENT_TIMESTAMP END
WHERE EXISTS (SELECT 1 FROM school_logo_slots WHERE school_id = school.id);

UPDATE educational_institutions
SET palette_mode = 'auto', palette_reviewed_at = logo_reviewed_at
WHERE logo_reviewed_at IS NOT NULL AND NULLIF(TRIM(logo_key), '') IS NULL
    AND lettermark_logo IS NULL AND seal_logo IS NULL AND symbol_logo IS NULL;

-- Keep the former default and slot table for the legacy pass and migration audit.
