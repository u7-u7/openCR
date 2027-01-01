# openCR

在本机用中文审查 GitHub PR 或两个分支之间的改动。可以在网页选分支，也可以在终端导出任务、调用模型、验证结果。报告列出问题所在的改动行、影响、修复建议和未覆盖的文件。

openCR 只读 GitHub API，不克隆或执行被审代码，不写评论。运行时只需 Node.js 24，无数据库、无第三方运行时依赖。自动审查还需要一个可用的模型。

## 从源码启动

使用 Node.js 24，在可信目录获取源码后即可启动本机网页，无需安装 npm 依赖。仓库托管默认关闭，需自行配置 [GitHub App 和本机服务](web/HOSTING.md)。

```sh
git clone https://github.com/u7-u7/openCR.git
cd openCR
node web/server.ts
```

打开 <http://127.0.0.1:4173>，输入 `owner/name` 或 GitHub 仓库地址，确认 **基准分支 → 待审分支**，选择可用模式并点击「开始 CR」。基准默认是仓库的默认分支，可直接在页面上修改。审查引擎与模型在右上角「模型设置」里选择，偏好仅保存在当前浏览器。相同提交或无增量时不会调用模型。服务用 Ctrl+C 关闭，刷新页面会清空结果。

如需构建 CLI 和运行测试，在源码目录执行以下命令。

```sh
npm ci --ignore-scripts
npm run build
npm test
node dist/cli.js --help
```

- `npm run build` 检查 CLI、Web 服务和测试的类型及前端脚本语法，将 CLI 编译到 `dist/`。Web 直接运行仓库中的 TypeScript 和静态文件，无需打包前端。
- 在源码目录也可直接用 `node src/cli.ts --help`、`npm run review -- --help` 或 `node web/server.ts`。用于 JSON 管道时请直接调用 Node 或用 `npm run --silent review -- …`。
- 可选安装 CLI。构建后执行 `npm pack`，再用 `npm install -g ./opencr-0.2.0.tgz` 安装本地包，随后可在任意可信目录执行 `opencr --help`。该包只装 CLI。自部署网页请保留完整源码目录。

## 连接模型

**先确认代码允许发送给所选服务。** 任务包括文件名、原始补丁、仓库与提交信息和审查重点，补丁可能包含秘密。默认不扫描或脱敏补丁。可先用 `export` 在本机检查。只使用可信的 CLI、PATH、模型地址和登录账户。不会因错误自动改用另一家服务。

| 方式 | CLI 命令 | 网页 | 配置与验证范围 |
| --- | --- | --- | --- |
| Codex CLI | `codex` | 支持，优先 | 已登录的本机 Codex，0.180.0 实测，默认 `gpt-6.3-astra` |
| Claude Code | `claude` | 暂无 | 仅 `ANTHROPIC_API_KEY`，默认 `sonnet`，2.1.358 本机模拟端点验证 |
| OpenAI Chat Completions 兼容 API | `auto --provider chat` | 支持 | 默认协议，兼容本机服务，模拟验证 |
| OpenAI Responses | `auto --provider responses` | 完整端点 | Bearer 密钥，模拟验证 |
| Anthropic Messages | `auto --provider anthropic` | 完整端点 | x-api-key，模拟验证 |
| Gemini generateContent | `auto --provider gemini` | 完整端点 | x-goog-api-key，模拟验证 |
| 手工桥接 | `export` 和 `import` | 暂无 | 适用于其他可返回指定 JSON 的无工具模型 |

### 本机 CLI

先检查 `codex --version` 和 `codex login status`。以下示例里的仓库、PR、分支名和模型名需换成实际值。

```sh
node src/cli.ts codex --pr https://github.com/owner/name/pull/42
node src/cli.ts codex --repo owner/name --base main --head feature --format json
node src/cli.ts claude --repo owner/name --pr 42 --model sonnet
```

CLI 的 `--model` 优先于各自的 `OPENCR_CODEX_MODEL` 或 `OPENCR_CLAUDE_MODEL`。网页默认使用服务端 `OPENCR_CODEX_MODEL` 或内置默认 Codex 模型，也可在「模型设置」里指定模型 ID（仅传给 `--model`）。检测到二进制不代表登录有效或账号有模型权限。

