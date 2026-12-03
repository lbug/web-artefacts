-- Shapes the user drew over the preview for a comment, as JSON: the frame's
-- viewport size and scroll position, and rectangles and arrows normalized to
-- that viewport (see Annotation in src/store.ts). NULL without a drawing.
ALTER TABLE comments ADD COLUMN annotation TEXT;
