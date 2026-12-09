ALTER TABLE project_info ADD COLUMN script_template TEXT
    CHECK (script_template IS NULL OR script_template IN ('film', 'stage', 'animation', 'short'));

UPDATE project_info SET script_template = 'film' WHERE project_type = 'script';

CREATE TABLE manuscript_groups (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    sort_order INTEGER NOT NULL CHECK (sort_order >= 0)
) STRICT;

ALTER TABLE documents ADD COLUMN group_id TEXT REFERENCES manuscript_groups(id);

CREATE INDEX documents_by_group ON documents(group_id, sort_order, id);