- Codex 在临时目录用 `exec`、只读沙箱、严格配置、临时会话和单模型清单运行。仅传递 HOME、PATH、CODEX_HOME。禁用 shell、编辑工具、插件、钩子、搜索、项目指令、记忆、子代理等。固定指令和输出 Schema 与标准输入中的任务分开传递。仅接受完整、无工具事件的最终 JSON。
- Claude Code 仅用官方端点。隔离 HOME，开启 bare、safe-mode、restricted、严格 MCP 配置，关闭工具、斜杠命令和会话保存，仅接受成功结束的单轮结果。该模式不复用 OAuth 登录，不继承 GitHub 或通用模型密钥。请避免在有强制管理插件或钩子的环境使用。自定义端点请走 API。
- 本机 CLI 超时 180 秒，输出上限 2 MB。不同版本可能改变工具注册和事件格式。升级或切换模型后先用合成任务验证隔离，无法确认时使用 API 或手工桥接。

### 公开 PR 首次取数与固定复审

匿名访问 GitHub 遇到限流时，已安装并配置官方 GitHub CLI 的用户可为单条命令指定 `gh`。无需导出令牌或安装 npm 包。

```sh
mkdir -p runs
OPENCR_GITHUB_CLIENT=gh node src/cli.ts export --pr https://github.com/owner/name/pull/42 > runs/pr42.json
# 确认导出退出码为 0，核对 source、文件清单和补丁后再审
node src/cli.ts codex --task runs/pr42.json --format json
```

- CLI 的 `export`、`codex`、`auto`、`claude` 在线取数均可选 `gh`。默认 `api` 保持匿名或显式令牌方式。手动网页审查也默认使用 API，可用 `OPENCR_GITHUB_CLIENT=gh node web/server.ts` 显式切换。自动托管使用独立的 GitHub App，不受手动客户端设置影响。只使用本机可信 PATH 中的 gh 和默认配置下的当前账号，固定向 github.com 发 GET，先核对仓库全名与公开状态，再沿用固定 SHA 的 compare。每次请求最多 120 秒、16 MB。不会切换账号、自动回退或向 gh 传递环境令牌和模型密钥。
- `codex --task` 不访问 GitHub，仍需可用的本机 Codex 和模型网络。只可另加 `--model`、`--format`。使用当前版本完整导出的 JSON（普通文件，最多 16 MB，保留字段顺序）。重新核对来源格式、预算、补丁行数、统计与任务 ID，拒绝缺补丁、有警告或被改动的任务。任务 ID 只能检查一致性，无法证明来源真实或 PR 仍是该版本。只复审可信来源的任务，模型结论可能变化。
- 文本报告中每条问题附 GitHub 固定行链接。新增行指向 head，删除行指向共同祖先，重命名前的删除行使用旧路径。JSON 报告格式不变。

### API Key 与自部署

从 [无密钥示例](.env.example) 复制配置，替换本机模型名和端点，按需在本机填入密钥。文件不会自动加载，已有进程环境变量优先。不要提交 `.env`，不要把密钥放进 URL、命令参数、截图或浏览器。

```sh
cp -n .env.example .env
chmod 600 .env
# 编辑 .env，再按需选择一条启动命令
node --env-file=.env web/server.ts
node --env-file=.env src/cli.ts auto --repo owner/name --pr 42 --format json
```

`OPENCR_BASE_URL` 和 `OPENCR_MODEL` 必填，`OPENCR_API_KEY` 供需要鉴权的服务使用。CLI 允许 `--provider`、`--base-url` 和 `--model` 覆盖环境变量。已配置密钥及地址时，切换服务要同时更新地址和密钥。只接受 HTTPS 或本机回环 HTTP，禁用重定向、URL 凭据、查询参数和片段。

| 协议 | CLI 配置 OPENCR_PROVIDER 时的根地址示例 | 完整路径后缀 |
| --- | --- | --- |
| chat | `http://127.0.0.1:1234/v1` | `/chat/completions` |
| responses | `https://api.openai.com/v1` | `/responses` |
| anthropic | `https://api.anthropic.com/v1` | `/messages` |
| gemini | `https://generativelanguage.googleapis.com/v1beta` | `/models/模型短名:generateContent` |

