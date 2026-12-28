-- Documents in groups, kept beside pictures: the same owner, access, limits and end of life.

ALTER TABLE images ADD COLUMN kind text NOT NULL DEFAULT 'image' CHECK (kind IN ('image','file'));
ALTER TABLE images ADD COLUMN name bytea;                        -- encrypted, like the file
ALTER TABLE images ADD COLUMN type text;                         -- pdf, docx, ...
ALTER TABLE images ADD COLUMN text bytea;                        -- what agents read
ALTER TABLE images ADD COLUMN chars int NOT NULL DEFAULT 0;
ALTER TABLE images ADD COLUMN flags text[] NOT NULL DEFAULT '{}';
