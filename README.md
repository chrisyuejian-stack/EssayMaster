# EssayMaster

个人自用的学术文献库与远程 MCP 服务器，面向中文国际关系 CSSCI（兼容英文 SSCI）论文的深度阅读、分类标注与协同写作。

- **智能分工：DeepSeek 录入分拣 + 主力 AI 深度研讨**：可选配置 `DEEPSEEK_API_KEY`，由服务端调用旗舰 `deepseek-v4-pro`（开启 `thinking` + `max` 最高推理档位）精准识别题录与生成初筛分拣草稿；再由客户端（GPT/Codex、Claude、Antigravity）经 MCP 协同完成深度理论解构、文法提炼与写作。
- **运行在 Cloudflare**：一个 Worker + D1 + R2；Web 后台和 `/mcp` 端点在同一个 Worker 里。
- **代码与数据分离**：本仓库只存放源码；PDF 与全部库数据只保存在 Cloudflare，绝不提交到 Git。

设计文档见 [docs/design.md](docs/design.md)。

> 状态：**P1（基础可用 + DeepSeek 旗舰录入/分拣增强）已完成**——浏览器端无空格提取（修复方正书版拉宽字距、URL/DOI 断裂、上标注号与页码偏移）、DeepSeek `deepseek-v4-pro (max)` 题录识别与批量分拣、全文检索、审核、活动日志、静态令牌接入 MCP。

## 目录

| 路径 | 内容 |
|---|---|
| `src/` | Worker：`/api/*`（Hono）、`/mcp`（MCP SDK Streamable HTTP）、`src/ai/deepseek.ts`、认证、D1 访问层 |
| `web/` | Web 后台（Vite + Preact），含 pdf.js 提取、存量重提取修复与 Tesseract OCR |
| `guides/` | 给 AI 的阅读规范，经 `get_reading_guide` 工具提供 |
| `migrations/` | D1 schema 与种子数据（期刊、词表） |
| `scripts/` | 种子生成、密码哈希、端到端冒烟测试、测试 PDF 生成 |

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

部署后登录 Web 后台 → “设置”页为每个 AI 客户端生成一个令牌，并复制对应的连接配置（Codex、Antigravity、Claude Code 等）。

## 本地开发与测试

```bash
cp .dev.vars.example .dev.vars        # 填入 ADMIN_USERNAME / ADMIN_PASSWORD_HASH / SESSION_SECRET
npm run migrate:local
npm run build:web && npx wrangler dev
BASE=http://127.0.0.1:8787 USER=dev PASS=<本地密码> node scripts/smoke-test.mjs   # 端到端：API、MCP、审核保护

# 提取逻辑测试（夹具 PDF 不入 Git）
python3 scripts/make-test-pdf.py /tmp/em-test.pdf   # 需 reportlab、pillow、Noto CJK 字体
EM_TEST_PDF=/tmp/em-test.pdf npm test
EM_REAL_PDF=/path/to/知网论文.pdf npm test          # 打印真实论文的提取结果供人工检查
```