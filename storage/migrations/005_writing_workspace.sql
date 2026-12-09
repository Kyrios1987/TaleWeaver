CREATE TABLE manuscript_counts (
    branch_id TEXT NOT NULL REFERENCES branches(id),
    document_id TEXT NOT NULL REFERENCES documents(id),
    count INTEGER NOT NULL CHECK (count >= 0),
    PRIMARY KEY (branch_id, document_id)
) STRICT;

CREATE TABLE writing_days (
    day TEXT PRIMARY KEY NOT NULL,
    net INTEGER NOT NULL
) STRICT;

CREATE TABLE planning_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    generation INTEGER NOT NULL DEFAULT 0,
    content TEXT NOT NULL
) STRICT;

INSERT INTO planning_state VALUES (1, 0, '{}');
