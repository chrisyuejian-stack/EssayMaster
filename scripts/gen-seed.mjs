// 生成 migrations/0002_seed.sql：预置期刊与初始受控词表。
// 用法：node scripts/gen-seed.mjs
// 修改期刊/词表种子时编辑本文件后重新生成；已部署的库请通过后台或新的迁移修改，不要改动已应用的迁移。
import { writeFileSync } from 'node:fs';

const NOW = '2026-12-21T00:00:00.000Z';
const CSSCI_VER = 'CSSCI 2025-2026';

/** [name_zh, name_en, tier, group, sponsor] */
const ZH_JOURNALS = [
  // 理论 / 综合研究型
  ['世界经济与政治', 'World Economics and Politics', 'CSSCI', 'theory', '中国社会科学院世界经济与政治研究所'],
  ['外交评论', 'Foreign Affairs Review', 'CSSCI', 'theory', '外交学院'],
  ['国际政治科学', 'Quarterly Journal of International Politics', 'CSSCI', 'theory', '清华大学国际关系研究院'],
  ['国际政治研究', 'International Politics Quarterly', 'CSSCI', 'theory', '北京大学国际关系学院'],
  ['当代亚太', 'Journal of Contemporary Asia-Pacific Studies', 'CSSCI', 'theory', '中国社会科学院亚太与全球战略研究院'],
  ['国际安全研究', 'Journal of International Security Studies', 'CSSCI', 'theory', '国际关系学院'],
  // 综合 / 政策研究型
  ['现代国际关系', 'Contemporary International Relations', 'CSSCI', 'policy', '中国现代国际关系研究院'],
  ['国际问题研究', 'International Studies', 'CSSCI', 'policy', '中国国际问题研究院'],
  ['国际观察', 'International Review', 'CSSCI', 'policy', '上海外国语大学'],
  ['国际展望', 'Global Review', 'CSSCI', 'policy', '上海国际问题研究院'],
  ['国际论坛', 'International Forum', 'CSSCI', 'policy', '北京外国语大学'],
  ['和平与发展', 'Peace and Development', 'CSSCI', 'policy', null],
  ['当代世界', 'Contemporary World', 'CSSCI', 'policy', null],
  ['太平洋学报', 'Pacific Journal', 'CSSCI', 'policy', '中国太平洋学会'],
  ['亚太安全与海洋研究', 'Asia-Pacific Security and Maritime Affairs', 'CSSCI', 'policy', null],
  // 区域国别
  ['美国研究', 'Chinese Journal of American Studies', 'CSSCI', 'area', '中国社会科学院美国研究所'],
  ['当代美国评论', 'Contemporary American Review', 'CSSCI', 'area', null],
  ['欧洲研究', 'Chinese Journal of European Studies', 'CSSCI', 'area', '中国社会科学院欧洲研究所'],
  ['德国研究', 'Deutschland-Studien', 'CSSCI', 'area', '同济大学'],
  ['日本学刊', 'Japanese Studies', 'CSSCI', 'area', '中国社会科学院日本研究所'],
  ['东北亚论坛', 'Northeast Asia Forum', 'CSSCI', 'area', '吉林大学'],
  ['东南亚研究', 'Southeast Asian Studies', 'CSSCI', 'area', '暨南大学'],
  ['南洋问题研究', 'Southeast Asian Affairs', 'CSSCI', 'area', '厦门大学'],
  ['南亚研究', 'South Asian Studies', 'CSSCI', 'area', null],
  ['西亚非洲', 'West Asia and Africa', 'CSSCI', 'area', '中国社会科学院西亚非洲研究所'],
  // 相关学科
  ['国际经济评论', 'International Economic Review', 'CSSCI', 'adjacent', '中国社会科学院世界经济与政治研究所'],
  ['世界经济与政治论坛', 'Forum of World Economics & Politics', 'CSSCI', 'adjacent', '江苏省社会科学院'],
  ['中国社会科学', 'Social Sciences in China', 'CSSCI', 'adjacent', '中国社会科学院'],
  ['政治学研究', 'CASS Journal of Political Science', 'CSSCI', 'adjacent', '中国社会科学院政治学研究所'],
  // CSSCI 扩展版
  ['国际关系研究', 'Journal of International Relations', 'CSSCI_EXT', 'policy', null],
  ['俄罗斯东欧中亚研究', 'Russian, East European & Central Asian Studies', 'CSSCI_EXT', 'area', '中国社会科学院俄罗斯东欧中亚研究所'],
  ['俄罗斯研究', 'Russian Studies', 'CSSCI_EXT', 'area', '华东师范大学'],
  ['阿拉伯世界研究', 'Arab World Studies', 'CSSCI_EXT', 'area', '上海外国语大学'],
  ['拉丁美洲研究', 'Journal of Latin American Studies', 'CSSCI_EXT', 'area', '中国社会科学院拉丁美洲研究所'],
  ['边界与海洋研究', 'Journal of Boundary and Ocean Studies', 'CSSCI_EXT', 'policy', '武汉大学'],
  ['南亚研究季刊', 'South Asian Studies Quarterly', 'CSSCI_EXT', 'area', '四川大学'],
  ['印度洋经济体研究', 'Indian Ocean Economic and Political Review', 'CSSCI_EXT', 'area', '云南财经大学'],
];

