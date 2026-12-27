import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import {
  createWritingProject,
  getEffectiveArtifact,
  reviewProjectArtifact,
  saveProjectArtifact,
} from '../../src/db/projects';
import { saveStyleCardsBatch } from '../../src/db/style';
import { suggestRewrites } from '../../src/db/style-memory';
import { saveTheoryModel } from '../../src/db/theory';
import {
  diffSubstantiveDepth,
  extractAnchorTermsFromTexts,
  extractSubstantiveMarkers,
} from '../../src/domain/style-detectors';
import { MemoryD1 } from './d1-memory';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

const SOURCE_V1 =
  '围绕美国太空人工智能政策的制度演进，既有文献多聚焦技术突破，但这一转向不能仅由总统更替或监管松紧加以解释。在 51 U.S.C. § 50901 框架下，联邦通信委员会近期批准了“备用和应急射频通信”试验授权 [[E1]]；然而，单一部门的临时豁免尚不足以证明国家协调与资源配置方式已完成制度化重塑 [[E2]]，企业算力投入在何种条件下转化为实际能力仍取决于跨部门权限衔接。';

const SHALLOW_REWRITE_V2 =
  '美国太空技术发展迅速 [[E1]]。政府近期批准了企业的通信许可，推动了商业航天与政策推进的互动 [[E2]]。科技企业对政策推进的影响越来越明显。';

const TIGHT_DEEP_REWRITE =
  '在 51 U.S.C. § 50901 框架下，联邦通信委员会虽已核准“备用和应急射频通信”授权 [[E1]]，但临时豁免尚不足以证明美国太空人工智能政策中的国家协调与资源配置方式已实现制度化 [[E2]]；这一演进不能仅由总统更替加以解释，算力投入在何种条件下转化为实际能力仍取决于跨部门权限衔接。';

