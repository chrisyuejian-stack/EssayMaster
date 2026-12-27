import type { Actor } from '../env';
import { d1LikePattern, newId, nowIso, parseJson } from '../lib/util';
import type { Facet, ReviewStatus } from '../shared/constants';
import type { TheoryModelPayload } from '../schemas';
import { activityStmt } from './activity';
import type { PaperRow } from './papers';
import { rebuildSemanticVectors } from './semantic-index';
import { findTerm, getTerm, type TermRow } from './taxonomy';

export class DomainValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** 解析并校验受控词表引用（必须属于指定 facet 且状态非 deprecated；active 与 proposed 均可直接绑定）。 */
export async function resolveActiveFacetTerm(
  db: D1Database,
  facet: Facet,
  termId?: string | null,
  termName?: string | null,
  opts: { required?: boolean } = {},
): Promise<TermRow | null> {
  let term: TermRow | null = null;
  if (termId && termId.trim()) {
    term = await getTerm(db, termId.trim());
    if (!term) {
      throw new DomainValidationError('term_not_found', `未找到词条 ID "${termId}"（facet=${facet}）。`);
    }
  } else if (termName && termName.trim()) {
    term = await findTerm(db, facet, termName.trim());
    if (!term) {
      throw new DomainValidationError(
        'term_not_found',
        `词表（facet=${facet}）中不存在“${termName.trim()}”。请先调用 get_taxonomy 查看现用与待审词条，或调用 propose_term 创建候选词条后立即绑定（严禁因词表暂缺而留空）。`,
      );
    }
  }

  if (!term) {
    if (opts.required) {
      throw new DomainValidationError('term_required', `必须指定有效的 ${facet} 词条（active 或 proposed 状态）。`);
    }
    return null;
  }

  if (term.facet !== facet) {
    throw new DomainValidationError('term_wrong_facet', `词条“${term.name}”（${term.id}）属于 ${term.facet}，而非 ${facet}。`);
  }
  if (term.status === 'deprecated') {
    throw new DomainValidationError(
      'term_deprecated',
      `词条“${term.name}”已停用（deprecated），不可直接引用；请改用有效词条。`,
    );
  }
  return term;
}

export interface IndependentVar {
  name: string;
  description: string;
}

export interface MechanismStep {
  step: string;
  description: string;
  evidence_pages: number[];
}

export interface CompetingExplanation {
  explanation: string;
  proponents?: string | null;
  how_ruled_out: string;
  evidence_pages?: number[];
}

export interface EmpiricalCase {
  case: string;
  period?: string | null;
  role?: string | null;
}

