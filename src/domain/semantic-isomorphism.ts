/**
 * P5.6 去国别化国际关系因果拓扑与论证句法同构编码器（256 维 L2 归一化 Int8 量化向量）。
 *
 * 设计目标：
 * 1. 故意先剥离具体国名、首都、领导人、年份与专有工程名（defactualizeForIsomorphism），
 *    防止跨议题检索因字面国别聚类而漏掉“半导体出口管制 vs. 航天元器件禁运”等深层因果同构文献；
 * 2. 前 40 维为中英双语显式可解释的「国际关系因果机制 × 学术修辞逻辑骨型」正交维度（权重 2.2x），
 *    后 216 维为去事实化学术谓语/关联词/机制短语的带符号双哈希子空间（Signed CountSketch，权重 1.0x），
 *    既能给出人类可读的同构理由（shared_axes），又能平滑捕获长尾句法与概念搭配相似度。
 */

export const SEMANTIC_VECTOR_DIM = 256;
const EXPLICIT_AXIS_COUNT = 40;
const HASH_SUBSPACE_DIM = SEMANTIC_VECTOR_DIM - EXPLICIT_AXIS_COUNT; // 216

export interface IsomorphismAxisDef {
  index: number;
  kind: 'causal_mechanism' | 'rhetorical_bone';
  label: string;
  re: RegExp;
}

