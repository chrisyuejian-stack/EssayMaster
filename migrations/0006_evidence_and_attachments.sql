-- P4-B：证据台账、项目外部附件、证据与分节稿全文检索索引

ALTER TABLE writing_projects ADD COLUMN evidence_seq INTEGER NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------------
-- 项目外部附件（数据表/CSV/档案摘录/扫描件，原件存 R2 projects/{project_id}/attachments/）
-- ---------------------------------------------------------------------------
CREATE TABLE project_attachments (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES writing_projects (id) ON DELETE CASCADE,
  filename       TEXT NOT NULL,
  mime_type      TEXT NOT NULL DEFAULT 'application/octet-stream',
  file_size      INTEGER NOT NULL DEFAULT 0,
  sha256         TEXT,
  r2_key         TEXT,
  kind           TEXT NOT NULL DEFAULT 'other'
                 CHECK (kind IN ('data', 'archive', 'literature', 'notes', 'image', 'other')),
  description    TEXT,
  extracted_text TEXT NOT NULL DEFAULT '',
  meta_json      TEXT NOT NULL DEFAULT '{}',
  created_by     TEXT NOT NULL DEFAULT 'user' CHECK (created_by IN ('user', 'ai')),
  client         TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX idx_project_attachments_project ON project_attachments (project_id, created_at);

-- ---------------------------------------------------------------------------
-- 证据台账（S5–S8 的事实底座，正文以 [[E1]] / [[E12]] 引用）
-- ---------------------------------------------------------------------------
CREATE TABLE evidence_items (
  id                   TEXT PRIMARY KEY,
  project_id           TEXT NOT NULL REFERENCES writing_projects (id) ON DELETE CASCADE,
  code                 TEXT NOT NULL,
  kind                 TEXT NOT NULL
                       CHECK (kind IN ('library_quote', 'library_paraphrase', 'external_literature',
                                       'data', 'archive', 'interview', 'other')),
  section_key          TEXT,
  slot_hint            TEXT,
  paper_id             TEXT REFERENCES papers (id) ON DELETE SET NULL,
  pdf_page             INTEGER,
  printed_page         TEXT,
  matched_in           TEXT CHECK (matched_in IS NULL OR matched_in IN ('body', 'footnote', 'cross_page')),
  exact_quote_verified INTEGER NOT NULL DEFAULT 0 CHECK (exact_quote_verified IN (0, 1)),
  claim_or_summary     TEXT NOT NULL,
  excerpt              TEXT,
  source_citation      TEXT,
  formatted_citations  TEXT NOT NULL DEFAULT '{}',
  attachment_id        TEXT REFERENCES project_attachments (id) ON DELETE SET NULL,
  status               TEXT NOT NULL DEFAULT 'needs_user'
                       CHECK (status IN ('verified', 'unverified_external', 'needs_user')),
  warnings             TEXT NOT NULL DEFAULT '[]',
  note                 TEXT,
  created_by           TEXT NOT NULL DEFAULT 'ai' CHECK (created_by IN ('user', 'ai')),
  client               TEXT,
  model                TEXT,
  session_id           TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_evidence_project_code ON evidence_items (project_id, code);
CREATE INDEX idx_evidence_project_section ON evidence_items (project_id, section_key, status);
CREATE INDEX idx_evidence_paper ON evidence_items (paper_id);

CREATE VIRTUAL TABLE evidence_items_fts USING fts5 (
  code,
  claim_or_summary,
  excerpt,
  source_citation,
  slot_hint,
  item_id UNINDEXED,
  project_id UNINDEXED,
  tokenize = 'trigram'
);

CREATE TRIGGER evidence_items_ai AFTER INSERT ON evidence_items BEGIN
  INSERT INTO evidence_items_fts (rowid, code, claim_or_summary, excerpt, source_citation, slot_hint, item_id, project_id)
  VALUES (new.rowid, new.code, new.claim_or_summary, coalesce(new.excerpt, ''), coalesce(new.source_citation, ''), coalesce(new.slot_hint, ''), new.id, new.project_id);
END;
CREATE TRIGGER evidence_items_ad AFTER DELETE ON evidence_items BEGIN
  DELETE FROM evidence_items_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER evidence_items_au AFTER UPDATE ON evidence_items BEGIN
  DELETE FROM evidence_items_fts WHERE rowid = old.rowid;
  INSERT INTO evidence_items_fts (rowid, code, claim_or_summary, excerpt, source_citation, slot_hint, item_id, project_id)
  VALUES (new.rowid, new.code, new.claim_or_summary, coalesce(new.excerpt, ''), coalesce(new.source_citation, ''), coalesce(new.slot_hint, ''), new.id, new.project_id);
END;

-- ---------------------------------------------------------------------------
-- 阶段产物与分节稿全文索引（供跨节检索与 S7 术语一致性检查）
-- ---------------------------------------------------------------------------
CREATE VIRTUAL TABLE project_artifacts_fts USING fts5 (
  content_md,
  section_key,
  kind,
  artifact_id UNINDEXED,
  project_id UNINDEXED,
  tokenize = 'trigram'
);

INSERT INTO project_artifacts_fts (rowid, content_md, section_key, kind, artifact_id, project_id)
SELECT rowid, content_md, coalesce(section_key, ''), kind, id, project_id FROM project_artifacts;

CREATE TRIGGER project_artifacts_ai AFTER INSERT ON project_artifacts BEGIN
  INSERT INTO project_artifacts_fts (rowid, content_md, section_key, kind, artifact_id, project_id)
  VALUES (new.rowid, new.content_md, coalesce(new.section_key, ''), new.kind, new.id, new.project_id);
END;
CREATE TRIGGER project_artifacts_ad AFTER DELETE ON project_artifacts BEGIN
  DELETE FROM project_artifacts_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER project_artifacts_au AFTER UPDATE ON project_artifacts BEGIN
  DELETE FROM project_artifacts_fts WHERE rowid = old.rowid;
  INSERT INTO project_artifacts_fts (rowid, content_md, section_key, kind, artifact_id, project_id)
  VALUES (new.rowid, new.content_md, coalesce(new.section_key, ''), new.kind, new.id, new.project_id);
END;
