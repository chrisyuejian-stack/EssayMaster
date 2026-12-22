-- P4-A：论文产线（写作项目、阶段产物版本链、外部文献雷达）

-- ---------------------------------------------------------------------------
-- 写作项目
-- ---------------------------------------------------------------------------
CREATE TABLE writing_projects (
  id                 TEXT PRIMARY KEY,
  title              TEXT NOT NULL,
  direction          TEXT NOT NULL,
  target_journal_ids TEXT NOT NULL DEFAULT '[]',   -- JSON 数组，首项为主投期刊
  preferences        TEXT NOT NULL DEFAULT '{}',   -- JSON：流派/方法/区域偏好、篇幅、截稿、忌讳等
  current_stage      TEXT NOT NULL DEFAULT 'brief'
                     CHECK (current_stage IN ('brief', 'landscape', 'topic', 'argument', 'outline', 'evidence', 'drafting', 'review', 'export')),
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done', 'archived')),
  created_by         TEXT NOT NULL DEFAULT 'ai' CHECK (created_by IN ('user', 'ai')),
  client             TEXT,
  model              TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX idx_writing_projects_status ON writing_projects (status, updated_at);

-- ---------------------------------------------------------------------------
-- 阶段产物（版本链 + 审核门禁）
-- ---------------------------------------------------------------------------
CREATE TABLE project_artifacts (
  id                   TEXT PRIMARY KEY,
  project_id           TEXT NOT NULL REFERENCES writing_projects (id) ON DELETE CASCADE,
  kind                 TEXT NOT NULL
                       CHECK (kind IN ('brief', 'landscape', 'topic_candidates', 'topic_card', 'argument', 'outline',
                                       'section_draft', 'review_report', 'manuscript')),
  section_key          TEXT,
  version              INTEGER NOT NULL,
  content_md           TEXT NOT NULL,
  content_json         TEXT NOT NULL DEFAULT '{}',
  warnings             TEXT NOT NULL DEFAULT '[]',
  status               TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'rejected', 'superseded')),
  gate_override_reason TEXT,
  review_note          TEXT,
  reviewed_by          TEXT,
  created_by           TEXT NOT NULL DEFAULT 'ai' CHECK (created_by IN ('user', 'ai')),
  client               TEXT,
  model                TEXT,
  session_id           TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  reviewed_at          TEXT
);
CREATE UNIQUE INDEX idx_project_artifacts_version ON project_artifacts (project_id, kind, coalesce(section_key, ''), version);
CREATE INDEX idx_project_artifacts_status ON project_artifacts (project_id, kind, status);

-- ---------------------------------------------------------------------------
-- 外部文献雷达（CNKI 等导出题录 + 摘要；只参与版图与查新，不进入正式文库）
-- ---------------------------------------------------------------------------
CREATE TABLE external_radar_items (
  id            TEXT PRIMARY KEY,
  project_id    TEXT REFERENCES writing_projects (id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  title_norm    TEXT NOT NULL,
  authors       TEXT NOT NULL DEFAULT '[]',
  journal       TEXT,
  pub_year      INTEGER,
  abstract      TEXT,
  keywords      TEXT NOT NULL DEFAULT '[]',
  source_format TEXT NOT NULL DEFAULT 'plain',
  raw           TEXT,
  client        TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX idx_radar_project ON external_radar_items (project_id);
CREATE INDEX idx_radar_title_norm ON external_radar_items (title_norm);

CREATE VIRTUAL TABLE external_radar_fts USING fts5 (
  title,
  abstract,
  keywords,
  authors,
  journal,
  item_id UNINDEXED,
  tokenize = 'trigram'
);

CREATE TRIGGER external_radar_ai AFTER INSERT ON external_radar_items BEGIN
  INSERT INTO external_radar_fts (rowid, title, abstract, keywords, authors, journal, item_id)
  VALUES (new.rowid, new.title, coalesce(new.abstract, ''), new.keywords, new.authors, coalesce(new.journal, ''), new.id);
END;
CREATE TRIGGER external_radar_ad AFTER DELETE ON external_radar_items BEGIN
  DELETE FROM external_radar_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER external_radar_au AFTER UPDATE ON external_radar_items BEGIN
  DELETE FROM external_radar_fts WHERE rowid = old.rowid;
  INSERT INTO external_radar_fts (rowid, title, abstract, keywords, authors, journal, item_id)
  VALUES (new.rowid, new.title, coalesce(new.abstract, ''), new.keywords, new.authors, coalesce(new.journal, ''), new.id);
END;

-- ---------------------------------------------------------------------------
-- 笔记 / 会话挂接写作项目（避免重建 notes 的 CHECK 约束：项目笔记用 target_type='general' + project_id）
-- ---------------------------------------------------------------------------
ALTER TABLE notes ADD COLUMN project_id TEXT;
CREATE INDEX idx_notes_project ON notes (project_id);
ALTER TABLE reading_sessions ADD COLUMN project_id TEXT;
