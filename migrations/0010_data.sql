-- Live data agents push to a page (push_data): the latest value per artifact
-- and key, as JSON. It belongs to the artifact, not a version, so it survives
-- republishing.
CREATE TABLE IF NOT EXISTS data (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  key         TEXT NOT NULL,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (artifact_id, key)
);
