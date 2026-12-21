-- EssayMaster 初始 schema（对应 docs/design.md §5）
-- 约定：主键为 ULID 文本；时间为 ISO 8601（UTC）；JSON 字段以 TEXT 存储。
-- 溯源字段：created_by / client / model / review_status / created_at / updated_at / reviewed_at

-- ---------------------------------------------------------------------------
-- 期刊
-- ---------------------------------------------------------------------------
CREATE TABLE journals (
  id                TEXT PRIMARY KEY,
  name_zh           TEXT NOT NULL,
  name_en           TEXT,
  language          TEXT NOT NULL CHECK (language IN ('zh', 'en')),
  tier              TEXT NOT NULL CHECK (tier IN ('CSSCI', 'CSSCI_EXT', 'SSCI', 'OTHER')),
  tier_list_version TEXT,
  journal_group     TEXT CHECK (journal_group IN ('theory', 'policy', 'area', 'adjacent')),
  sponsor           TEXT,
  citation_style    TEXT,
  submission_notes  TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_journals_name_zh ON journals (name_zh);

-- ---------------------------------------------------------------------------
-- 受控词表
-- ---------------------------------------------------------------------------
CREATE TABLE taxonomy_terms (
  id            TEXT PRIMARY KEY,
  facet         TEXT NOT NULL CHECK (facet IN ('subfield', 'paradigm', 'methodology', 'rhetorical_move', 'region', 'topic')),
  name          TEXT NOT NULL,
  description   TEXT,
  parent_id     TEXT REFERENCES taxonomy_terms (id),
  aliases       TEXT NOT NULL DEFAULT '[]',
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'proposed', 'deprecated')),
  created_by    TEXT NOT NULL DEFAULT 'user' CHECK (created_by IN ('user', 'ai')),
  client        TEXT,
  model         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_terms_facet_name ON taxonomy_terms (facet, name);

