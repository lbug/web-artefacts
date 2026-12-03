-- When the user archived the artifact: hidden from the gallery, lists, search
-- and the agents' notes, and deleted for good by `web-artefacts prune`.
-- NULL for active artifacts; a new version clears it.
ALTER TABLE artifacts ADD COLUMN archived_at TEXT;
