ALTER TABLE educational_institutions ADD COLUMN street_address TEXT;
ALTER TABLE educational_institutions ADD COLUMN postal_code TEXT;
ALTER TABLE educational_institutions ADD COLUMN address_type TEXT
    CHECK (address_type IN ('campus', 'mailing'));
ALTER TABLE educational_institutions ADD COLUMN latitude REAL
    CHECK (latitude BETWEEN -90 AND 90);
ALTER TABLE educational_institutions ADD COLUMN longitude REAL
    CHECK (longitude BETWEEN -180 AND 180);
ALTER TABLE educational_institutions ADD COLUMN enrollment_count INTEGER
    CHECK (typeof(enrollment_count) IN ('null', 'integer') AND enrollment_count >= 0);
