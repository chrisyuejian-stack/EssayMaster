-- P4-D: 三级权威信源白名单、立项近 3-5 年外部权威扫描台账与引源偏好学习沉淀库

CREATE TABLE IF NOT EXISTS trusted_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  domain_pattern TEXT NOT NULL UNIQUE,
  tier TEXT NOT NULL CHECK (tier IN ('tier1_official', 'tier2_scholarly_thinktank', 'tier3_media', 'blocked')),
  source_category TEXT NOT NULL CHECK (
    source_category IN (
      'government',
      'international_org',
      'academic_journal',
      'think_tank',
      'database',
      'official_media',
      'industry_media',
      'unreliable'
    )
  ),
  region TEXT,
  paywall_type TEXT NOT NULL DEFAULT 'free' CHECK (paywall_type IN ('free', 'metered', 'paywall')),
  usage_rule TEXT,
  citation_example TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'system',
  client TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trusted_sources_tier ON trusted_sources (tier, enabled);
CREATE INDEX IF NOT EXISTS idx_trusted_sources_cat ON trusted_sources (source_category);

CREATE TABLE IF NOT EXISTS project_external_sources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES writing_projects (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  url TEXT,
  domain TEXT,
  trusted_source_id TEXT REFERENCES trusted_sources (id) ON DELETE SET NULL,
  tier TEXT NOT NULL CHECK (tier IN ('tier1_official', 'tier2_scholarly_thinktank', 'tier3_media', 'unlisted', 'blocked')),
  source_category TEXT NOT NULL,
  authors_or_org TEXT,
  pub_year INTEGER,
  pub_date TEXT,
  access_status TEXT NOT NULL CHECK (access_status IN ('fetched_fulltext', 'abstract_only_paywall', 'metadata_only_paywall')),
  paywall_notice TEXT,
  summary TEXT NOT NULL,
  key_claims_or_data TEXT,
  upstream_citations_json TEXT NOT NULL DEFAULT '[]',
  attachment_id TEXT REFERENCES project_attachments (id) ON DELETE SET NULL,
  promoted_evidence_code TEXT,
  created_by TEXT NOT NULL DEFAULT 'ai',
  client TEXT,
  model TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proj_ext_sources_proj ON project_external_sources (project_id, access_status);

CREATE TABLE IF NOT EXISTS citation_source_patterns (
  id TEXT PRIMARY KEY,
  origin_type TEXT NOT NULL CHECK (origin_type IN ('journal_synthesis', 'library_paper', 'external_report')),
  journal_id TEXT REFERENCES journals (id) ON DELETE SET NULL,
  paper_id TEXT REFERENCES papers (id) ON DELETE CASCADE,
  external_origin_name TEXT,
  cited_channel_type TEXT NOT NULL CHECK (
    cited_channel_type IN (
      'government_policy',
      'intl_org',
      'think_tank',
      'en_journal_book',
      'zh_journal_book',
      'database_stat',
      'official_industry_media'
    )
  ),
  preferred_outlets TEXT NOT NULL DEFAULT '[]',
  citation_role TEXT NOT NULL,
  how_cited_convention TEXT NOT NULL,
  sample_footnote TEXT,
  frequency_pct REAL,
  taboo_or_pitfall TEXT,
  created_by TEXT NOT NULL DEFAULT 'ai',
  client TEXT,
  model TEXT,
  review_status TEXT NOT NULL DEFAULT 'draft' CHECK (review_status IN ('draft', 'approved', 'rejected')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reviewed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_cit_patterns_journal ON citation_source_patterns (journal_id, cited_channel_type);
CREATE INDEX IF NOT EXISTS idx_cit_patterns_origin ON citation_source_patterns (origin_type, review_status);

-- 预置三级权威信源白名单与禁引红线（可在 Web「信源与引源」界面查看、增删与调级）
INSERT OR IGNORE INTO trusted_sources (
  id, name, domain_pattern, tier, source_category, region, paywall_type, usage_rule, citation_example, enabled, created_by, created_at, updated_at
) VALUES
  -- 一级信源：政府、立法、军方、监管机构与国际组织一手公报/原始数据
  ('ts_001', '美国白宫 (The White House)', 'whitehouse.gov', 'tier1_official', 'government', '美国', 'free', '总统行政令、国家安全战略 (NSS)、太空政策指令 (SPD) 与官方声明一手源；须核对签署日期与文号。', 'The White House, "National Security Strategy," October 2022, https://www.whitehouse.gov/..., 访问时间：2026年12月20日。', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_002', '美国白宫历史归档 (White House Archives)', 'archives.gov', 'tier1_official', 'government', '美国', 'free', '历届美国政府国家安全档案、解密备忘录与白宫归档官网（如 trumpwhitehouse.archives.gov）。', 'The White House, "Space Policy Directive-1," https://trumpwhitehouse.archives.gov/..., 访问时间：2026年12月20日。', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_003', '美国国会立法数据库 (U.S. Congress)', 'congress.gov', 'tier1_official', 'government', '美国', 'free', '美国国会法案文本（NDAA、CHIPS 等）、提案状态与听证会记录一手源；须区分已签署公法 (Public Law) 与未通过提案 (Bill)。', 'The U.S. Congress, "National Defense Authorization Act for Fiscal Year 2025," Public Law 118-159, https://www.congress.gov/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_004', '美国国会研究服务处报告库 (CRS Reports)', 'everycrsreport.com', 'tier1_official', 'government', '美国', 'free', '美国国会研究服务处 (CRS) 官方研究报告公开镜像（与 crsreports.congress.gov 配套核对报告编号与修订日）。', 'CRS, "Defense Primer: U.S. Space Force," Report IF11495, 2025.', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_005', '美国国防部 (U.S. Department of Defense)', 'defense.gov', 'tier1_official', 'government', '美国', 'free', '《国防战略》(NDS)、国防太空战略、预算申请书与防务合同公告一手源。', 'U.S. Department of Defense, "Defense Space Strategy Summary," https://media.defense.gov/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_006', '美国太空军 (U.S. Space Force)', 'spaceforce.mil', 'tier1_official', 'government', '美国', 'free', '美国太空军条令 (Space Doctrine)、《商业太空战略》、数据与 AI 战略规划一手源；须区分规划愿景与已列装作战能力。', 'U.S. Space Force, "Commercial Space Strategy," April 2024, https://www.spaceforce.mil/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_007', '美国国务院 (U.S. Department of State)', 'state.gov', 'tier1_official', 'government', '美国', 'free', '美国外交声明、双多边战略对话联合公报与《阿尔忒弥斯协定》签署国官方名录。', 'U.S. Department of State, "The Artemis Accords," https://www.state.gov/artemis-accords/', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_008', '美国财政部与外国资产控制办公室 (Treasury / OFAC)', 'treasury.gov', 'tier1_official', 'government', '美国', 'free', '美国金融制裁条例、SDN 清单与次级制裁执法公报一手源。', 'U.S. Department of the Treasury, "Sanctions Programs and Country Information," https://ofac.treasury.gov/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_009', '美国联邦通信委员会 (FCC)', 'fcc.gov', 'tier1_official', 'government', '美国', 'free', '低轨星座频谱与轨道许可申请、受理公告 (Public Notice) 与附条件批准裁定书 (DA/FCC Order)；严禁将“受理申请”写成“已获批在轨运行”。', 'Federal Communications Commission, "Order and Authorization," DA 26-1273, https://docs.fcc.gov/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_010', '美国政府问责局 (GAO)', 'gao.gov', 'tier1_official', 'government', '美国', 'free', '美国重大防务、太空星座采购、出口管制与制裁执行成效的独立官方审计报告。', 'U.S. Government Accountability Office, "Space Acquisitions," GAO-25-..., https://www.gao.gov/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_011', '美国国家航空航天局 (NASA)', 'nasa.gov', 'tier1_official', 'government', '美国', 'free', '商业低轨开发 (CLD)、阿尔忒弥斯计划、预算估算与公私合作合同官方文件。', 'NASA, "NASA’s Low Earth Orbit Microgravity Strategy," https://www.nasa.gov/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_012', '中国政府网 / 国务院白皮书', 'gov.cn', 'tier1_official', 'government', '中国', 'free', '《中国的航天》白皮书、国务院及各部委正式政策文件与法规公报（含 mofcom.gov.cn、miit.gov.cn 等子域）。', '国务院新闻办公室：《〈2021中国的航天〉白皮书》，https://www.gov.cn/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_013', '中国外交部', 'fmprc.gov.cn', 'tier1_official', 'government', '中国', 'free', '中国外交政策立场文件、联大一委/外空委中国代表发言与例行记者会正式实录。', '外交部：《中国关于外空安全问题的立场文件》，https://www.fmprc.gov.cn/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_014', '中国国防部', 'mod.gov.cn', 'tier1_official', 'government', '中国', 'free', '中国国防白皮书与防务政策权威发布。', '国防部网：http://www.mod.gov.cn/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_015', '中国国家航天局 (CNSA)', 'cnsa.gov.cn', 'tier1_official', 'government', '中国', 'free', '国际月球科研站 (ILRS)、中外航天合作协定与国家航天工程官方发布。', '国家航天局：https://www.cnsa.gov.cn/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_016', '联合国官方文件库 (UN / UNDOCS)', 'un.org', 'tier1_official', 'international_org', '国际组织', 'free', '联大决议（如 PAROS、负责任外空行为 OEWG）、安理会决议与联合国会议正式文号（A/RES/...、S/RES/...）。', 'United Nations General Assembly, "Resolution A/RES/76/231," https://undocs.org/A/RES/76/231', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_017', '联合国外层空间事务厅 (UNOOSA)', 'unoosa.org', 'tier1_official', 'international_org', '国际组织', 'free', '五大外空条约文本、外空物体登记册与外空委 (COPUOS) 会议报告一手源。', 'UNOOSA, "Online Index of Objects Launched into Outer Space," https://www.unoosa.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_018', '国际电信联盟 (ITU)', 'itu.int', 'tier1_official', 'international_org', '国际组织', 'free', '《无线电规则》、世界无线电通信大会 (WRC) 决议与卫星网络频轨申报制度一手源。', 'International Telecommunication Union, "Radio Regulations," https://www.itu.int/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_019', '欧盟委员会与欧盟公报 (European Union)', 'europa.eu', 'tier1_official', 'international_org', '欧洲', 'free', '欧盟太空战略、IRIS2 星座法规、《人工智能法案》与制裁条例（EUR-Lex）一手源。', 'European Commission, "EU Space Strategy for Security and Defence," https://ec.europa.eu/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_020', '北大西洋公约组织 (NATO)', 'nato.int', 'tier1_official', 'international_org', '国际组织', 'free', '北约峰会宣言与北约全面太空政策官方文本。', 'NATO, "NATO’s overarching Space Policy," https://www.nato.int/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),

  -- 二级信源：同行评议学术期刊库、开放学术索引、顶级独立智库与权威研究数据库
  ('ts_021', '中国知网 (CNKI)', 'cnki.net', 'tier2_scholarly_thinktank', 'academic_journal', '中国', 'paywall', '中文 CSSCI 期刊核心库（收费墙边界）：AI 可检索题录摘要，正式逐页核引须用户导出题录或上传全文 PDF 入库。', '作者：《篇名》，载《世界经济与政治》2025年第X期，第X—Y页。', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_022', 'MIT Press Direct (International Security)', 'direct.mit.edu', 'tier2_scholarly_thinktank', 'academic_journal', '美国', 'metered', '国际安全顶刊《International Security》官方出版库（部分开放获取，闭源篇目需补 PDF 核对印刷页码）。', 'Henry Farrell and Abraham L. Newman, "Weaponized Interdependence," International Security, Vol. 44, No. 1, 2019, pp. 42-79.', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_023', 'Cambridge Core (International Organization)', 'cambridge.org', 'tier2_scholarly_thinktank', 'academic_journal', '全球', 'metered', '《International Organization》《World Politics》等顶刊官方库（部分 OA，付费篇目提醒用户补 PDF）。', 'Author, "Title," International Organization, Vol. X, No. Y, 2024, pp. 1-35.', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_024', 'Oxford Academic (ISQ / EJIR / CJIP)', 'academic.oup.com', 'tier2_scholarly_thinktank', 'academic_journal', '全球', 'paywall', '牛津大学出版社国关顶刊群（《ISQ》《CJIP》等，多数具付费墙边界，需核页码时提醒用户上传 PDF）。', 'Author, "Title," International Studies Quarterly, Vol. X, No. Y, 2025, pp. 1-18.', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_025', 'Elsevier ScienceDirect (Space Policy / Acta Astronautica)', 'sciencedirect.com', 'tier2_scholarly_thinktank', 'academic_journal', '全球', 'paywall', '《Space Policy》《Acta Astronautica》《TFSC》出版平台（付费墙边界：OA 篇目直抓，闭源篇目提醒用户补 PDF）。', 'Author, "Title," Space Policy, Vol. X, 2025, 1016xx.', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_026', 'Taylor & Francis Online (Security Studies / Astropolitics)', 'tandfonline.com', 'tier2_scholarly_thinktank', 'academic_journal', '全球', 'paywall', '《Security Studies》《Astropolitics》《Washington Quarterly》出版平台（付费墙边界）。', 'Author, "Title," Astropolitics, Vol. X, No. Y, 2024, pp. 1-22.', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_027', 'JSTOR 学术文献库', 'jstor.org', 'tier2_scholarly_thinktank', 'academic_journal', '全球', 'paywall', '经典英文国际关系期刊与大学出版社专著库（付费墙边界）。', 'Author, "Title," World Politics, Vol. X, No. Y, pp. 1-30.', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_028', 'Springer / Nature 学术库', 'springer.com', 'tier2_scholarly_thinktank', 'academic_journal', '全球', 'paywall', '空间技术、量子通信与人工智能交叉学科同行评议期刊库（含部分 OA）。', 'Author, "Title," Nature / Springer, 2025.', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_029', 'OpenAlex 开放学术文献图谱', 'openalex.org', 'tier2_scholarly_thinktank', 'database', '全球', 'free', '全球同行评议论文题录、DOI、摘要、被引图谱与 OA 全文链接免费检索源（立项近 3—5 年查新首选）。', '用于检索核验 DOI 与原始期刊出处，正式引注写原发表期刊而非 OpenAlex。', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_030', 'Crossref 官方 DOI 元数据库', 'crossref.org', 'tier2_scholarly_thinktank', 'database', '全球', 'free', '国际期刊论文精确卷期页码与作者元数据核验接口（正式引注写原发表期刊）。', '用于 DOI 题录核验。', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_031', '战略与国际研究中心 (CSIS / Aerospace Security)', 'csis.org', 'tier2_scholarly_thinktank', 'think_tank', '美国', 'free', '美国防务、科技竞争与《Space Threat Assessment》年度报告权威智库源（含 aerospace.csis.org）；注意甄别其美方安全政策立场。', 'Clayton Swope et al., "Space Threat Assessment 2025," CSIS, April 2025, https://www.csis.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_032', '兰德公司 (RAND Corporation)', 'rand.org', 'tier2_scholarly_thinktank', 'think_tank', '美国', 'free', '美国太空威慑、军事 AI 与盟伴协调深度研究报告（全文 PDF 免费公开）。', 'RAND Corporation, "Report Title," RR-Axxxx-1, 2025, https://www.rand.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_033', '布鲁金斯学会 (Brookings Institution)', 'brookings.edu', 'tier2_scholarly_thinktank', 'think_tank', '美国', 'free', '美国外交、科技治理、AI 基础设施与相互依赖武器化政策报告。', 'Brookings Institution, "Title," https://www.brookings.edu/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_034', '卡内基国际和平基金会 (Carnegie Endowment)', 'carnegieendowment.org', 'tier2_scholarly_thinktank', 'think_tank', '美国', 'free', '大国技术竞争、出口管制、太空军控与全球南方战略研究报告。', 'Carnegie Endowment for International Peace, "Title," https://carnegieendowment.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_035', '美国外交关系协会 (CFR / Foreign Affairs)', 'cfr.org', 'tier2_scholarly_thinktank', 'think_tank', '美国', 'metered', 'CFR 专题报告与背景简报免费；旗下《Foreign Affairs》长文具计量付费墙边界。', 'Council on Foreign Relations, "Title," https://www.cfr.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_036', '安全世界基金会 (Secure World Foundation, SWF)', 'swfound.org', 'tier2_scholarly_thinktank', 'think_tank', '美国', 'free', '《Global Counterspace Capabilities》年度开源评估报告与外空可持续治理核心智库源。', 'Secure World Foundation, "Global Counterspace Capabilities: An Open Source Assessment," April 2025, https://swfound.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_037', '欧洲太空政策研究所 (ESPI)', 'espi.or.at', 'tier2_scholarly_thinktank', 'think_tank', '欧洲', 'free', '欧洲与全球商业航天、在轨算力/空间数据中心及外空安全治理权威研究报告。', 'European Space Policy Institute (ESPI), "ESPI Report," https://www.espi.or.at/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_038', '美国航空航天公司政策中心 (Aerospace Corporation)', 'aerospace.org', 'tier2_scholarly_thinktank', 'think_tank', '美国', 'free', '美国联邦资助研发中心 (FFRDC) 空间系统架构、轨道物理约束与太空政策技术报告。', 'Center for Space Policy and Strategy, The Aerospace Corporation, "Title," https://aerospace.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_039', '斯德哥尔摩国际和平研究所 (SIPRI)', 'sipri.org', 'tier2_scholarly_thinktank', 'database', '欧洲', 'free', '全球军费、武器转让、核力量与太空军控年鉴及公开数据库。', 'SIPRI, "SIPRI Yearbook," https://www.sipri.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_040', '忧思科学家联盟卫星数据库 (UCS Satellite Database)', 'ucsusa.org', 'tier2_scholarly_thinktank', 'database', '美国', 'free', '全球在轨卫星数量、轨道高度、用途与国别统计常用基准库；引用时须注明该库截止更新日期。', 'Union of Concerned Scientists, "UCS Satellite Database," https://www.ucsusa.org/resources/satellite-database', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_041', '世界银行开放数据库 (World Bank Data)', 'worldbank.org', 'tier2_scholarly_thinktank', 'database', '国际组织', 'free', '跨国宏观经济、GDP、贸易与研发投入面板统计权威源。', 'World Bank, "World Development Indicators," https://data.worldbank.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_042', '国际能源署 (IEA)', 'iea.org', 'tier2_scholarly_thinktank', 'database', '国际组织', 'metered', '全球能源贸易份额、算力电力消耗与关键矿产供应链年度报告（旗舰摘要免费，底层详表部分收费）。', 'International Energy Agency, "World Energy Outlook," https://www.iea.org/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),

  -- 三级信源：官方媒体与国际主流/专业权威媒体（仅限事件时点、官员现场表态与产业动态佐证）
  ('ts_043', '新华网 (Xinhua)', 'news.cn', 'tier3_media', 'official_media', '中国', 'free', '中国官方通讯社权威报道；用于重大外交事件时点与官方表态核实，不可替代学术概念界定。', '《标题》，新华网，2026年X月X日，http://www.news.cn/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_044', '新华网历史域名 (Xinhuanet)', 'xinhuanet.com', 'tier3_media', 'official_media', '中国', 'free', '新华网历史归档报道域名；仅作事件时点与官方表态佐证。', '《标题》，新华网，http://www.xinhuanet.com/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_045', '人民网 / 《人民日报》', 'people.com.cn', 'tier3_media', 'official_media', '中国', 'free', '中央权威媒体报道与评论；用于政策宣示与事件背景佐证。', '《标题》，载《人民日报》2026年X月X日，第X版。', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_046', 'SpaceNews（国际航天产业与政策权威媒体）', 'spacenews.com', 'tier3_media', 'industry_media', '美国', 'metered', '全球商业航天、美太空军合同与低轨星座动态最常用行业权威报道源（计量阅读墙）；若报道提及政府法案或 FCC 文件，应顺藤摸瓜回查一级官方源。', 'Jeff Foust, "Article Title," SpaceNews, Month Day, 2026, https://spacenews.com/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_047', 'Breaking Defense（美国防务与军事科技专业媒体）', 'breakingdefense.com', 'tier3_media', 'industry_media', '美国', 'free', '美军高官现场访谈、PWSA 军用星座与军事 AI 项目进展报道；涉及预算与正式条令须回查 defense.gov 一手源。', 'Theresa Hitchens, "Article Title," Breaking Defense, https://breakingdefense.com/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_048', 'Defense News（防务新闻）', 'defensenews.com', 'tier3_media', 'industry_media', '美国', 'metered', '美国及盟友防务采购、北约/印太军事太空合作动态报道；仅作事件时点与官员表态佐证。', 'Author, "Title," Defense News, https://www.defensenews.com/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_049', '路透社 (Reuters)', 'reuters.com', 'tier3_media', 'industry_media', '全球', 'metered', '国际突发政治经济与制裁动态通讯社报道（部分付费墙）；仅作时点与事实交叉佐证。', 'Reuters, "Title," https://www.reuters.com/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_050', '英国《金融时报》 (Financial Times)', 'ft.com', 'tier3_media', 'industry_media', '欧洲', 'paywall', '全球科技供应链、芯片管制与主权基金深度报道（严格付费墙边界，需全文时提醒用户）。', 'Financial Times, "Title," https://www.ft.com/...', 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),

  -- 禁引黑名单：营销炒股博客、百科词条、自媒体聚合站（统稿体检硬性阻断）
  ('ts_051', 'SpaceXStock 商业炒股博客（禁引）', 'spacexstock.com', 'blocked', 'unreliable', '美国', 'free', '非官方商业营销与股票投机博客，曾被个别论文误引，严禁作为学术或事实依据！须回查 SpaceX/FCC/NASA 官方源。', NULL, 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_052', '百度百科（禁引）', 'baike.baidu.com', 'blocked', 'unreliable', '中国', 'free', '众包百科词条，严禁进入学术论文注释。', NULL, 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_053', '维基百科 Wikipedia（禁引）', 'wikipedia.org', 'blocked', 'unreliable', '全球', 'free', '众包百科词条，仅可供顺藤摸瓜查找底部原始文献，严禁直接作为论文引注出处。', NULL, 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_054', '知乎自媒体问答（禁引）', 'zhihu.com', 'blocked', 'unreliable', '中国', 'free', '非同行评议自媒体问答社区，严禁作为学术引文。', NULL, 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_055', '搜狐号自媒体聚合（禁引）', 'sohu.com', 'blocked', 'unreliable', '中国', 'free', '商业门户自媒体转载聚合站，严禁转引二手编译文章。', NULL, 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_056', '网易号自媒体聚合（禁引）', '163.com', 'blocked', 'unreliable', '中国', 'free', '商业门户自媒体转载聚合站，严禁转引二手编译文章。', NULL, 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z'),
  ('ts_057', '今日头条自媒体号（禁引）', 'toutiao.com', 'blocked', 'unreliable', '中国', 'free', '自媒体资讯聚合平台，严禁作为学术论文引文。', NULL, 1, 'system', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z');
