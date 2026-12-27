-- 0011_semantic_vectors.sql
-- P5.6 去国别化因果机制与论证句法同构向量索引（支持跨议题召回深层因果同构的理论模型、段落句群拓扑与句法骨架卡）

CREATE TABLE IF NOT EXISTS semantic_vectors (
  entity_type   TEXT NOT NULL CHECK (entity_type IN ('theory_model', 'discourse_unit', 'style_card')),
  entity_id     TEXT NOT NULL,
  paper_id      TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  journal_id    TEXT,
  language      TEXT NOT NULL DEFAULT 'zh',
  section_type  TEXT,
  move_name     TEXT,
  dim           INTEGER NOT NULL DEFAULT 256,
  vec_int8      BLOB NOT NULL,
  active_axes   TEXT NOT NULL DEFAULT '[]',
  source_hash   TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_semantic_vectors_lookup
  ON semantic_vectors (entity_type, language, section_type, journal_id);

CREATE INDEX IF NOT EXISTS idx_semantic_vectors_paper
  ON semantic_vectors (paper_id);
