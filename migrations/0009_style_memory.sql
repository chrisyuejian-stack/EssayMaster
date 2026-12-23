-- P5: 作者行文记忆 × 库内文法协同系统
-- 规则（Jasmine 偏好 / 期刊档案 / 语料挖掘 / 内置检测）统一入库，与文法卡、语料基线经同一仲裁层输出。
-- 文风规则最高只到 warn，绝不硬性阻断；学术诚信红线不在本表。

CREATE TABLE IF NOT EXISTS style_rules (
  id                   TEXT PRIMARY KEY,
  version              INTEGER NOT NULL DEFAULT 1,
  supersedes_id        TEXT REFERENCES style_rules (id) ON DELETE SET NULL,
  scope_level          TEXT NOT NULL CHECK (scope_level IN ('global', 'language', 'section_type', 'journal', 'journal_section', 'project')),
  journal_id           TEXT REFERENCES journals (id) ON DELETE SET NULL,
  section_type         TEXT,
  language             TEXT CHECK (language IS NULL OR language IN ('zh', 'en')),
  project_id           TEXT REFERENCES writing_projects (id) ON DELETE CASCADE,
  proposed_scope_json  TEXT NOT NULL DEFAULT '{}',
  rule_kind            TEXT NOT NULL CHECK (rule_kind IN ('avoid', 'prefer', 'structure', 'lexicon')),
  statement            TEXT NOT NULL,
  rationale            TEXT,
  applies_when         TEXT,
  exceptions           TEXT,
  exempt_section_types TEXT NOT NULL DEFAULT '[]',
  detector             TEXT,
  severity             TEXT NOT NULL DEFAULT 'warn' CHECK (severity IN ('hint', 'warn')),
  origin               TEXT NOT NULL CHECK (origin IN ('user_correction', 'user_edit', 'user_endorsement', 'journal_profile', 'corpus_mined', 'system_builtin')),
  user_quote           TEXT,
  source_note_ids      TEXT NOT NULL DEFAULT '[]',
  source_artifact_ids  TEXT NOT NULL DEFAULT '[]',
  corpus_evidence      TEXT NOT NULL DEFAULT '{}',
  triggered_count      INTEGER NOT NULL DEFAULT 0,
  fixed_count          INTEGER NOT NULL DEFAULT 0,
  overridden_count     INTEGER NOT NULL DEFAULT 0,
  allowed_count        INTEGER NOT NULL DEFAULT 0,
  disallowed_count     INTEGER NOT NULL DEFAULT 0,
  firm_never_count     INTEGER NOT NULL DEFAULT 0,
  suppression_level    INTEGER NOT NULL DEFAULT 0 CHECK (suppression_level IN (0, 1, 2)),
  last_triggered_at    TEXT,
  status               TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'active', 'narrowed', 'retired', 'rejected')),
  created_by           TEXT NOT NULL DEFAULT 'ai' CHECK (created_by IN ('user', 'ai', 'system')),
  client               TEXT,
  model                TEXT,
  session_id           TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  reviewed_at          TEXT,
  review_note          TEXT
);
CREATE INDEX IF NOT EXISTS idx_style_rules_scope ON style_rules (status, scope_level);
CREATE INDEX IF NOT EXISTS idx_style_rules_journal ON style_rules (journal_id, section_type);
CREATE INDEX IF NOT EXISTS idx_style_rules_project ON style_rules (project_id);

-- 机制 7：冲突裁决。库内写法（卡片 / 正文段落）或草稿句与规则冲突时，Jasmine 的逐案裁决与原话。
CREATE TABLE IF NOT EXISTS style_rule_adjudications (
  id                      TEXT PRIMARY KEY,
  rule_id                 TEXT NOT NULL REFERENCES style_rules (id) ON DELETE CASCADE,
  case_kind               TEXT NOT NULL CHECK (case_kind IN ('card', 'corpus_passage', 'draft_sentence')),
  card_id                 TEXT REFERENCES style_cards (id) ON DELETE SET NULL,
  paper_id                TEXT REFERENCES papers (id) ON DELETE SET NULL,
  artifact_id             TEXT REFERENCES project_artifacts (id) ON DELETE SET NULL,
  pdf_page                INTEGER,
  printed_page            TEXT,
  section_type            TEXT,
  excerpt                 TEXT NOT NULL,
  context_before          TEXT,
  context_after           TEXT,
  verdict                 TEXT NOT NULL CHECK (verdict IN ('allowed_here', 'disallowed_here', 'never')),
  user_reason             TEXT NOT NULL,
  learned_condition       TEXT,
  applies_to_section_type TEXT,
  client                  TEXT,
  model                   TEXT,
  session_id              TEXT,
  created_at              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_style_adj_rule ON style_rule_adjudications (rule_id, verdict);
CREATE INDEX IF NOT EXISTS idx_style_adj_card ON style_rule_adjudications (card_id);

CREATE TABLE IF NOT EXISTS style_exemplars (
  id                 TEXT PRIMARY KEY,
  rule_id            TEXT REFERENCES style_rules (id) ON DELETE SET NULL,
  project_id         TEXT REFERENCES writing_projects (id) ON DELETE CASCADE,
  before_artifact_id TEXT REFERENCES project_artifacts (id) ON DELETE SET NULL,
  after_artifact_id  TEXT REFERENCES project_artifacts (id) ON DELETE SET NULL,
  section_type       TEXT,
  journal_id         TEXT REFERENCES journals (id) ON DELETE SET NULL,
  before_text        TEXT NOT NULL,
  after_text         TEXT NOT NULL,
  before_skeleton    TEXT,
  after_skeleton     TEXT,
  diagnosis          TEXT,
  author_of_after    TEXT NOT NULL DEFAULT 'ai' CHECK (author_of_after IN ('user', 'ai_approved', 'ai')),
  status             TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'gold', 'rejected')),
  client             TEXT,
  model              TEXT,
  session_id         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_style_exemplars_rule ON style_exemplars (rule_id, status);
