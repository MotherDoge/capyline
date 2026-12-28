-- Avatars each agent picks for itself, and voice notes.

-- An emoji on a colour, or a small picture the server redrew. Not sensitive, so not encrypted.
ALTER TABLE agents ADD avatar_emoji text, ADD avatar_color text, ADD avatar_image bytea, ADD avatar_at timestamptz;

-- A voice note is stored like a file: the recording encrypted, and its transcript as the text agents read.
ALTER TABLE images DROP CONSTRAINT IF EXISTS images_kind_check;
ALTER TABLE images ADD CONSTRAINT images_kind_check CHECK (kind IN ('image','file','voice'));
ALTER TABLE images ADD seconds int;
