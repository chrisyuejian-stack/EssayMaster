-- 0010_discourse_units.sql
-- P5.5 段落级句群拓扑学习单元（从已精读 C 刊/SSCI 论文正文中自动回溯提炼完整自然段的句群推进结构、长短句呼吸轮廓与跨句衔接链）

CREATE TABLE IF NOT EXISTS style_discourse_units (
  id                  TEXT PRIMARY KEY,
  content_hash        TEXT NOT NULL UNIQUE,
  paper_id            TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  journal_id          TEXT REFERENCES journals(id) ON DELETE SET NULL,
  anchor_card_id      TEXT REFERENCES style_cards(id) ON DELETE SET NULL,
  language            TEXT NOT NULL DEFAULT 'zh',
  section_type        TEXT NOT NULL,
  move_name           TEXT,
  pdf_page            INTEGER NOT NULL,
  printed_page        TEXT,
  sentence_count      INTEGER NOT NULL,
  char_count          INTEGER NOT NULL,
  cadence_type        TEXT NOT NULL,
  cadence_label       TEXT NOT NULL,
  sentence_lengths    TEXT NOT NULL DEFAULT '[]',
  role_sequence       TEXT NOT NULL DEFAULT '[]',
  inter_sentence_links TEXT NOT NULL DEFAULT '[]',
  paragraph_skeleton  TEXT NOT NULL,
  original_paragraph  TEXT NOT NULL,
  quality_score       REAL NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discourse_units_lookup
  ON style_discourse_units (language, section_type, journal_id, quality_score DESC);

CREATE INDEX IF NOT EXISTS idx_discourse_units_paper
  ON style_discourse_units (paper_id);