CREATE INDEX IF NOT EXISTS idx_style_exemplars_project ON style_exemplars (project_id, after_artifact_id);
CREATE INDEX IF NOT EXISTS idx_style_exemplars_section ON style_exemplars (section_type, status);

CREATE TABLE IF NOT EXISTS style_card_signals (
  id          TEXT PRIMARY KEY,
  card_id     TEXT NOT NULL REFERENCES style_cards (id) ON DELETE CASCADE,
  project_id  TEXT REFERENCES writing_projects (id) ON DELETE CASCADE,
  artifact_id TEXT REFERENCES project_artifacts (id) ON DELETE SET NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('referenced', 'in_approved_draft', 'in_rejected_draft', 'rewritten_away', 'user_endorsed')),
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_style_card_signals_card ON style_card_signals (card_id, outcome);
CREATE UNIQUE INDEX IF NOT EXISTS idx_style_card_signals_uniq ON style_card_signals (card_id, coalesce(artifact_id, ''), outcome);

CREATE TABLE IF NOT EXISTS style_rule_card_links (
  rule_id    TEXT NOT NULL REFERENCES style_rules (id) ON DELETE CASCADE,
  card_id    TEXT NOT NULL REFERENCES style_cards (id) ON DELETE CASCADE,
  relation   TEXT NOT NULL CHECK (relation IN ('exemplifies', 'tension', 'exception')),
  note       TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (rule_id, card_id)
);
CREATE INDEX IF NOT EXISTS idx_style_rule_card_links_card ON style_rule_card_links (card_id);

-- 已精读论文正文按章节切分后的文风基线（期刊 × 章节类型）。
CREATE TABLE IF NOT EXISTS journal_style_metrics (
  journal_id   TEXT NOT NULL REFERENCES journals (id) ON DELETE CASCADE,
  section_type TEXT NOT NULL,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  paper_count  INTEGER NOT NULL DEFAULT 0,
  char_count   INTEGER NOT NULL DEFAULT 0,
  computed_at  TEXT NOT NULL,
  PRIMARY KEY (journal_id, section_type)
);

-- 内置检测迁移为规则行（与 Jasmine 规则同一引擎、同一作用域与仲裁）。
INSERT OR IGNORE INTO style_rules (id, scope_level, language, rule_kind, statement, rationale, applies_when, exceptions, detector, severity, origin, status, created_by, created_at, updated_at)
VALUES
  ('sr_builtin_cliche', 'language', 'zh', 'avoid',
   '正文不用“值得注意的是”“总而言之”“综上所述”“不难发现”等模板套话',
   '原 draft-checks 内置检测；此类套话不承担论证功能', '中文正文各章节', '直接引语内出现时不计',
   '{"type":"builtin","id":"cliche_phrases"}', 'warn', 'system_builtin', 'active', 'system',
   '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z'),
  ('sr_builtin_shouxian', 'language', 'zh', 'avoid',
   '不以“首先……其次……”串联论证层次，改用因果递进或实质命题衔接',
   '原 draft-checks 内置检测', '中文正文各章节', NULL,
   '{"type":"builtin","id":"shouxian_qici"}', 'warn', 'system_builtin', 'active', 'system',
   '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z'),
  ('sr_builtin_numbered', 'language', 'zh', 'avoid',
   '慎用“第一，……第二，……第三，”机械枚举推进正文',
   '原 draft-checks 内置检测；库内部分期刊研究设计节列研究问题时常用，体检按目标期刊同章节卡片自动校准', '中文正文各章节',
   '目标期刊同章节已认可卡片使用同类枚举时自动降为提示',
   '{"type":"builtin","id":"numbered_enumeration"}', 'warn', 'system_builtin', 'active', 'system',
   '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z'),
  ('sr_builtin_para_opener', 'language', 'zh', 'avoid',
   '相邻自然段不以同一四字连接词起首',
   '原 draft-checks 内置检测', '中文正文各章节', NULL,
   '{"type":"builtin","id":"repeated_paragraph_opener"}', 'warn', 'system_builtin', 'active', 'system',
   '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
