CREATE TABLE project_info (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT NOT NULL UNIQUE,
    project_type TEXT NOT NULL CHECK (project_type IN ('novel', 'film', 'stage', 'short', 'animation')),
    format_version INTEGER NOT NULL CHECK (format_version >= 1)
) STRICT;

CREATE TABLE documents (
    id TEXT PRIMARY KEY NOT NULL,
    parent_id TEXT REFERENCES documents(id),
    kind TEXT NOT NULL CHECK (kind IN ('chapter', 'scene', 'cut', 'episode')),
    title TEXT NOT NULL CHECK (length(trim(title)) > 0),
    sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
    CHECK (parent_id IS NULL OR parent_id <> id)
) STRICT;

CREATE TABLE branches (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
    is_main INTEGER NOT NULL DEFAULT 0 CHECK (is_main IN (0, 1))
) STRICT;

CREATE UNIQUE INDEX one_main_branch ON branches(is_main) WHERE is_main = 1;

CREATE TABLE content_objects (
    hash TEXT PRIMARY KEY NOT NULL
        CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*')
) STRICT;

CREATE TABLE autosave_state (
    branch_id TEXT NOT NULL REFERENCES branches(id),
    document_id TEXT NOT NULL REFERENCES documents(id),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    object_hash TEXT NOT NULL REFERENCES content_objects(hash),
    saved_at TEXT NOT NULL,
    PRIMARY KEY (branch_id, document_id)
) STRICT;

CREATE TABLE revisions (
    id TEXT PRIMARY KEY NOT NULL,
    branch_id TEXT NOT NULL REFERENCES branches(id),
    document_id TEXT NOT NULL REFERENCES documents(id),
    parent_id TEXT,
    object_hash TEXT NOT NULL REFERENCES content_objects(hash),
    source TEXT NOT NULL CHECK (source IN ('manual', 'automatic', 'protect', 'restore')),
    created_at TEXT NOT NULL,
    UNIQUE (branch_id, document_id, id),
    FOREIGN KEY (branch_id, document_id, parent_id)
        REFERENCES revisions(branch_id, document_id, id)
) STRICT;

CREATE TABLE branch_heads (
    branch_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    PRIMARY KEY (branch_id, document_id),
    FOREIGN KEY (branch_id, document_id, revision_id)
        REFERENCES revisions(branch_id, document_id, id)
) STRICT;

CREATE TABLE operation_receipts (
    operation_id TEXT PRIMARY KEY NOT NULL,
    operation_kind TEXT NOT NULL CHECK (operation_kind IN ('save_working_state', 'create_revision')),
    branch_id TEXT NOT NULL REFERENCES branches(id),
    document_id TEXT NOT NULL REFERENCES documents(id),
    expected_generation INTEGER NOT NULL CHECK (expected_generation >= 0),
    object_hash TEXT NOT NULL REFERENCES content_objects(hash),
    committed_generation INTEGER,
    revision_id TEXT,
    FOREIGN KEY (branch_id, document_id, revision_id)
        REFERENCES revisions(branch_id, document_id, id),
    CHECK (
        (operation_kind = 'save_working_state'
            AND committed_generation IS NOT NULL
            AND committed_generation = expected_generation + 1 AND revision_id IS NULL)
        OR (operation_kind = 'create_revision'
            AND expected_generation >= 1
            AND committed_generation IS NULL AND revision_id IS NOT NULL)
    )
) STRICT;

CREATE TABLE migration_history (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
) STRICT;