export const ISOMORPHISM_AXES: IsomorphismAxisDef[] = [
  // ---- 0..23：国际关系中层因果机制同构维度（跨国别/跨议题通用） ----
  {
    index: 0,
    kind: 'causal_mechanism',
    label: '外部技术封锁与制裁管制',
    re: /(?:制裁|禁运|出口管制|技术封锁|断供|脱钩|清单管制|长臂管辖|技术壁垒|关税反制|经济强制|sanction|embargo|export control|decoupling|coercion)/gi,
  },
  {
    index: 1,
    kind: 'causal_mechanism',
    label: '供应链脆弱性与进口替代瓶颈',
    re: /(?:供应链|产业链|元器件|半导体|芯片|关键矿产|抗辐射|卡脖子|进口替代|本土化|自给率|断链|上游依赖|节点脆弱|supply chain|chokepoint|import substitution)/gi,
  },
  {
    index: 2,
    kind: 'causal_mechanism',
    label: '财政预算优先配置与资源挤出',
    re: /(?:预算|财政|军费|资源配置|优先配置|倾斜|挤出|压缩投入|资金缺口|拨款|成本约束|资源重配|国防订单|crowding out|budget|fiscal|allocation)/gi,
  },
  {
    index: 3,
    kind: 'causal_mechanism',
    label: '子领域能力非均衡分化',
    re: /(?:能力分化|非均衡|不对称演化|结构性分化|军民分化|二元分化|剪刀差|局部回补|差异化产出|发展失衡|异质性|divergence|differentiation|asymmetric)/gi,
  },
  {
    index: 4,
    kind: 'causal_mechanism',
    label: '战略自主与去风险对冲',
    re: /(?:战略自主|对冲|去武器化|去风险|自主可控|风险分散|替代路径|战略韧性|缓冲机制|反制能力|strategic autonomy|hedging|de-risking|resilience)/gi,
  },
  {
    index: 5,
    kind: 'causal_mechanism',
    label: '战略目标宣示与工业承载力落差',
    re: /(?:承载力|承载能力|目标与能力|宣示与落地|意愿与能力|战略限度|效能折现|力不从心|边际递减|结构性落差|产能瓶颈|capacity gap|limitation)/gi,
  },
  {
    index: 6,
    kind: 'causal_mechanism',
    label: '同盟政治与标准豁免博弈',
    re: /(?:同盟|盟友|联盟凝聚|豁免|宽限期|集体行动|防务分担|搭便车|安全依赖|同盟困境|协调壁垒|alliance|ally|exemption|burden sharing)/gi,
  },
  {
    index: 7,
    kind: 'causal_mechanism',
    label: '制度锁定、议程切割与规则竞争',
    re: /(?:制度锁定|议程切割|标准互认|规则主导|制度化|排他性机制|机制碎片化|制度套利|论坛转换|规则输出|institutional lock|regime complexity|agenda)/gi,
  },
  {
    index: 8,
    kind: 'causal_mechanism',
    label: '国内官僚协调与跨部门筛选',
    re: /(?:跨部门|官僚政治|部门权限|治理架构|纵向统筹|国有集团|审批权限|组织协同|部门博弈|国内筛选|央地|bureaucratic|interagency|domestic screening)/gi,
  },
  {
    index: 9,
    kind: 'causal_mechanism',
    label: '公私协同与军民两用动员',
    re: /(?:公私协同|军民融合|军民两用|商业力量|民营企业|私营航天|科技巨头|国家动员|特许采购|军民交叉|dual-use|public-private|commercial)/gi,
  },
  {
    index: 10,
    kind: 'causal_mechanism',
    label: '历史制度遗产与路径依赖',
    re: /(?:路径依赖|制度遗产|历史惯性|关键节点|锁定效应|渐进转型|存量结构|传统体制|path dependence|historical institutional|critical juncture)/gi,
  },
  {
    index: 11,
    kind: 'causal_mechanism',
    label: '威慑稳定、军备控制与安全困境',
    re: /(?:威慑|军控|军备控制|安全困境|战略稳定|核查机制|危机管控|升级风险|态势感知|战略预警|不对称威慑|deterrence|arms control|security dilemma)/gi,
  },
  {
    index: 12,
    kind: 'causal_mechanism',
    label: '规范扩散、公开归因与合法性争夺',
    re: /(?:规范扩散|本土化|公开归因|点名羞辱|合法性|战略叙事|话语权|污名化|国际法|行为准则|议程设置|attribution|norm|legitimacy|narrative)/gi,
  },
  {
    index: 13,
    kind: 'causal_mechanism',
    label: '领导人威胁认知与精英心理过滤',
    re: /(?:威胁认知|认知偏见|战略文化|本体安全|地位焦虑|信号甄别|误判|精英共识|安全思维|声誉关切|threat perception|strategic culture|status|signaling)/gi,
  },
  {
    index: 14,
    kind: 'causal_mechanism',
    label: '霸权护持、权力转移与体系竞争',
    re: /(?:霸权护持|霸权稳定|权力转移|大国竞争|多极化|国际秩序|等级制|结构性权力|单边霸权|hegemony|power transition|great power|international order)/gi,
  },
  {
    index: 15,
    kind: 'causal_mechanism',
    label: '双层博弈与次级国/东道国议价',
    re: /(?:双层博弈|三角关系|东道国|中等强国|次级大国|资源民族主义|选边站队|议价筹码|支点国家|非对称相互依赖|two-level|host country|middle power|bargaining)/gi,
  },
  {
    index: 16,
    kind: 'causal_mechanism',
    label: '新疆域基础设施与技术标准治理',
    re: /(?:频轨|低轨星座|深空探测|网络空间|人工智能|算法治理|数字基础设施|关键基础设施|海底光缆|技术政治|space|cyber|artificial intelligence|infrastructure)/gi,
  },
  {
    index: 17,
    kind: 'causal_mechanism',
    label: '武器化相互依赖与网络节点权力',
    re: /(?:武器化相互依赖|相互依赖|网络中心性|枢纽节点|金融制裁|支付清算|通道控制|不对称依赖|weaponized interdependence|network|asymmetry)/gi,
  },
  {
    index: 18,
    kind: 'causal_mechanism',
    label: '转换成本与安全—收益权衡阈值',
    re: /(?:转换成本|交易成本|机会成本|安全收益|成本收益|相对权衡|边际收益|激励相容|退出成本|switching cost|transaction cost|trade-off)/gi,
  },
  {
    index: 19,
    kind: 'causal_mechanism',
    label: '安全化与泛安全化边界扩张',
    re: /(?:安全化|泛安全化|紧急状态|国家安全例外|威胁建构|安全边界|经济安全|securitization|national security)/gi,
  },
  {
    index: 20,
    kind: 'causal_mechanism',
    label: '危机介入、代理冲突与战时保障',
    re: /(?:危机介入|代理人|战时保障|持续延宕|战场支援|战术通信|军事援助|冲突升级|crisis intervention|wartime|protracted)/gi,
  },
  {
    index: 21,
    kind: 'causal_mechanism',
    label: '区域合作走廊与多边机制重塑',
    re: /(?:多边机制|区域合作|经济走廊|次区域|互联互通|扩员|对话机制|集团化|multilateral|corridor|regionalism)/gi,
  },
  {
    index: 22,
    kind: 'causal_mechanism',
    label: '国内产业利基与要素禀赋约束',
    re: /(?:产业利基|要素禀赋|工业基础|加工产能|人才流失|研发周期|基础科研|配套产能|endowment|industrial base|niche)/gi,
  },
  {
    index: 23,
    kind: 'causal_mechanism',
    label: '法律追责、合规监管与主权管辖',
    re: /(?:合规监管|司法追责|行政许可|临时豁免|主权管辖|法规修订|授权条款|regulatory|jurisdiction|compliance)/gi,
  },

  // ---- 24..39：C 刊学术论证与句法推进逻辑骨型维度（防套话保深句路同构） ----
  {
    index: 24,
    kind: 'rhetorical_bone',
    label: '排他辨析骨型（排除单一归因）',
    re: /(?:不能仅由|并非由?[^，。]{1,18}单[一向]|不足以解释|难以单独解释|并非充分解释|非单纯依赖|cannot be explained solely|not merely)/gi,
  },
  {
    index: 25,
    kind: 'rhetorical_bone',
    label: '文献黑箱批判骨型（肯定前人+锁定盲区）',
    re: /(?:既有(?:研究|文献|解释)虽|尽管既有|视为同质性|简化为常量|未能廓清|黑箱|忽视了[^，。]{2,20}中介|existing literature|black box)/gi,
  },
  {
    index: 26,
    kind: 'rhetorical_bone',
    label: '双重挤压/复合约束前置骨型',
    re: /(?:在[^，。]{3,36}与[^，。]{3,36}的?(?:双重|复合|交互|叠加)(?:挤压|约束|冲击|压力|掣肘)下|受制于[^，。]{2,24}与[^，。]{2,24})/g,
  },
  {
    index: 27,
    kind: 'rhetorical_bone',
    label: '必要条件与阈值触发骨型（唯有……方能 / 一旦……便）',
    re: /(?:唯有(?:当|通过|依托|经由)?[^。]{2,42}(?:方能|才)|一旦[^，。]{2,32}(?:越过|突破|丧失|解除)[^。]{2,36}(?:便|将|势必)|only when|once .{0,48} threshold)/gi,
  },
  {
    index: 28,
    kind: 'rhetorical_bone',
    label: '中介筛选传导骨型（经由 X 筛选转化为 Y）',
    re: /(?:经由[^，。]{2,26}(?:筛选|过滤|传导|放大|折射)|通过[^，。]{2,28}(?:中介|机制)[^，。]{0,16}(?:转化为|塑造|重塑|传导至))/g,
  },
  {
    index: 29,
    kind: 'rhetorical_bone',
    label: '让步—制约—效能折现骨型（虽……但受制于……）',
    re: /(?:(?:虽已?|固然|尽管)[^。]{3,48}(?:但|却)(?:受制于|受限于|因|仍面临|难以扭转)|客观上压缩了|客观上挤出了)/g,
  },
  {
    index: 30,
    kind: 'rhetorical_bone',
    label: '概念界定与多维类型学操作化骨型',
    re: /(?:操作化为|界定为|划分为[^。]{2,36}(?:类型|模式|形态)|沿(?:着)?[^，。]{2,24}与[^，。]{2,24}两个维度|可观察指标|typology|operationalize)/gi,
  },
  {
    index: 31,
    kind: 'rhetorical_bone',
    label: '经验反差/现实悖论破题骨型',
    re: /(?:悖论|反差|背离|同因异果|异质性反应|何以在[^。]{3,36}的同时|一方面[^。]{3,36}另一方面[^。]{3,36}却|puzzle|paradox)/gi,
  },
  {
    index: 32,
    kind: 'rhetorical_bone',
    label: '一手制度/法案/数据实证咬合骨型',
    re: /(?:法案|总统令|行政令|白皮书|决议|条款|预算数据|统计显示|交付记录|以[^，。]{2,24}为例|过程追踪表明)/g,
  },
  {
    index: 33,
    kind: 'rhetorical_bone',
    label: '证据效力与适用边界收敛骨型',
    re: /(?:尚不足以(?:证明|印证|表明)|受限于(?:观测时滞|样本|公开数据)|适用边界|生效前提|仅在[^，。]{2,20}层面|scope condition)/gi,
  },
  {
    index: 34,
    kind: 'rhetorical_bone',
    label: '跨句指代回扣衔接骨型（这一机制/上述约束/在此进程中）',
    re: /(?:这一(?:机制|逻辑|态势|分化|转向|约束|格局)|上述(?:约束|压力|机制|矛盾|策略)|在此(?:进程|背景|基础)(?:中|下|上)|由此观之)/g,
  },
  {
    index: 35,
    kind: 'rhetorical_bone',
    label: '竞争性理论脉络对称交锋骨型',
    re: /(?:两条竞争性(?:脉络|路径|解释)|前一(?:脉络|视角|路径)[^。]{3,60}后一(?:脉络|视角|路径)|相较于[^，。]{2,24}论)/g,
  },
  {
    index: 36,
    kind: 'rhetorical_bone',
    label: '跨期纵向演进与阶段对比骨型',
    re: /(?:延续性与(?:动态性|变迁)|较之此前|从[^，。]{2,20}转向[^，。]{2,20}|阶段性演进|跨期对比)/g,
  },
  {
    index: 37,
    kind: 'rhetorical_bone',
    label: '多层次外溢效应分解骨型',
    re: /(?:外溢效应|多重影响|双边层面[^。]{0,60}地区层面|微观层面[^。]{0,60}宏观层面|连锁反应)/g,
  },
  {
    index: 38,
    kind: 'rhetorical_bone',
    label: '案例选择与控制逻辑论证骨型',
    re: /(?:最可能案例|最不可能案例|关键案例|最大相似|最大相异|控制了[^，。]{2,24}变量|比较案例选取)/g,
  },
  {
    index: 39,
    kind: 'rhetorical_bone',
    label: '中层理论升华与政策意涵留白骨型',
    re: /(?:边际贡献|理论外推|一般性启示|中长期演进|结构性约束未变|后续研究议程)/g,
  },
];

