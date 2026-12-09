CREATE TABLE history_baselines (
    branch_id TEXT NOT NULL REFERENCES branches(id),
    document_id TEXT NOT NULL REFERENCES documents(id),
    started_at TEXT NOT NULL,
    PRIMARY KEY (branch_id, document_id)
) STRICT;

INSERT INTO history_baselines SELECT branch_id, document_id, saved_at FROM autosave_state;
