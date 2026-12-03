-- The comments an agent's note answers, as a JSON array of comment ids:
-- [12, 13]. NULL for comments that answer nothing.
ALTER TABLE comments ADD COLUMN reply_to TEXT;