const SURFACE_PROPER_STRIP_RE =
  /(?:俄罗斯联邦|俄罗斯|苏联|美国|美利坚|中国|乌克兰|日本|德国|英国|法国|印度|哈萨克斯坦|乌兹别克斯坦|吉尔吉斯斯坦|塔吉克斯坦|土库曼斯坦|伊朗|以色列|沙特|土耳其|韩国|朝鲜|越南|菲律宾|印度尼西亚|印尼|马来西亚|新加坡|澳大利亚|加拿大|巴西|南非|刚果|欧盟|北约|东盟|联合国|莫斯科|华盛顿|布鲁塞尔|北京|东京|伦敦|巴黎|柏林|基辅|特朗普|拜登|奥巴马|小布什|克林顿|普京|梅德韦杰夫|泽连斯基|马克龙|朔尔茨|岸田文雄|(?:19|20)\d{2}\s*年?|Russia|Russian|Soviet|United States|U\.S\.|America|American|China|Chinese|Ukraine|Ukrainian|European Union|NATO|Japan|Germany|India|Iran|Trump|Biden|Putin)/gi;

const TEMPLATE_BOILERPLATE_STRIP_RE = /(?:【作者明示边界】|【识别与证据边界】|作者明示边界|识别与证据边界)/g;
const ZH_GRAMMAR_PARTICLE_SPLIT_RE = /[的了和与及或在从对向把被将使由于为以之其该此这那]/g;

