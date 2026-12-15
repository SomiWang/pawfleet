-- Step 3b: charging docks and patrol missions planned in the web UI

-- The robot reports its own charging dock in its online status; the map highlights it
ALTER TABLE robots ADD COLUMN IF NOT EXISTS dock jsonb;

-- Mission runs are looked up by command (start_mission result) and by mission (progress list)
CREATE INDEX IF NOT EXISTS mission_runs_mission_idx ON mission_runs (mission_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mission_runs_command_idx ON mission_runs (command_id);
