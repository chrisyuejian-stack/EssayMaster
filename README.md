# EssayMaster

个人自用的学术文献库与远程 MCP 服务器，面向中文国际关系 CSSCI（兼容英文 SSCI）论文的深度阅读、分类标注与协同写作。

- **智能在客户端，记忆在服务器**：服务器不调用外部 AI API，论文由 AI 客户端（GPT/Codex、Claude、Antigravity）在对话中阅读，并通过 MCP 工具写回结构化结果。
- **运行在 Cloudflare**：Worker + D1 + R2 + KV。
- **代码与数据分离**：本仓库只存放源码；PDF 与全部库数据只保存在 Cloudflare，绝不提交到 Git。

设计文档见 [docs/design.md](docs/design.md)。

> 状态：设计评审中，尚未开始编码。