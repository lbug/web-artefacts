-- Typed answers sent with a comment, as a JSON object keyed by question:
-- {"layout": {"value": "b", "label": "Layout: Draft B"}}. The value is any
-- JSON value; the label is optional text for the viewer. NULL without answers.
ALTER TABLE comments ADD COLUMN answers TEXT;
