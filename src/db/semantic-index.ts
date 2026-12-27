import {
  cosineSimilarityInt8,
  encodeIsomorphismVector,
  intersectIsomorphismAxes,
  SEMANTIC_VECTOR_DIM,
  toUint8Vec,
} from '../domain/semantic-isomorphism';
import { nowIso, parseJson } from '../lib/util';
import type { SectionType } from '../shared/constants';

export type SemanticEntityType = 'theory_model' | 'discourse_unit' | 'style_card';

export interface RebuildSemanticVectorsResult {
  theory_models_indexed: number;
  discourse_units_indexed: number;
  style_cards_indexed: number;
  total_indexed: number;
}

function fastTextHash(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

async function execChunked(db: D1Database, stmts: D1PreparedStatement[], chunkSize = 40): Promise<void> {
  for (let i = 0; i < stmts.length; i += chunkSize) {
    await db.batch(stmts.slice(i, i + chunkSize));
  }
}

/**
 * 为指定范围（单篇 paper_id、单刊 journal_id 或全库）构建/增量更新三类去事实化同构向量索引：
 * 1) theory_model：按去国别化 X → M → Y 因果机制链、文献黑箱切口与排他/边界条件编码；
 * 2) discourse_unit：按原刊整段去事实化句群骨架、分句角色序列与跨句衔接词链编码；
 * 3) style_card：按去事实化单句骨架、连接词与修辞意图编码。
 */
export async function rebuildSemanticVectors(
  db: D1Database,
  opts: {
    paper_id?: string | null;
    journal_id?: string | null;
    entity_types?: SemanticEntityType[];
  } = {},
): Promise<RebuildSemanticVectorsResult> {
  const types = new Set<SemanticEntityType>(
    opts.entity_types ?? ['theory_model', 'discourse_unit', 'style_card'],
  );
  const now = nowIso();
  let tmCount = 0;
  let duCount = 0;
  let scCount = 0;

  const upsertSql = `
    INSERT INTO semantic_vectors (
      entity_type, entity_id, paper_id, journal_id, language, section_type, move_name,
      dim, vec_int8, active_axes, source_hash, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (entity_type, entity_id) DO UPDATE SET
      paper_id = excluded.paper_id,
      journal_id = excluded.journal_id,
      language = excluded.language,
      section_type = excluded.section_type,
      move_name = excluded.move_name,
      dim = excluded.dim,
      vec_int8 = excluded.vec_int8,
      active_axes = excluded.active_axes,
      source_hash = excluded.source_hash,
      updated_at = excluded.updated_at`;

  // 1) Theory Models
  if (types.has('theory_model')) {
    const where = ["tm.review_status != 'rejected'"];
    const binds: unknown[] = [];
    if (opts.paper_id) (where.push('tm.paper_id = ?'), binds.push(opts.paper_id));
    if (opts.journal_id) (where.push('p.journal_id = ?'), binds.push(opts.journal_id));

    const { results: models } = await db
      .prepare(
        `SELECT tm.id, tm.paper_id, p.journal_id, p.language,
                tm.label, t.name AS paradigm_name, tm.literature_critique,
                tm.independent_vars, tm.mechanism_chain, tm.dependent_var,
                tm.scope_conditions, tm.competing_explanations
         FROM theory_models tm
         JOIN papers p ON p.id = tm.paper_id
         LEFT JOIN taxonomy_terms t ON t.id = tm.paradigm_term_id
         WHERE ${where.join(' AND ')}`,
      )
      .bind(...binds)
      .all<{
        id: string;
        paper_id: string;
        journal_id: string | null;
        language: 'zh' | 'en';
        label: string;
        paradigm_name: string | null;
        literature_critique: string | null;
        independent_vars: string;
        mechanism_chain: string;
        dependent_var: string | null;
        scope_conditions: string | null;
        competing_explanations: string;
      }>();

    const stmts: D1PreparedStatement[] = [];
    for (const m of models) {
      const ivs = parseJson<{ name?: string; description?: string }[]>(m.independent_vars, [])
        .map((v) => `${v.name ?? ''} ${v.description ?? ''}`)
        .join(' ');
      const mechs = parseJson<{ step?: string; description?: string }[]>(m.mechanism_chain, [])
        .map((s) => `${s.step ?? ''} ${s.description ?? ''}`)
        .join(' ');
      const comps = parseJson<{ explanation?: string; how_ruled_out?: string }[]>(m.competing_explanations, [])
        .map((c) => `${c.explanation ?? ''} ${c.how_ruled_out ?? ''}`)
        .join(' ');

      const structuralText = [
        m.label,
        m.paradigm_name ?? '',
        m.literature_critique ?? '',
        ivs,
        mechs,
        m.dependent_var ?? '',
        m.scope_conditions ?? '',
        comps,
      ]
        .filter(Boolean)
        .join(' ');

      const hash = fastTextHash(structuralText);
      const enc = encodeIsomorphismVector(structuralText);
      stmts.push(
        db
          .prepare(upsertSql)
          .bind(
            'theory_model',
            m.id,
            m.paper_id,
            m.journal_id,
            m.language ?? 'zh',
            null,
            m.paradigm_name,
            SEMANTIC_VECTOR_DIM,
            enc.vec_int8,
            JSON.stringify(enc.active_axes),
            hash,
            now,
          ),
      );
      tmCount++;
    }
    if (stmts.length) await execChunked(db, stmts);
  }

  // 2) Paragraph Discourse Units
  if (types.has('discourse_unit')) {
    const where: string[] = [];
    const binds: unknown[] = [];
    if (opts.paper_id) (where.push('du.paper_id = ?'), binds.push(opts.paper_id));
    if (opts.journal_id) (where.push('coalesce(du.journal_id, p.journal_id) = ?'), binds.push(opts.journal_id));

    const { results: units } = await db
      .prepare(
        `SELECT du.id, du.paper_id, coalesce(du.journal_id, p.journal_id) AS journal_id,
                du.language, du.section_type, du.move_name, du.cadence_label,
                du.role_sequence, du.inter_sentence_links, du.paragraph_skeleton
         FROM style_discourse_units du
         JOIN papers p ON p.id = du.paper_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`,
      )
      .bind(...binds)
      .all<{
        id: string;
        paper_id: string;
        journal_id: string | null;
        language: 'zh' | 'en';
        section_type: string;
        move_name: string | null;
        cadence_label: string;
        role_sequence: string;
        inter_sentence_links: string;
        paragraph_skeleton: string;
      }>();

    const stmts: D1PreparedStatement[] = [];
    for (const u of units) {
      const roles = parseJson<string[]>(u.role_sequence, []).join(' ');
      const links = parseJson<string[]>(u.inter_sentence_links, []).join(' ');
      const structuralText = `${u.paragraph_skeleton} ${u.move_name ?? ''} ${roles} ${links} ${u.cadence_label}`;
      const hash = fastTextHash(structuralText);
      const enc = encodeIsomorphismVector(u.paragraph_skeleton, `${u.move_name ?? ''} ${roles} ${links}`);
      stmts.push(
        db
          .prepare(upsertSql)
          .bind(
            'discourse_unit',
            u.id,
            u.paper_id,
            u.journal_id,
            u.language ?? 'zh',
            u.section_type,
            u.move_name,
            SEMANTIC_VECTOR_DIM,
            enc.vec_int8,
            JSON.stringify(enc.active_axes),
            hash,
            now,
          ),
      );
      duCount++;
    }
    if (stmts.length) await execChunked(db, stmts);
  }

  // 3) Style Cards
  if (types.has('style_card')) {
    const where = ["sc.review_status != 'rejected'"];
    const binds: unknown[] = [];
    if (opts.paper_id) (where.push('sc.paper_id = ?'), binds.push(opts.paper_id));
    if (opts.journal_id) (where.push('coalesce(sc.journal_id, p.journal_id) = ?'), binds.push(opts.journal_id));

    const { results: cards } = await db
      .prepare(
        `SELECT sc.id, sc.paper_id, coalesce(sc.journal_id, p.journal_id) AS journal_id,
                sc.language, sc.section_type, t.name AS move_name,
                sc.abstract_skeleton, sc.connectors, sc.usage_notes
         FROM style_cards sc
         JOIN papers p ON p.id = sc.paper_id
         LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
         WHERE ${where.join(' AND ')}`,
      )
      .bind(...binds)
      .all<{
        id: string;
        paper_id: string;
        journal_id: string | null;
        language: 'zh' | 'en';
        section_type: string;
        move_name: string | null;
        abstract_skeleton: string;
        connectors: string;
        usage_notes: string | null;
      }>();

    const stmts: D1PreparedStatement[] = [];
    for (const c of cards) {
      const conns = parseJson<string[]>(c.connectors, []).join(' ');
      const structuralText = `${c.abstract_skeleton} ${conns} ${c.move_name ?? ''} ${c.usage_notes ?? ''}`;
      const hash = fastTextHash(structuralText);
      const enc = encodeIsomorphismVector(c.abstract_skeleton, `${conns} ${c.move_name ?? ''} ${c.usage_notes ?? ''}`);
      stmts.push(
        db
          .prepare(upsertSql)
          .bind(
            'style_card',
            c.id,
            c.paper_id,
            c.journal_id,
            c.language ?? 'zh',
            c.section_type,
            c.move_name,
            SEMANTIC_VECTOR_DIM,
            enc.vec_int8,
            JSON.stringify(enc.active_axes),
            hash,
            now,
          ),
      );
      scCount++;
    }
    if (stmts.length) await execChunked(db, stmts);
  }

  // 清理已被驳回（rejected）或已删除实体的残留向量，确保索引计数与有效语料严格一致
  const cleanupStmts: D1PreparedStatement[] = [];
  if (types.has('theory_model')) {
    cleanupStmts.push(
      db.prepare(
        "DELETE FROM semantic_vectors WHERE entity_type = 'theory_model' AND entity_id NOT IN (SELECT id FROM theory_models WHERE review_status != 'rejected')",
      ),
    );
  }
  if (types.has('discourse_unit')) {
    cleanupStmts.push(
      db.prepare(
        "DELETE FROM semantic_vectors WHERE entity_type = 'discourse_unit' AND entity_id NOT IN (SELECT id FROM style_discourse_units)",
      ),
    );
  }
  if (types.has('style_card')) {
    cleanupStmts.push(
      db.prepare(
        "DELETE FROM semantic_vectors WHERE entity_type = 'style_card' AND entity_id NOT IN (SELECT id FROM style_cards WHERE review_status != 'rejected')",
      ),
    );
  }
  if (cleanupStmts.length) await db.batch(cleanupStmts);

  return {
    theory_models_indexed: tmCount,
    discourse_units_indexed: duCount,
    style_cards_indexed: scCount,
    total_indexed: tmCount + duCount + scCount,
  };
}

const VECTOR_SYNC_SQL: Record<
  SemanticEntityType,
  { missingOrStale: string; orphan: string }
> = {
  theory_model: {
    missingOrStale: `SELECT COUNT(*) AS cnt FROM theory_models tm
      WHERE tm.review_status != 'rejected'
        AND NOT EXISTS (
          SELECT 1 FROM semantic_vectors sv
          WHERE sv.entity_type = 'theory_model' AND sv.entity_id = tm.id
            AND sv.updated_at >= tm.updated_at
        )`,
    orphan: `SELECT COUNT(*) AS cnt FROM semantic_vectors sv
      WHERE sv.entity_type = 'theory_model'
        AND NOT EXISTS (
          SELECT 1 FROM theory_models tm
          WHERE tm.id = sv.entity_id AND tm.review_status != 'rejected'
        )`,
  },
  discourse_unit: {
    missingOrStale: `SELECT COUNT(*) AS cnt FROM style_discourse_units du
      WHERE NOT EXISTS (
        SELECT 1 FROM semantic_vectors sv
        WHERE sv.entity_type = 'discourse_unit' AND sv.entity_id = du.id
          AND sv.updated_at >= du.updated_at
      )`,
    orphan: `SELECT COUNT(*) AS cnt FROM semantic_vectors sv
      WHERE sv.entity_type = 'discourse_unit'
        AND NOT EXISTS (SELECT 1 FROM style_discourse_units du WHERE du.id = sv.entity_id)`,
  },
  style_card: {
    missingOrStale: `SELECT COUNT(*) AS cnt FROM style_cards sc
      WHERE sc.review_status != 'rejected'
        AND NOT EXISTS (
          SELECT 1 FROM semantic_vectors sv
          WHERE sv.entity_type = 'style_card' AND sv.entity_id = sc.id
            AND sv.updated_at >= sc.updated_at
        )`,
    orphan: `SELECT COUNT(*) AS cnt FROM semantic_vectors sv
      WHERE sv.entity_type = 'style_card'
        AND NOT EXISTS (
          SELECT 1 FROM style_cards sc
          WHERE sc.id = sv.entity_id AND sc.review_status != 'rejected'
        )`,
  },
};

/** 若某类实体缺向量、向量过期（原地 UPDATE）或存在孤儿向量（删旧建新后计数碰巧相等），立即重建该类索引。 */
async function ensureEntityVectorsSynced(db: D1Database, entityType: SemanticEntityType): Promise<void> {
  const spec = VECTOR_SYNC_SQL[entityType];
  const [missingRow, orphanRow] = await Promise.all([
    db.prepare(spec.missingOrStale).first<{ cnt: number }>(),
    db.prepare(spec.orphan).first<{ cnt: number }>(),
  ]);
  if ((missingRow?.cnt ?? 0) > 0 || (orphanRow?.cnt ?? 0) > 0) {
    await rebuildSemanticVectors(db, { entity_types: [entityType] });
  }
}

export interface SemanticIsomorphismHit {
  entity_id: string;
  paper_id: string;
  journal_id: string | null;
  section_type: string | null;
  move_name: string | null;
  similarity: number;
  shared_axes: string[];
  active_axes: string[];
}

export async function searchSemanticIsomorphism(
  db: D1Database,
  opts: {
    entity_type: SemanticEntityType;
    query_text: string;
    language?: 'zh' | 'en' | null;
    section_type?: SectionType | null;
    top_k?: number;
    min_similarity?: number;
  },
): Promise<{
  query_axes: string[];
  hits: SemanticIsomorphismHit[];
}> {
  const qText = opts.query_text.trim();
  if (!qText) return { query_axes: [], hits: [] };

  await ensureEntityVectorsSynced(db, opts.entity_type);

  const queryEnc = encodeIsomorphismVector(qText);
  const where = ['entity_type = ?'];
  const binds: unknown[] = [opts.entity_type];
  if (opts.language) {
    where.push('language = ?');
    binds.push(opts.language);
  }
  if (opts.section_type) {
    where.push('section_type = ?');
    binds.push(opts.section_type);
  }

  const { results } = await db
    .prepare(
      `SELECT entity_id, paper_id, journal_id, section_type, move_name, vec_int8, active_axes
       FROM semantic_vectors
       WHERE ${where.join(' AND ')}`,
    )
    .bind(...binds)
    .all<{
      entity_id: string;
      paper_id: string;
      journal_id: string | null;
      section_type: string | null;
      move_name: string | null;
      vec_int8: unknown;
      active_axes: string;
    }>();

  const minSim = opts.min_similarity ?? 0.14;
  const topK = Math.min(Math.max(opts.top_k ?? 15, 1), 80);

  const scored: SemanticIsomorphismHit[] = [];
  for (const row of results) {
    const vec = toUint8Vec(row.vec_int8);
    if (!vec) continue;
    const sim = cosineSimilarityInt8(queryEnc.vec_int8, vec);
    if (sim < minSim) continue;
    const itemAxes = parseJson<string[]>(row.active_axes, []);
    const shared = intersectIsomorphismAxes(queryEnc.active_axes, itemAxes);
    scored.push({
      entity_id: row.entity_id,
      paper_id: row.paper_id,
      journal_id: row.journal_id,
      section_type: row.section_type,
      move_name: row.move_name,
      similarity: sim,
      shared_axes: shared,
      active_axes: itemAxes,
    });
  }

  scored.sort((a, b) => b.similarity - a.similarity || b.shared_axes.length - a.shared_axes.length);
  return {
    query_axes: queryEnc.active_axes,
    hits: scored.slice(0, topK),
  };
}
