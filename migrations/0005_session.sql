-- The cockpit session (COCKPIT_SESSION) a version was published from, so a
-- terminal cockpit can show artifacts next to the agent that made them.
-- NULL outside cockpit.
ALTER TABLE versions ADD COLUMN session TEXT;