async function seedProjectForDepthTest(db: D1Database) {
  const mir = (await findJournalByName(db, '现代国际关系'))!;
  const paperId = await createPaper(
    db,
    {
      sha256: 'd'.repeat(64),
      title: '美国商业航天与跨部门国家协调机制',
      authors: [{ name: '陈星', affiliation: '某研究所' }],
      journal_id: mir.id,
      pub_year: 2025,
      issue: '8',
      page_start: '20',
      page_end: '38',
      printed_page_offset: 19,
      file_size: 4096,
      page_count: 1,
      keywords: ['太空人工智能政策', '国家协调'],
      language: 'zh',
    },
    USER,
  );
  const pageText =
    '尽管商业企业掌握算力优势，但美国外空能力建设不能仅由市场自发演进加以解释，其落地程度在很大程度上取决于跨部门权限衔接与资源配置方式的制度化水平。';
  await replacePages(
    db,
    paperId,
    [{ pdf_page: 1, printed_page: '20', body_text: pageText, footnote_text: '', text_source: 'pdfjs', quality: 'ok' }],
    19,
    USER,
  );
  const paper = (await getPaper(db, paperId))!;
  await saveStyleCardsBatch(
    db,
    paper,
    [
      {
        section_type: 'introduction',
        rhetorical_move: '肯定前人并指明机制黑箱',
        original_excerpt: pageText,
        excerpt_pdf_page: 1,
        abstract_skeleton: '尽管 [行为体] 掌握 [要素优势]，但 [政策结果] 不能仅由 [单一路径] 加以解释，其落地程度取决于 [制度中介] 的重塑水平。',
        connectors: ['尽管……但……不能仅由……加以解释，其……取决于……'],
        usage_notes: '引言排除单一竞争性解释并引出制度中介变量',
      },
    ],
    USER,
  );
  await saveTheoryModel(
    db,
    paper,
    {
      label: '跨部门权限衔接与资源配置模型',
      dependent_var: '太空人工智能政策的制度化产出',
      independent_vars: [{ name: '商业算力供给', description: '民营航天企业轨上算力与通信试验投入' }],
      mechanism_chain: [
        { step: 'M1 国家协调筛选', description: '跨部门权限衔接决定应急射频通信等试验豁免能否转为常规制度', evidence_pages: [1] },
        { step: 'M2 资源配置方式重塑', description: '采购与频谱分配绑定安全承诺', evidence_pages: [1] },
      ],
      scope_conditions: '【作者明示边界】适用于军民两用高技术领域；【识别与证据边界】单一豁免个案尚不足以证明长期制度定型。',
      competing_explanations: [{ explanation: '监管周期论', how_ruled_out: '不能仅由总统更替或监管松紧加以解释', evidence_pages: [1] }],
      empirical_cases: [],
    },
    USER,
  );

  const { project, brief } = await createWritingProject(
    db,
    { title: '美国太空AI政策', direction: '美国太空人工智能政策的国家协调与资源配置机制', target_journal_ids: [mir.id] },
    AI,
  );
  await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '立项通过' }, AI);

  const tc = await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'topic_card',
      skip_gate_reason: '测试直达题卡',
      content_md: '# 题卡\n美国太空人工智能政策的国家协调与资源配置方式',
      content_json: {
        title: '国家协调、权限衔接与美国太空人工智能政策演进',
        research_question: '美国商业算力优势在何种条件下转化为国家太空人工智能能力？',
        puzzle: '商业航天算力快速扩张，但政策落地并非线性推进，不能仅由总统更替或监管松紧加以解释。',
        causal_chain: {
          x: '商业太空算力扩张',
          mechanisms: ['跨部门权限衔接', '国家协调和资源配置方式的变化'],
          y: '美国太空人工智能政策制度化水平',
        },
        contribution: '揭示跨部门权限衔接的中介筛选机制',
        advances_paper_ids: [paperId],
        target_journal: '现代国际关系',
        novelty: { closest_paper_ids: [paperId], difference: '聚焦射频豁免与算力交叉监管的跨部门权限衔接', verdict: 'high' },
        data_plan: 'FCC 应急射频通信授权档案与法案条款',
      },
    },
    AI,
  );
  await reviewProjectArtifact(db, tc.artifact.id, { decision: 'approve', note: '题卡通过' }, AI);

  const arg = await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'argument',
      skip_gate_reason: '测试直达论证框架',
      content_md: '# 论证框架',
      content_json: {
        research_question: '美国商业算力优势在何种条件下转化为国家太空人工智能能力？',
        core_argument: '跨部门权限衔接通过重塑国家协调与资源配置方式决定政策产出。',
        mechanism: [
          {
            step: '跨部门权限衔接',
            description: '联邦通信委员会与防务部门围绕备用和应急射频通信形成协同审批',
            observable_implications: ['授权文书附加跨部门协调条款'],
          },
        ],
        competing_explanations: [
          {
            explanation: '总统更替与党派监管周期论',
            proponents_paper_ids: [paperId],
            how_ruled_out: '跨届政府在应急射频通信豁免边界上保持连续，不能仅由总统更替或监管松紧加以解释',
          },
          {
            explanation: '企业游说决定论',
            how_ruled_out: '单一豁免尚不足以证明企业诉求直接重塑国家资源配置方式',
          },
        ],
        scope_conditions: ['军民两用轨道算力基础设施'],
        case_selection: { cases: ['FCC 应急射频通信试验授权案'], logic: '关键制度接口与跨部门协同审批的典型过程追踪案例' },
        contributions: ['提出跨部门权限衔接机制'],
      },
    },
    AI,
  );
  await reviewProjectArtifact(db, arg.artifact.id, { decision: 'approve', note: '论证通过' }, AI);

  const outline = await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'outline',
      skip_gate_reason: '测试直达结构',
      content_md: '# 结构\n引言\n一、机制\n二、结论',
      content_json: {
        target_journal: '现代国际关系',
        total_word_budget: 1800,
        sections: [
          {
            section_key: 's0_intro',
            heading: '引言',
            section_type: 'introduction',
            purpose: '提出经验困惑并排除总统更替单一解释，界定国家协调与资源配置方式问题',
            moves: ['肯定前人并指明机制黑箱'],
            word_budget: 600,
            evidence_slots: ['FCC 备用和应急射频通信授权'],
            citation_slots: [paperId],
          },
          {
            section_key: 's1_mech',
            heading: '一、跨部门权限衔接机制',
            section_type: 'theory_framework',
            purpose: '阐述中介机制',
            moves: ['肯定前人并指明机制黑箱'],
            word_budget: 700,
            evidence_slots: [],
            citation_slots: [],
          },
          {
            section_key: 's2_conc',
            heading: '二、结论',
            section_type: 'conclusion',
            purpose: '总结边界',
            moves: ['肯定前人并指明机制黑箱'],
            word_budget: 500,
            evidence_slots: [],
            citation_slots: [],
          },
        ],
      },
    },
    AI,
  );
  await reviewProjectArtifact(db, outline.artifact.id, { decision: 'approve', note: '结构通过' }, AI);

  await addEvidence(
    db,
    project.id,
    {
      kind: 'archive',
      section_key: 's0_intro',
      claim_or_summary: '51 U.S.C. § 50901 框架下 FCC 核准备用和应急射频通信试验授权',
      source_citation: 'FCC DA 25-110 Order (2025)',
    },
    AI,
  );
  await addEvidence(
    db,
    project.id,
    {
      kind: 'library_paraphrase',
      section_key: 's0_intro',
      paper_id: paperId,
      pdf_page: 1,
      claim_or_summary: '单一豁免尚不足以证明国家协调与资源配置方式已完成制度化重塑',
    },
    AI,
  );

  return { mir, paperId, project };
}