网页只转交服务端配置的地址、模型名和通用密钥，不转交 `OPENCR_PROVIDER`。非 chat 协议请将根地址与路径后缀拼成完整的 `OPENCR_BASE_URL`，例如 `https://api.anthropic.com/v1/messages`。Gemini 路径中的模型短名须与 `OPENCR_MODEL` 一致。CLI 也能从完整路径识别协议。API 请求不提供工具，要求返回纯 JSON，截断、拒答或工具调用会失败。首发未使用真实付费 API 验证各厂商模型。

**仓库托管（可选）**　网页顶栏的「仓库托管」入口用于登录自己的 GitHub，选择由自部署服务持续托管的公开仓库：新 PR 自动生成初审报告，可选邮件提醒。未配置 GitHub App 时该页只显示启用步骤，手动 PR/分支审查、模型设置与本地报告不受影响。配置与部署见 [托管说明](web/HOSTING.md)。

**部署边界**　适合单用户可信主机。默认仅监听回环，可用 `OPENCR_WEB_PORT` 改端口。远程主机可通过 `ssh -N -L 4173:127.0.0.1:4173 user@host` 转发后在本机打开相同地址。服务没有多用户身份认证，不要暴露到公网或共享给不可信用户。详见 [网页说明](web/README.md)。

匿名读取公开仓库可能限流。需要时通过 `OPENCR_GITHUB_TOKEN` 提供仅限目标仓库的只读令牌，授予所需的内容与 PR 读取权限。只给有权处理这些数据的服务提供访问。网页服务会将该令牌用于服务端 GitHub 请求，不回传给浏览器。

## 不直接连接模型

```sh
mkdir -p runs
node src/cli.ts export --repo owner/name --base main --head feature --focus '只检查数据丢失' --budget 60000 > runs/task.json
# 让获准的无工具模型按 instruction 审查 task，将 JSON 保存到 runs/result.json
node src/cli.ts import --task runs/task.json --result runs/result.json --format json
```

也可用 `--repo owner/name --pr 42` 或 `--pr https://github.com/owner/name/pull/42`。分支、标签和 PR 会固定到完整提交 SHA，三点比较从共同祖先到 head。请保留原始任务和字段顺序。结果格式示例：

```json
{
  "taskId": "复制 task.taskId",
  "reviewed": ["src/example.ts"],
  "findings": [{
    "file": "src/example.ts", "side": "new", "line": 12, "severity": "low",
    "reason": "触发条件及证据", "impact": "影响", "suggestion": "修复建议"
  }]
}
```

只列实际看过且含补丁的文件。没有问题时用空数组。重命名文件使用 filename，new 指 head 新增行，old 指共同祖先删除行，行号从 1 开始。严重度可选 high、medium、low。任务 ID、清单和行号校验只能排除误配或无效定位，重要结论需要人工复核。

## 结果与限制

- 退出码 0 表示成功导出或完成审查。报告状态为 `findings` 或 `no_findings`，mode 为 `codex`、`claude`、`automatic` 或 `bridge`。
- 退出码 2 表示覆盖不完整。检查 `task.warnings` 或报告的 `incomplete`。达到 300 个文件、PR 文件数不符、空比较、二进制或纯重命名缺少补丁、行数不符、超预算或漏审均会警告。默认预算 120,000 字节，上限 1,000,000 字节，超出预算的文件整份跳过。
- 退出码 1 表示失败，错误 JSON 写入 stderr。自动审查无可用补丁时直接失败。GitHub 与模型 API 请求超时 120 秒，响应上限分别为 16 MB 和 2 MB。
- 单次任务只含补丁及元数据，无全仓上下文或自动分块。覆盖率只反映文件清单。任务、结果和报告可能含敏感信息，请在被忽略的 `runs/` 下妥善保管并按需清理。

## 开发与验证

`npm run check` 做静态检查，`npm test` 使用合成补丁、模拟响应和临时进程。安装 Codex 后可用 `OPENCR_TEST_CODEX=1 npm test` 额外检查实际 CLI 发往本地回环测试服务的工具列表，使用临时 HOME 和合成输入，无需登录。对照组显式启用编辑工具，测试服务在推理前返回错误。

新增 API 协议时，在 `src/model.ts` 实现路径、鉴权、请求体与完成状态解析，沿用 `src/http.ts` 的限制和 `src/engine.ts` 的结果校验。原生 CLI 必须单独验证无工具隔离，不提供任意命令或脚本入口。

[MIT License](LICENSE) © 2026 u7-u7
