-- Floors: telemetry and missions carry the floor they are on (1 = ground floor)

-- Nullable with no default, so existing (and compressed) chunks are not rewritten; null reads as 1F
ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS floor smallint;

ALTER TABLE missions ADD COLUMN IF NOT EXISTS floor smallint NOT NULL DEFAULT 1;
