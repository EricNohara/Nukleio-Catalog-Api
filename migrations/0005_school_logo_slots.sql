CREATE TABLE school_logo_slots (
    school_id TEXT NOT NULL REFERENCES educational_institutions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('lettermark', 'seal', 'symbol')),
    logo_key TEXT CHECK (logo_key IS NULL OR length(trim(logo_key)) > 0),
    PRIMARY KEY (school_id, kind)
);

-- A NULL key records an explicit missing mark. An absent row is still open.