describe('P5.1 局部改写防学术降维与静默深度守恒（v0.9.3）', () => {
  it('SERVER_VERSION 升至 0.9.6，且规范与工具静默强制保深、禁止贴自检清单或按字数强压', () => {
    const serverSrc = readFileSync(join(ROOT, 'src/mcp/server.ts'), 'utf8');
    const guideSrc = readFileSync(join(ROOT, 'guides/66-style-memory.md'), 'utf8');
    expect(serverSrc).toContain("export const SERVER_VERSION = '0.9.12'");
    expect(serverSrc).toContain('candidate_rewrite');
    expect(serverSrc).toContain('严禁向 Jasmine 贴保深自检清单');
    expect(guideSrc).toContain('不考核字数增减');
    expect(guideSrc).toContain('严禁向 Jasmine 贴保深自检清单');
  });

  it('实质学术深度差分：精准捕获概念泛化、排他命题丢失、边界抹平与法条文号脱落，且绝不惩罚精炼缩字', () => {
    const pool = extractAnchorTermsFromTexts([
      '美国太空人工智能政策',
      '国家协调和资源配置方式的变化',
      '跨部门权限衔接',
      '备用和应急射频通信',
    ]);
    expect(pool).toEqual(expect.arrayContaining(['资源配置方式', '应急射频通信', '国家协调', '跨部门权限衔接']));

    const srcMarkers = extractSubstantiveMarkers(SOURCE_V1, pool);
    expect(srcMarkers.evidence_codes).toEqual(['E1', 'E2']);
    expect(srcMarkers.designators.some((s) => s.includes('U.S.C.'))).toBe(true);
    expect(srcMarkers.ruling_out_clauses.length).toBeGreaterThanOrEqual(1);
    expect(srcMarkers.boundary_clauses.length).toBeGreaterThanOrEqual(1);

    // 浅白改写稿：虽然保留了 [[E1]][[E2]]，但抹平了概念、法条、排他句与边界句
    const shallowDiff = diffSubstantiveDepth(SOURCE_V1, SHALLOW_REWRITE_V2, pool);
    expect(shallowDiff.preserved).toBe(false);
    expect(shallowDiff.dropped_concepts.length).toBeGreaterThanOrEqual(3);
    expect(shallowDiff.dropped_designators.length).toBeGreaterThanOrEqual(1);
    expect(shallowDiff.dropped_ruling_out.length).toBeGreaterThanOrEqual(1);
    expect(shallowDiff.dropped_boundaries.length).toBeGreaterThanOrEqual(1);
    expect(shallowDiff.silent_advisories.length).toBeGreaterThanOrEqual(3);

    // 篇幅明显压缩（缩字约 20%+）但保留实质机制、排他、边界与法条的学术精炼稿：完全通过，零字数惩罚
    expect(TIGHT_DEEP_REWRITE.length).toBeLessThan(SOURCE_V1.length * 0.85);
    const deepDiff = diffSubstantiveDepth(SOURCE_V1, TIGHT_DEEP_REWRITE, pool);
    expect(deepDiff.preserved).toBe(true);
    expect(deepDiff.silent_advisories).toEqual([]);
  });

  it('suggestRewrites 传入 project_id + section_key 时自动回挂项目学术底座与原刊语域原句，并支持 candidate_rewrite 静默自检', async () => {
    const db = new MemoryD1().asD1();
    const { project } = await seedProjectForDepthTest(db);

    const shallowRes = await suggestRewrites(db, {
      text: SOURCE_V1,
      project_id: project.id,
      section_key: 's0_intro',
      candidate_rewrite: SHALLOW_REWRITE_V2,
    });

    expect(shallowRes.academic_anchors.project_anchors).not.toBeNull();
    expect(shallowRes.academic_anchors.project_anchors?.section_plan?.section_type).toBe('introduction');
    expect(shallowRes.academic_anchors.project_anchors?.topic_card?.puzzle).toContain('不能仅由总统更替');
    expect(shallowRes.academic_anchors.project_anchors?.cited_or_section_evidence.map((e) => e.code)).toEqual(['E1', 'E2']);
    expect(shallowRes.academic_anchors.project_anchors?.linked_theory_models).toHaveLength(1);
    expect(shallowRes.journal_paths.length).toBeGreaterThanOrEqual(1);
    expect(shallowRes.journal_paths[0]?.reference_only_excerpt.do_not_copy).toBe(true);
    expect(shallowRes.journal_paths[0]?.reference_only_excerpt.text).toContain('取决于跨部门权限衔接');
    expect(shallowRes.candidate_check?.depth_retention.preserved).toBe(false);

    const deepRes = await suggestRewrites(db, {
      text: SOURCE_V1,
      project_id: project.id,
      section_key: 's0_intro',
      candidate_rewrite: TIGHT_DEEP_REWRITE,
    });
    expect(deepRes.candidate_check?.depth_retention.preserved).toBe(true);
  });

  it('saveProjectArtifact 在 v1→v2 新版与原地修订草稿时均静默记录 depth_retention，且不污染 artifact.warnings 阻断导出', async () => {
    const db = new MemoryD1().asD1();
    const { project } = await seedProjectForDepthTest(db);

    const v1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's0_intro',
        content_md: SOURCE_V1,
        content_json: { heading: '引言', evidence_codes_used: ['E1', 'E2'] },
      },
      AI,
    );
    expect(v1.depth_retention).toBeNull();

    // 提交浅白降维的 v2 草稿：触发静默 depth_retention，但不污染 warnings（不打扰 UI / 不阻断）
    const v2Shallow = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's0_intro',
        content_md: SHALLOW_REWRITE_V2,
        content_json: { heading: '引言', evidence_codes_used: ['E1', 'E2'] },
      },
      AI,
    );
    expect(v2Shallow.depth_retention).not.toBeNull();
    expect(v2Shallow.depth_retention?.preserved).toBe(false);
    expect(v2Shallow.depth_retention?.dropped_ruling_out.length).toBeGreaterThanOrEqual(1);
    expect(v2Shallow.artifact.warnings.some((w) => w.includes('锚点') || w.includes('保深'))).toBe(false);
    const savedCheck = v2Shallow.artifact.content_json.style_check as { depth_retention?: { preserved: boolean } } | undefined;
    expect(savedCheck?.depth_retention?.preserved).toBe(false);

    // 若原地修订 v2 只补回了一半（仍遗漏法条 51 U.S.C. § 50901 与排他句），由于以 v1 为比对基线，仍能静默捕获残余缺失
    const v2Partial = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's0_intro',
        artifact_id: v2Shallow.artifact.id,
        content_md:
          '联邦通信委员会近期核准“备用和应急射频通信”试验授权 [[E1]]，但单一豁免尚不足以证明美国太空人工智能政策中的国家协调与资源配置方式已完成制度化 [[E2]]，商业算力在何种条件下转化为实际能力仍取决于跨部门权限衔接。',
        content_json: { heading: '引言', evidence_codes_used: ['E1', 'E2'] },
      },
      AI,
    );
    expect(v2Partial.depth_retention?.preserved).toBe(false);
    expect(v2Partial.depth_retention?.dropped_designators.length).toBeGreaterThanOrEqual(1);
    expect(v2Partial.depth_retention?.dropped_ruling_out.length).toBeGreaterThanOrEqual(1);

    // 全部补回实质概念、法条与排他/边界命题（篇幅比 v1 更精炼）：立即转为 preserved = true
    const v2Restored = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's0_intro',
        artifact_id: v2Shallow.artifact.id,
        content_md: TIGHT_DEEP_REWRITE,
        content_json: { heading: '引言', evidence_codes_used: ['E1', 'E2'] },
      },
      AI,
    );
    expect(v2Restored.depth_retention?.preserved).toBe(true);
    expect(v2Restored.depth_retention?.silent_advisories).toEqual([]);

    // 再提交一版精炼紧致的 v3（与厚重的 v2Restored 对比，字数更短但深度完整保留）
    const v3Tight = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's0_intro',
        content_md: TIGHT_DEEP_REWRITE,
        content_json: { heading: '引言', evidence_codes_used: ['E1', 'E2'] },
      },
      AI,
    );
    expect(v3Tight.depth_retention?.preserved).toBe(true);
    expect(v3Tight.depth_retention?.silent_advisories).toEqual([]);
  });
});
