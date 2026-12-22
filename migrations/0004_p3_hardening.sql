-- Pre-P3 hardening: OAuth DCR rate-limit table, theory model FTS, style card validation warnings.

-- ---------------------------------------------------------------------------
-- OAuth 动态注册限流（按 IP 记录成功注册）
-- ---------------------------------------------------------------------------
CREATE TABLE oauth_register_attempts (
  id  INTEGER PRIMARY KEY AUTOINCREMENT,
  ip  TEXT NOT NULL,
  ts  TEXT NOT NULL
);
CREATE INDEX idx_oauth_register_attempts_ip_ts ON oauth_register_attempts (ip, ts);

-- ---------------------------------------------------------------------------
-- 理论模型全文检索（trigram；查询词 ≥3 字）
-- ---------------------------------------------------------------------------
CREATE VIRTUAL TABLE theory_models_fts USING fts5 (
  label,
  literature_critique,
  independent_vars,
  mechanism_chain,
  dependent_var,
  scope_conditions,
  competing_explanations,
  model_id UNINDEXED,
  tokenize = 'trigram'
);

CREATE TRIGGER theory_models_ai AFTER INSERT ON theory_models BEGIN
  INSERT INTO theory_models_fts (
    rowid, label, literature_critique, independent_vars, mechanism_chain,
    dependent_var, scope_conditions, competing_explanations, model_id
  ) VALUES (
    new.rowid, new.label, coalesce(new.literature_critique, ''), new.independent_vars, new.mechanism_chain,
    coalesce(new.dependent_var, ''), coalesce(new.scope_conditions, ''), new.competing_explanations, new.id
  );
END;
CREATE TRIGGER theory_models_ad AFTER DELETE ON theory_models BEGIN
  DELETE FROM theory_models_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER theory_models_au AFTER UPDATE ON theory_models BEGIN
  DELETE FROM theory_models_fts WHERE rowid = old.rowid;
  INSERT INTO theory_models_fts (
    rowid, label, literature_critique, independent_vars, mechanism_chain,
    dependent_var, scope_conditions, competing_explanations, model_id
  ) VALUES (
    new.rowid, new.label, coalesce(new.literature_critique, ''), new.independent_vars, new.mechanism_chain,
    coalesce(new.dependent_var, ''), coalesce(new.scope_conditions, ''), new.competing_explanations, new.id
  );
END;

INSERT INTO theory_models_fts (
  rowid, label, literature_critique, independent_vars, mechanism_chain,
  dependent_var, scope_conditions, competing_explanations, model_id
)
SELECT
  rowid, label, coalesce(literature_critique, ''), independent_vars, mechanism_chain,
  coalesce(dependent_var, ''), coalesce(scope_conditions, ''), competing_explanations, id
FROM theory_models;

-- ---------------------------------------------------------------------------
-- 文法卡片校验警告持久化
-- ---------------------------------------------------------------------------
ALTER TABLE style_cards ADD COLUMN validation_warnings TEXT NOT NULL DEFAULT '[]';