-- ---------------------------------------------------------------------------
-- 文献与题录
-- ---------------------------------------------------------------------------
CREATE TABLE papers (
  id                  TEXT PRIMARY KEY,
  file_sha256         TEXT NOT NULL UNIQUE,
  title               TEXT NOT NULL,
  title_en            TEXT,
  subtitle            TEXT,
  authors             TEXT NOT NULL DEFAULT '[]',
  journal_id          TEXT REFERENCES journals (id),
  pub_year            INTEGER,
  volume              TEXT,
  issue               TEXT,
  page_start          TEXT,
  page_end            TEXT,
  doi                 TEXT,
  clc_code            TEXT,
  fund                TEXT,
  keywords            TEXT NOT NULL DEFAULT '[]',
  abstract            TEXT,
  language            TEXT NOT NULL DEFAULT 'zh' CHECK (language IN ('zh', 'en')),
  page_count          INTEGER NOT NULL DEFAULT 0,
  printed_page_offset INTEGER,
  r2_key              TEXT,
  file_size           INTEGER,
  status              TEXT NOT NULL DEFAULT 'uploaded'
                      CHECK (status IN ('uploaded', 'text_ready', 'triaged', 'theory_done', 'style_done', 'reviewed')),
  status_updated_at   TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX idx_papers_journal ON papers (journal_id);
CREATE INDEX idx_papers_status ON papers (status);
CREATE INDEX idx_papers_year ON papers (pub_year);

-- ---------------------------------------------------------------------------
-- 分页文本
-- ---------------------------------------------------------------------------
CREATE TABLE paper_pages (
  paper_id      TEXT NOT NULL REFERENCES papers (id) ON DELETE CASCADE,
  pdf_page      INTEGER NOT NULL,
  printed_page  TEXT,
  body_text     TEXT NOT NULL DEFAULT '',
  footnote_text TEXT NOT NULL DEFAULT '',
  text_source   TEXT NOT NULL DEFAULT 'pdfjs' CHECK (text_source IN ('pdfjs', 'ocr', 'manual')),
  quality       TEXT NOT NULL DEFAULT 'ok' CHECK (quality IN ('ok', 'garbled', 'ocr_low', 'empty')),
  PRIMARY KEY (paper_id, pdf_page)
);

-- 全文检索（trigram 分词支持中文子串匹配，查询词需 ≥3 字）
CREATE VIRTUAL TABLE paper_pages_fts USING fts5 (
  body_text,
  footnote_text,
  paper_id UNINDEXED,
  pdf_page UNINDEXED,
  tokenize = 'trigram'
);

CREATE TRIGGER paper_pages_ai AFTER INSERT ON paper_pages BEGIN
  INSERT INTO paper_pages_fts (rowid, body_text, footnote_text, paper_id, pdf_page)
  VALUES (new.rowid, new.body_text, new.footnote_text, new.paper_id, new.pdf_page);
END;
CREATE TRIGGER paper_pages_ad AFTER DELETE ON paper_pages BEGIN
  DELETE FROM paper_pages_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER paper_pages_au AFTER UPDATE OF body_text, footnote_text ON paper_pages BEGIN
  DELETE FROM paper_pages_fts WHERE rowid = old.rowid;
  INSERT INTO paper_pages_fts (rowid, body_text, footnote_text, paper_id, pdf_page)
  VALUES (new.rowid, new.body_text, new.footnote_text, new.paper_id, new.pdf_page);
END;

-- ---------------------------------------------------------------------------
-- 分拣与论证（每篇 0..1）
-- ---------------------------------------------------------------------------
CREATE TABLE paper_analysis (
  paper_id        TEXT PRIMARY KEY REFERENCES papers (id) ON DELETE CASCADE,
  core_question   TEXT,
  core_argument   TEXT,
  research_design TEXT,
  contributions   TEXT NOT NULL DEFAULT '[]',
  limitations     TEXT,
  section_outline TEXT NOT NULL DEFAULT '[]',
  created_by      TEXT NOT NULL DEFAULT 'ai' CHECK (created_by IN ('user', 'ai')),
  client          TEXT,
  model           TEXT,
  review_status   TEXT NOT NULL DEFAULT 'draft' CHECK (review_status IN ('draft', 'approved', 'rejected')),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  reviewed_at     TEXT
);

-- ---------------------------------------------------------------------------
-- 理论与因果机制（每篇 0..N）—— P2 写入，P1 先建表
-- ---------------------------------------------------------------------------
CREATE TABLE theory_models (
  id                     TEXT PRIMARY KEY,
  paper_id               TEXT NOT NULL REFERENCES papers (id) ON DELETE CASCADE,
  label                  TEXT NOT NULL,
  paradigm_term_id       TEXT REFERENCES taxonomy_terms (id),
  literature_critique    TEXT,
  independent_vars       TEXT NOT NULL DEFAULT '[]',
  mechanism_chain        TEXT NOT NULL DEFAULT '[]',
  dependent_var          TEXT,
  scope_conditions       TEXT,
  competing_explanations TEXT NOT NULL DEFAULT '[]',
  empirical_cases        TEXT NOT NULL DEFAULT '[]',
  created_by             TEXT NOT NULL DEFAULT 'ai' CHECK (created_by IN ('user', 'ai')),
  client                 TEXT,
  model                  TEXT,
  review_status          TEXT NOT NULL DEFAULT 'draft' CHECK (review_status IN ('draft', 'approved', 'rejected')),
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  reviewed_at            TEXT
);
CREATE INDEX idx_theory_paper ON theory_models (paper_id);
CREATE INDEX idx_theory_paradigm ON theory_models (paradigm_term_id);

-- ---------------------------------------------------------------------------
-- 去事实化文法与修辞卡片 —— P2 写入，P1 先建表
-- ---------------------------------------------------------------------------
CREATE TABLE style_cards (
  id                TEXT PRIMARY KEY,
  paper_id          TEXT NOT NULL REFERENCES papers (id) ON DELETE CASCADE,
  journal_id        TEXT REFERENCES journals (id),
  language          TEXT NOT NULL DEFAULT 'zh' CHECK (language IN ('zh', 'en')),
  section_type      TEXT NOT NULL CHECK (section_type IN (
                      'abstract', 'introduction', 'literature_review', 'theory_framework', 'research_design',
                      'case_tracing', 'quantitative_discussion', 'conclusion', 'footnote_debate')),
  move_term_id      TEXT REFERENCES taxonomy_terms (id),
  abstract_skeleton TEXT NOT NULL,
  original_excerpt  TEXT NOT NULL,
  excerpt_pdf_page  INTEGER NOT NULL,
  connectors        TEXT NOT NULL DEFAULT '[]',
  usage_notes       TEXT,
  created_by        TEXT NOT NULL DEFAULT 'ai' CHECK (created_by IN ('user', 'ai')),
  client            TEXT,
  model             TEXT,
  review_status     TEXT NOT NULL DEFAULT 'draft' CHECK (review_status IN ('draft', 'approved', 'rejected')),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  reviewed_at       TEXT
);
CREATE INDEX idx_cards_journal_section ON style_cards (journal_id, section_type);
CREATE INDEX idx_cards_move ON style_cards (move_term_id);
CREATE INDEX idx_cards_paper ON style_cards (paper_id);

CREATE VIRTUAL TABLE style_cards_fts USING fts5 (
  abstract_skeleton,
  connectors,
  usage_notes,
  card_id UNINDEXED,
  tokenize = 'trigram'
);
CREATE TRIGGER style_cards_ai AFTER INSERT ON style_cards BEGIN
  INSERT INTO style_cards_fts (rowid, abstract_skeleton, connectors, usage_notes, card_id)
  VALUES (new.rowid, new.abstract_skeleton, new.connectors, coalesce(new.usage_notes, ''), new.id);
END;
CREATE TRIGGER style_cards_ad AFTER DELETE ON style_cards BEGIN
  DELETE FROM style_cards_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER style_cards_au AFTER UPDATE ON style_cards BEGIN
  DELETE FROM style_cards_fts WHERE rowid = old.rowid;
  INSERT INTO style_cards_fts (rowid, abstract_skeleton, connectors, usage_notes, card_id)
  VALUES (new.rowid, new.abstract_skeleton, new.connectors, coalesce(new.usage_notes, ''), new.id);
END;

-- ---------------------------------------------------------------------------
-- 论文标签
-- ---------------------------------------------------------------------------
CREATE TABLE paper_tags (
  paper_id      TEXT NOT NULL REFERENCES papers (id) ON DELETE CASCADE,
  term_id       TEXT NOT NULL REFERENCES taxonomy_terms (id),
  source        TEXT NOT NULL DEFAULT 'ai' CHECK (source IN ('user', 'ai')),
  client        TEXT,
  review_status TEXT NOT NULL DEFAULT 'draft' CHECK (review_status IN ('draft', 'approved', 'rejected')),
  created_at    TEXT NOT NULL,
  PRIMARY KEY (paper_id, term_id)
);
CREATE INDEX idx_paper_tags_term ON paper_tags (term_id);

-- ---------------------------------------------------------------------------
-- 期刊风格档案（多版本）—— P3 写入，P1 先建表
-- ---------------------------------------------------------------------------
CREATE TABLE journal_profiles (
  id                 TEXT PRIMARY KEY,
  journal_id         TEXT NOT NULL REFERENCES journals (id),
  version            INTEGER NOT NULL,
  is_current         INTEGER NOT NULL DEFAULT 1,
  based_on_paper_ids TEXT NOT NULL DEFAULT '[]',
  structure_patterns TEXT,
  preferred_moves    TEXT,
  stylistic_traits   TEXT,
  taboos             TEXT,
  citation_format    TEXT,
  summary            TEXT,
  created_by         TEXT NOT NULL DEFAULT 'ai' CHECK (created_by IN ('user', 'ai')),
  client             TEXT,
  model              TEXT,
  review_status      TEXT NOT NULL DEFAULT 'draft' CHECK (review_status IN ('draft', 'approved', 'rejected')),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  reviewed_at        TEXT
);
CREATE UNIQUE INDEX idx_profiles_journal_version ON journal_profiles (journal_id, version);

-- ---------------------------------------------------------------------------
-- 阅读会话
-- ---------------------------------------------------------------------------
CREATE TABLE reading_sessions (
  id             TEXT PRIMARY KEY,
  client         TEXT,
  model          TEXT,
  goal           TEXT,
  started_at     TEXT NOT NULL,
  ended_at       TEXT,
  paper_ids      TEXT NOT NULL DEFAULT '[]',
  summary        TEXT,
  decisions      TEXT,
  open_questions TEXT
);

-- ---------------------------------------------------------------------------
-- 笔记与意见
-- ---------------------------------------------------------------------------
CREATE TABLE notes (
  id          TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('paper', 'theory_model', 'style_card', 'journal', 'term', 'session', 'general')),
  target_id   TEXT,
  author      TEXT NOT NULL CHECK (author IN ('user', 'ai')),
  kind        TEXT NOT NULL DEFAULT 'opinion' CHECK (kind IN ('opinion', 'correction', 'question', 'insight')),
  content     TEXT NOT NULL,
  session_id  TEXT REFERENCES reading_sessions (id),
  client      TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_notes_target ON notes (target_type, target_id);

-- ---------------------------------------------------------------------------
-- 变更日志
-- ---------------------------------------------------------------------------
CREATE TABLE activity_log (
  id          TEXT PRIMARY KEY,
  ts          TEXT NOT NULL,
  actor       TEXT NOT NULL CHECK (actor IN ('user', 'ai', 'system')),
  client      TEXT,
  model       TEXT,
  action      TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id   TEXT,
  summary     TEXT,
  diff        TEXT
);
CREATE INDEX idx_activity_ts ON activity_log (ts);
CREATE INDEX idx_activity_entity ON activity_log (entity_type, entity_id);

-- ---------------------------------------------------------------------------
-- 静态访问令牌（仅存哈希）
-- ---------------------------------------------------------------------------
CREATE TABLE api_tokens (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
);

-- ---------------------------------------------------------------------------
-- 登录失败记录（限流用）
-- ---------------------------------------------------------------------------
CREATE TABLE login_attempts (
  id  INTEGER PRIMARY KEY AUTOINCREMENT,
  ip  TEXT NOT NULL,
  ts  TEXT NOT NULL
);
CREATE INDEX idx_login_attempts_ip_ts ON login_attempts (ip, ts);
