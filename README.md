# EssayMaster

个人自用的学术文献库与远程 MCP 服务器，面向中文国际关系 CSSCI（兼容英文 SSCI）论文的深度阅读、分类标注、因果机制解构、去事实化文法学习与协同写作。

- **智能分工：DeepSeek 录入分拣 + 主力 AI 三阶深度研讨**：可选配置 `DEEPSEEK_API_KEY`，由服务端调用旗舰 `deepseek-v4-pro`（开启 `thinking` + `max` 最高推理档位）精准识别题录与生成初筛分拣草稿；再由客户端（Claude 网页版/桌面版、ChatGPT 网页版、Codex、Antigravity）经远程 MCP 协同完成**分拣（triage）→ 理论与因果机制解构（theory）→ 去事实化学术文法卡片（style）**三阶深度吸收。
- **双鉴权远程 MCP（OAuth 2.1 + 静态令牌）**：内置纯 D1 持久化的标准 OAuth 2.1（RFC 9728 / RFC 8414 / 动态客户端注册 DCR / CIMD / PKCE `S256`），Claude 网页版与 ChatGPT 网页版可直接填 `/mcp` 地址一键登录授权；本地客户端继续支持静态 `Bearer em_...` 令牌。
- **原文逐字核查防幻觉**：双阶段 PDF 提取（跨页正文字号推断 + 双栏/半双栏独立栏底页下注分离 + 方正书版字距与折行 URL 修复）；所有入库文法卡片的 `original_excerpt` 均在服务端与原文正文或页下注做连续逐字核验。
- **代码与数据严格分离**：本仓库只存放源码；PDF 与全部库数据只保存在 Cloudflare（Worker + D1 + R2），绝不提交到 Git。

设计文档见 [docs/design.md](docs/design.md)。

> 状态：**P1（基础可用 + DeepSeek 旗舰初筛）、P2（理论模型 + 逐字核验文法卡 + OAuth 2.1）与 P3（多版本期刊风格档案 + 协同写作支持 + 引文页码防幻觉核查）均已完成并部署**。

## 目录

| 路径 | 内容 |
|---|---|
| `src/` | Worker：`/api/*`（Hono）、`/mcp`（26 个 MCP 工具 + 3 个 MCP Prompts）、`src/auth/oauth.ts`（OAuth 2.1）、`src/domain/excerpt.ts`（原文逐字核验与去事实化校验）、`src/db/writing.ts`（理论矩阵/句法调取/跨刊对比/引文核查）、`src/ai/deepseek.ts` |
| `web/` | Web 后台（Vite + Preact），含 pdf.js 分栏/页下注提取、理论模型与文法卡审核、多版本期刊风格档案与跨刊对比工作台、OAuth 授权管理与 Tesseract OCR |
| `guides/` | 给 AI 的五阶规范（总则、分拣、理论因果解构、去事实化文法卡、期刊风格档案、学术协同写作），经 `get_reading_guide` 与自然语言指令路由自动调用 |
| `migrations/` | D1 schema、种子数据（45 种期刊、47 个词条）、OAuth 2.1 持久化表与检索加固迁移 |
| `scripts/` | 种子生成、密码哈希、端到端冒烟测试（含 OAuth 2.1 PKCE 与 P1+P2+P3 全流程）、测试 PDF 生成 |

## 部署

```bash
npm install
npm run migrate:remote
npm run hash-password | npx wrangler secret put ADMIN_PASSWORD_HASH
npx wrangler secret put ADMIN_USERNAME
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET
npx wrangler secret put DEEPSEEK_API_KEY   # 可选：启用 deepseek-v4-pro (max) 题录识别与一键分拣
npm run deploy
```

部署后登录 Web 后台 →「设置与连接」页：
- **Claude 网页版 / ChatGPT 网页版**：复制 `/mcp` 地址填入自定义远程 MCP 连接器，通过 OAuth 登录授权即可；
- **Codex / Antigravity / Claude Code**：为每个本地客户端生成独立的静态 Bearer 令牌，复制配置模板即可连接。

## 本地开发与测试

```bash
cp .dev.vars.example .dev.vars        # 填入 ADMIN_USERNAME / ADMIN_PASSWORD_HASH / SESSION_SECRET
npm run migrate:local
npm run build:web && npx wrangler dev
SMOKE_USER=dev SMOKE_PASS=<本地密码> node scripts/smoke-test.mjs   # 端到端：API、OAuth 2.1、P1+P2 MCP、审核保护

# 提取与原文核验单元测试（夹具 PDF 不入 Git）
python3 scripts/make-test-pdf.py /tmp/em-test.pdf
EM_TEST_PDF=/tmp/em-test.pdf npm test
```