export interface TheoryModelRow {
  id: string;
  paper_id: string;
  paper_title?: string;
  journal_id?: string | null;
  journal_name?: string | null;
  pub_year?: number | null;
  label: string;
  paradigm_term_id: string | null;
  paradigm_name: string | null;
  literature_critique: string | null;
  independent_vars: IndependentVar[];
  mechanism_chain: MechanismStep[];
  dependent_var: string | null;
  scope_conditions: string | null;
  competing_explanations: CompetingExplanation[];
  empirical_cases: EmpiricalCase[];
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  review_status: ReviewStatus;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

type RawTheoryModel = Omit<
  TheoryModelRow,
  'independent_vars' | 'mechanism_chain' | 'competing_explanations' | 'empirical_cases'
> & {
  independent_vars: string;
  mechanism_chain: string;
  competing_explanations: string;
  empirical_cases: string;
};

const toTheoryModel = (r: RawTheoryModel): TheoryModelRow => ({
  ...r,
  independent_vars: parseJson<IndependentVar[]>(r.independent_vars, []),
  mechanism_chain: parseJson<MechanismStep[]>(r.mechanism_chain, []),
  competing_explanations: parseJson<CompetingExplanation[]>(r.competing_explanations, []),
  empirical_cases: parseJson<EmpiricalCase[]>(r.empirical_cases, []),
});

const SELECT_THEORY = `
  SELECT tm.*, t.name AS paradigm_name, p.title AS paper_title, p.journal_id, j.name_zh AS journal_name, p.pub_year
  FROM theory_models tm
  JOIN papers p ON p.id = tm.paper_id
  LEFT JOIN journals j ON j.id = p.journal_id
  LEFT JOIN taxonomy_terms t ON t.id = tm.paradigm_term_id
`;

export async function getTheoryModel(db: D1Database, id: string): Promise<TheoryModelRow | null> {
  const r = await db.prepare(`${SELECT_THEORY} WHERE tm.id = ?`).bind(id).first<RawTheoryModel>();
  return r ? toTheoryModel(r) : null;
}

export async function listTheoryModelsForPaper(db: D1Database, paperId: string): Promise<TheoryModelRow[]> {
  const { results } = await db
    .prepare(`${SELECT_THEORY} WHERE tm.paper_id = ? ORDER BY tm.created_at ASC`)
    .bind(paperId)
    .all<RawTheoryModel>();
  return results.map(toTheoryModel);
}

export interface TheoryModelFilters {
  paper_id?: string;
  journal_id?: string;
  paradigm_term_id?: string;
  review_status?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export async function listTheoryModels(
  db: D1Database,
  f: TheoryModelFilters,
): Promise<{ total: number; items: TheoryModelRow[] }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.paper_id) (where.push('tm.paper_id = ?'), params.push(f.paper_id));
  if (f.journal_id) (where.push('p.journal_id = ?'), params.push(f.journal_id));
  if (f.paradigm_term_id) (where.push('tm.paradigm_term_id = ?'), params.push(f.paradigm_term_id));
  if (f.review_status) (where.push('tm.review_status = ?'), params.push(f.review_status));
  const terms = (f.q ?? '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
  const longTerms = terms.filter((t) => [...t].length >= 3);
  const shortTerms = terms.filter((t) => [...t].length < 3);
  const likeFields = `(tm.label LIKE ? OR tm.literature_critique LIKE ? OR tm.independent_vars LIKE ? OR tm.mechanism_chain LIKE ? OR tm.dependent_var LIKE ? OR tm.scope_conditions LIKE ? OR tm.competing_explanations LIKE ? OR p.title LIKE ?)`;
  const pushLike = (term: string) => {
    const like = d1LikePattern(term);
    where.push(likeFields);
    params.push(like, like, like, like, like, like, like, like);
  };

  if (longTerms.length > 0) {
    const match = longTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
    const titleAnd = longTerms.map(() => 'p.title LIKE ?').join(' AND ');
    where.push(`(tm.rowid IN (SELECT rowid FROM theory_models_fts WHERE theory_models_fts MATCH ?) OR (${titleAnd}))`);
    params.push(match, ...longTerms.map((t) => d1LikePattern(t)));
  }
  for (const term of shortTerms) pushLike(term);

  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total =
    (
      await db
        .prepare(`SELECT count(*) AS n FROM theory_models tm JOIN papers p ON p.id = tm.paper_id ${w}`)
        .bind(...params)
        .first<{ n: number }>()
    )?.n ?? 0;
  const { results } = await db
    .prepare(`${SELECT_THEORY} ${w} ORDER BY tm.updated_at DESC LIMIT ? OFFSET ?`)
    .bind(...params, Math.min(f.limit ?? 50, 200), f.offset ?? 0)
    .all<RawTheoryModel>();
  return { total, items: results.map(toTheoryModel) };
}

function validateEvidencePages(input: TheoryModelPayload, pageCount: number): void {
  const maxPage = Math.max(pageCount, 1);
  const bad: string[] = [];
  for (const m of input.mechanism_chain ?? []) {
    for (const pg of m.evidence_pages ?? []) {
      if (pg < 1 || pg > maxPage) bad.push(`mechanism_chain[${m.step}]: 第 ${pg} 页`);
    }
  }
  for (const c of input.competing_explanations ?? []) {
    for (const pg of c.evidence_pages ?? []) {
      if (pg < 1 || pg > maxPage) bad.push(`competing_explanations[${c.explanation}]: 第 ${pg} 页`);
    }
  }
  if (bad.length > 0) {
    throw new DomainValidationError(
      'page_out_of_range',
      `evidence_pages 超出本文 PDF 页码范围（1..${maxPage}）：${bad.join('；')}。`,
    );
  }
}

export async function saveTheoryModel(
  db: D1Database,
  paper: PaperRow,
  input: TheoryModelPayload,
  actor: Actor,
  opts: { id?: string; overwrite_approved?: boolean } = {},
): Promise<{ id: string; created: boolean; model: TheoryModelRow }> {
  validateEvidencePages(input, paper.page_count);
  const paradigmTerm = await resolveActiveFacetTerm(db, 'paradigm', input.paradigm_term_id, input.paradigm);

  let existing: TheoryModelRow | null = null;
  if (opts.id) {
    existing = await getTheoryModel(db, opts.id);
    if (!existing) throw new DomainValidationError('not_found', `未找到理论模型 ${opts.id}。`);
    if (existing.paper_id !== paper.id) {
      throw new DomainValidationError('paper_mismatch', `理论模型 ${opts.id} 不属于论文 ${paper.id}。`);
    }
    if (existing.review_status === 'approved' && actor.actor === 'ai' && !opts.overwrite_approved) {
      throw new DomainValidationError(
        'already_approved',
        `理论模型 ${opts.id} 已由用户审核认可。若用户明确要求覆盖，请传 overwrite_approved=true。`,
      );
    }
  }

  const id = existing?.id ?? newId('th');
  const now = nowIso();
  const review: ReviewStatus = actor.actor === 'user' ? 'approved' : 'draft';

  if (existing) {
    await db.batch([
      db
        .prepare(
          `UPDATE theory_models
           SET label = ?, paradigm_term_id = ?, literature_critique = ?, independent_vars = ?,
               mechanism_chain = ?, dependent_var = ?, scope_conditions = ?, competing_explanations = ?,
               empirical_cases = ?, created_by = ?, client = ?, model = ?, review_status = ?,
               updated_at = ?, reviewed_at = ?
           WHERE id = ?`,
        )
        .bind(
          input.label,
          paradigmTerm?.id ?? null,
          input.literature_critique ?? null,
          JSON.stringify(input.independent_vars ?? []),
          JSON.stringify(input.mechanism_chain ?? []),
          input.dependent_var ?? null,
          input.scope_conditions ?? null,
          JSON.stringify(input.competing_explanations ?? []),
          JSON.stringify(input.empirical_cases ?? []),
          actor.actor,
          actor.client,
          actor.model ?? null,
          review,
          now,
          review === 'approved' ? now : null,
          id,
        ),
      activityStmt(db, actor, {
        action: 'update',
        entity_type: 'theory_model',
        entity_id: id,
        summary: `${paper.title} · ${input.label}`,
        diff: input,
      }),
    ]);
  } else {
    await db.batch([
      db
        .prepare(
          `INSERT INTO theory_models (
             id, paper_id, label, paradigm_term_id, literature_critique, independent_vars,
             mechanism_chain, dependent_var, scope_conditions, competing_explanations, empirical_cases,
             created_by, client, model, review_status, created_at, updated_at, reviewed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          paper.id,
          input.label,
          paradigmTerm?.id ?? null,
          input.literature_critique ?? null,
          JSON.stringify(input.independent_vars ?? []),
          JSON.stringify(input.mechanism_chain ?? []),
          input.dependent_var ?? null,
          input.scope_conditions ?? null,
          JSON.stringify(input.competing_explanations ?? []),
          JSON.stringify(input.empirical_cases ?? []),
          actor.actor,
          actor.client,
          actor.model ?? null,
          review,
          now,
          now,
          review === 'approved' ? now : null,
        ),
      activityStmt(db, actor, {
        action: 'create',
        entity_type: 'theory_model',
        entity_id: id,
        summary: `${paper.title} · ${input.label}`,
        diff: input,
      }),
    ]);
  }

  await rebuildSemanticVectors(db, {
    paper_id: paper.id,
    entity_types: ['theory_model'],
  }).catch(() => {});

  const saved = (await getTheoryModel(db, id))!;
  return { id, created: !existing, model: saved };
}

export async function reviewTheoryModel(
  db: D1Database,
  id: string,
  status: ReviewStatus,
  actor: Actor,
): Promise<TheoryModelRow | null> {
  const existing = await getTheoryModel(db, id);
  if (!existing) return null;
  const now = nowIso();
  await db.batch([
    db
      .prepare('UPDATE theory_models SET review_status = ?, reviewed_at = ?, updated_at = ? WHERE id = ?')
      .bind(status, now, now, id),
    activityStmt(db, actor, {
      action: status === 'approved' ? 'approve' : status === 'rejected' ? 'reject' : 'update',
      entity_type: 'theory_model',
      entity_id: id,
      summary: existing.label,
    }),
  ]);
  if (status === 'rejected') {
    await db
      .prepare("DELETE FROM semantic_vectors WHERE entity_type = 'theory_model' AND entity_id = ?")
      .bind(id)
      .run()
      .catch(() => {});
  } else {
    await rebuildSemanticVectors(db, {
      paper_id: existing.paper_id,
      entity_types: ['theory_model'],
    }).catch(() => {});
  }
  return getTheoryModel(db, id);
}

export async function deleteTheoryModel(
  db: D1Database,
  id: string,
  actor: Actor,
  opts: { overwrite_approved?: boolean } = {},
): Promise<boolean> {
  const existing = await getTheoryModel(db, id);
  if (!existing) return false;
  if (existing.review_status === 'approved' && actor.actor === 'ai' && !opts.overwrite_approved) {
    throw new DomainValidationError(
      'already_approved',
      `理论模型 ${id} 已由用户审核认可。若用户明确要求删除，请传 overwrite_approved=true。`,
    );
  }
  await db.batch([
    db.prepare("DELETE FROM notes WHERE target_type = 'theory_model' AND target_id = ?").bind(id),
    db.prepare("DELETE FROM semantic_vectors WHERE entity_type = 'theory_model' AND entity_id = ?").bind(id),
    db.prepare('DELETE FROM theory_models WHERE id = ?').bind(id),
    activityStmt(db, actor, {
      action: 'delete',
      entity_type: 'theory_model',
      entity_id: id,
      summary: existing.label,
    }),
  ]);
  return true;
}