/** [name (stored in name_zh for uniqueness), group, publisher] */
const EN_JOURNALS = [
  ['International Organization', 'theory', 'Cambridge University Press'],
  ['International Security', 'theory', 'MIT Press'],
  ['World Politics', 'theory', 'Cambridge University Press'],
  ['International Studies Quarterly', 'theory', 'Oxford University Press'],
  ['European Journal of International Relations', 'theory', 'SAGE'],
  ['Security Studies', 'theory', 'Taylor & Francis'],
  ['Review of International Political Economy', 'theory', 'Taylor & Francis'],
  ['The Chinese Journal of International Politics', 'theory', 'Oxford University Press'],
];

const TERMS = {
  subfield: [
    '国际关系理论', '国际安全', '国际政治经济学', '外交政策分析', '全球治理',
    '区域国别研究', '中国外交', '国际组织与国际制度', '科技与国际关系',
  ],
  methodology: [
    '过程追踪', '比较案例', '单案例研究', '定性比较分析（QCA）', '面板计量', '调查实验',
    '形式模型/博弈论', '话语分析', '历史制度分析', '文本分析/计算社会科学',
  ],
  paradigm: [
    '结构现实主义', '进攻性现实主义', '防御性现实主义', '新古典现实主义', '新自由制度主义',
    '建构主义', '英国学派', '批判理论', '安全化理论', '规范扩散/本土化', '关系理论',
    '道义现实主义', '国际政治心理学',
  ],
  rhetorical_move: [
    '破题悖论引入', '现实困惑引出研究问题', '肯定前人并指明机制黑箱', '学术史脉络梳理',
    '概念界定与操作化', '理论假设提出', '微观因果链条递进', '竞争性解释排他', '案例选择论证',
    '过程追踪证据锚定', '研究发现总结', '理论贡献阐述', '政策启示', '研究局限与展望',
    '克制型学术商榷脚注',
  ],
};

const q = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const pad = (n) => String(n).padStart(3, '0');

const lines = [
  '-- 由 scripts/gen-seed.mjs 生成，请勿手工编辑。',
  `-- 期刊依据 ${CSSCI_VER} 目录（个别期刊来源刊/扩展版归属请在后台核实修正）。`,
  '',
];

ZH_JOURNALS.forEach(([zh, en, tier, group, sponsor], i) => {
  lines.push(
    `INSERT INTO journals (id, name_zh, name_en, language, tier, tier_list_version, journal_group, sponsor, created_at, updated_at) VALUES (` +
      [q(`jn_zh_${pad(i + 1)}`), q(zh), q(en), q('zh'), q(tier), q(CSSCI_VER), q(group), q(sponsor), q(NOW), q(NOW)].join(', ') +
      ');',
  );
});
EN_JOURNALS.forEach(([name, group, publisher], i) => {
  lines.push(
    `INSERT INTO journals (id, name_zh, name_en, language, tier, tier_list_version, journal_group, sponsor, created_at, updated_at) VALUES (` +
      [q(`jn_en_${pad(i + 1)}`), q(name), q(name), q('en'), q('SSCI'), q('SSCI'), q(group), q(publisher), q(NOW), q(NOW)].join(', ') +
      ');',
  );
});
lines.push('');
for (const [facet, names] of Object.entries(TERMS)) {
  names.forEach((name, i) => {
    lines.push(
      `INSERT INTO taxonomy_terms (id, facet, name, status, created_by, created_at, updated_at) VALUES (` +
        [q(`tm_${facet}_${pad(i + 1)}`), q(facet), q(name), q('active'), q('user'), q(NOW), q(NOW)].join(', ') +
        ');',
    );
  });
}

writeFileSync(new URL('../migrations/0002_seed.sql', import.meta.url), lines.join('\n') + '\n');
console.log(`seed: ${ZH_JOURNALS.length + EN_JOURNALS.length} journals, ${Object.values(TERMS).flat().length} terms`);