/** 剥离国别、首都、领导人、具体年份、模板固定表头与占位符括号，只保留因果机制词汇与句法骨架供同构编码。 */
export function defactualizeForIsomorphism(raw: string): string {
  return raw
    .replace(TEMPLATE_BOILERPLATE_STRIP_RE, ' ')
    .replace(/\[\[[^\]]*\]\]/g, ' ')
    .replace(/\[[^\]]{1,24}\]/g, ' ')
    .replace(/《[^》]{1,40}》/g, ' ')
    .replace(SURFACE_PROPER_STRIP_RE, ' ')
    .replace(/\d+(?:\.\d+)?%?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** FNV-1a 32-bit 确定性哈希（用于 Signed CountSketch 子空间投影）。 */
function fnv1a32(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const STOP_CHAR_RE = /[，。！？；：、“”‘’（）()【】《》—…,.!?;:'"\-\s]/g;

function extractSubspaceFeatures(defactualized: string): { token: string; weight: number }[] {
  const feats: { token: string; weight: number }[] = [];
  // 1) 中文去虚词切分后的实义双字词与三字学术词根（避免“的/了/与/通过”虚词偶合干扰不相关主题）
  const contentOnly = defactualized.replace(ZH_GRAMMAR_PARTICLE_SPLIT_RE, ' ');
  const hanRuns = contentOnly.match(/[\u4e00-\u9fff]{2,24}/g) ?? [];
  for (const run of hanRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      feats.push({ token: run.slice(i, i + 2), weight: 0.75 });
      if (i < run.length - 2) {
        feats.push({ token: run.slice(i, i + 3), weight: 1.15 });
      }
    }
  }
  // 2) 英文词根（统一小写，长度 ≥4）
  const enWords = defactualized.toLowerCase().match(/[a-z]{4,24}/g) ?? [];
  for (let i = 0; i < enWords.length; i++) {
    feats.push({ token: enWords[i]!, weight: 1.0 });
    if (i < enWords.length - 1) {
      feats.push({ token: `${enWords[i]}_${enWords[i + 1]}`, weight: 1.25 });
    }
  }
  // 控制单文档最大特征数防超长输入抖动
  return feats.length > 600 ? feats.slice(0, 600) : feats;
}

export interface EncodedIsomorphismVector {
  /** L2 归一化后映射到 [-127..127] 的 256 字节量化向量（可直接以 Uint8Array 存入 D1 BLOB） */
  vec_int8: Uint8Array;
  /** 命中的显式因果机制与修辞骨型轴标签（按激活强度降序，最多 8 个） */
  active_axes: string[];
}

/**
 * 将任意学术文本（理论模型因果链、段落句群骨架或待改写正文）编码为 256 维去事实化同构向量。
 */
const MAX_ISO_ENCODE_CHARS = 8000;

export function encodeIsomorphismVector(rawText: string, extraStructuralHints = ''): EncodedIsomorphismVector {
  const combinedRaw = `${rawText} ${extraStructuralHints}`
    .replace(TEMPLATE_BOILERPLATE_STRIP_RE, ' ')
    .trim()
    .slice(0, MAX_ISO_ENCODE_CHARS);
  const defact = defactualizeForIsomorphism(combinedRaw);
  const floatVec = new Float32Array(SEMANTIC_VECTOR_DIM);

  const axisHits: { label: string; score: number }[] = [];

  // 1) 前 40 维：显式国际关系因果拓扑与修辞逻辑骨型
  let explicitNormSq = 0;
  for (const axis of ISOMORPHISM_AXES) {
    const re = new RegExp(axis.re.source, axis.re.flags);
    let count = 0;
    for (const m of combinedRaw.matchAll(re)) {
      if (m[0]) count++;
      if (count >= 8) break;
    }
    if (count > 0) {
      const val = (1 + Math.log1p(count - 1) * 0.65) * (axis.kind === 'causal_mechanism' ? 1.15 : 1.0);
      floatVec[axis.index] = val;
      explicitNormSq += val * val;
      axisHits.push({ label: axis.label, score: val });
    }
  }

  // 2) 后 216 维：去事实化实义学术谓语与机制词组带符号哈希子空间（Signed CountSketch）
  const cleanedForSub = defact.replace(STOP_CHAR_RE, ' ');
  const feats = extractSubspaceFeatures(cleanedForSub);
  const tf = new Map<string, number>();
  for (const f of feats) {
    tf.set(f.token, (tf.get(f.token) ?? 0) + f.weight);
  }
  for (const [tok, rawWeight] of tf.entries()) {
    const w = Math.log1p(rawWeight);
    const h1 = fnv1a32(tok, 0x811c9dc5);
    const h2 = fnv1a32(tok, 0x9e3779b9);
    const bucket = EXPLICIT_AXIS_COUNT + (h1 % HASH_SUBSPACE_DIM);
    const sign = (h2 & 1) === 0 ? 1 : -1;
    floatVec[bucket] = (floatVec[bucket] ?? 0) + sign * w;
  }
  let subNormSq = 0;
  for (let i = EXPLICIT_AXIS_COUNT; i < SEMANTIC_VECTOR_DIM; i++) {
    subNormSq += floatVec[i]! * floatVec[i]!;
  }

  // 3) 双子空间能量均衡归一化（显式因果/修辞轴占 72% 能量、CountSketch 细粒度搭配占 28% 能量），彻底防止长文本字面哈希噪音淹没因果骨型
  const explicitNorm = Math.sqrt(explicitNormSq);
  const subNorm = Math.sqrt(subNormSq);
  if (explicitNorm > 1e-8 && subNorm > 1e-8) {
    const expScale = Math.sqrt(0.72) / explicitNorm;
    const subScale = Math.sqrt(0.28) / subNorm;
    for (let i = 0; i < EXPLICIT_AXIS_COUNT; i++) floatVec[i] = floatVec[i]! * expScale;
    for (let i = EXPLICIT_AXIS_COUNT; i < SEMANTIC_VECTOR_DIM; i++) floatVec[i] = floatVec[i]! * subScale;
  } else if (explicitNorm > 1e-8) {
    for (let i = 0; i < EXPLICIT_AXIS_COUNT; i++) floatVec[i] = floatVec[i]! / explicitNorm;
  } else if (subNorm > 1e-8) {
    for (let i = EXPLICIT_AXIS_COUNT; i < SEMANTIC_VECTOR_DIM; i++) floatVec[i] = floatVec[i]! / subNorm;
  }

  // 4) L2 归一化 + Int8 对称量化（[-127..127] 存为无符号字节补码 Uint8Array 适配 SQLite BLOB）
  let normSq = 0;
  for (let i = 0; i < SEMANTIC_VECTOR_DIM; i++) {
    normSq += floatVec[i]! * floatVec[i]!;
  }
  const norm = Math.sqrt(normSq);
  const outBytes = new Uint8Array(SEMANTIC_VECTOR_DIM);
  if (norm > 1e-8) {
    for (let i = 0; i < SEMANTIC_VECTOR_DIM; i++) {
      const unit = floatVec[i]! / norm;
      const q = Math.max(-127, Math.min(127, Math.round(unit * 127)));
      outBytes[i] = q < 0 ? q + 256 : q;
    }
  }

  axisHits.sort((a, b) => b.score - a.score);
  return {
    vec_int8: outBytes,
    active_axes: axisHits.slice(0, 8).map((a) => a.label),
  };
}

/** 从 D1 BLOB 读取出的字节视图（兼容 Uint8Array / ArrayBuffer / number[]）还原并计算余弦相似度（范围 [-1, 1]）。 */
export function toUint8Vec(raw: unknown): Uint8Array | null {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw.length === SEMANTIC_VECTOR_DIM ? raw : null;
  if (raw instanceof ArrayBuffer) {
    return raw.byteLength === SEMANTIC_VECTOR_DIM ? new Uint8Array(raw) : null;
  }
  if (ArrayBuffer.isView(raw)) {
    return raw.byteLength === SEMANTIC_VECTOR_DIM
      ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      : null;
  }
  if (Array.isArray(raw) && raw.length === SEMANTIC_VECTOR_DIM) {
    return Uint8Array.from(raw);
  }
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      const bin = atob(raw);
      if (bin.length === SEMANTIC_VECTOR_DIM) {
        const out = new Uint8Array(SEMANTIC_VECTOR_DIM);
        for (let i = 0; i < SEMANTIC_VECTOR_DIM; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function cosineSimilarityInt8(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== SEMANTIC_VECTOR_DIM || b.length !== SEMANTIC_VECTOR_DIM) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < SEMANTIC_VECTOR_DIM; i++) {
    const va = a[i]! > 127 ? a[i]! - 256 : a[i]!;
    const vb = b[i]! > 127 ? b[i]! - 256 : b[i]!;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  if (na === 0 || nb === 0) return 0;
  return Math.round((dot / Math.sqrt(na * nb)) * 10000) / 10000;
}

export function intersectIsomorphismAxes(queryAxes: string[], candidateAxes: string[]): string[] {
  const set = new Set(queryAxes);
  return candidateAxes.filter((a) => set.has(a));
}
