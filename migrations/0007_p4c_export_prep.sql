-- P4 审计修补：已认可产物唯一性、成稿前置元数据、外部文献结构化题录

-- 若历史上出现同类同节多条 approved，仅保留最高版本，其余标为 superseded。
UPDATE project_artifacts AS a
SET status = 'superseded'
WHERE a.status = 'approved'
  AND EXISTS (
    SELECT 1 FROM project_artifacts b
    WHERE b.project_id = a.project_id
      AND b.kind = a.kind
      AND coalesce(b.section_key, '') = coalesce(a.section_key, '')
      AND b.status = 'approved'
      AND (b.version > a.version OR (b.version = a.version AND b.id > a.id))
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_artifacts_one_approved
  ON project_artifacts (project_id, kind, coalesce(section_key, ''))
  WHERE status = 'approved';

-- 成稿封面信息（S7/S8 导出用；均可空，兼容既有项目）
ALTER TABLE writing_projects ADD COLUMN abstract_zh TEXT;
ALTER TABLE writing_projects ADD COLUMN title_en TEXT;
ALTER TABLE writing_projects ADD COLUMN abstract_en TEXT;
ALTER TABLE writing_projects ADD COLUMN keywords_zh TEXT NOT NULL DEFAULT '[]';
ALTER TABLE writing_projects ADD COLUMN keywords_en TEXT NOT NULL DEFAULT '[]';
ALTER TABLE writing_projects ADD COLUMN author TEXT;
ALTER TABLE writing_projects ADD COLUMN affiliation TEXT;
ALTER TABLE writing_projects ADD COLUMN fund_note TEXT;

-- 库外文献结构化题录（JSON 对象；formatted_citations 仍保留自由文本回退）
ALTER TABLE evidence_items ADD COLUMN bib_json TEXT NOT NULL DEFAULT '{}';
