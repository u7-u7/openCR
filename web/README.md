# openCR Web（本机自部署只读界面）

围绕「粘贴 PR 地址，或输入仓库地址 → 下拉框选分支 → 开始 CR」设计的轻量化中文 Web 界面与本机 Node 24 HTTP 服务。运行时零第三方依赖、无需数据库，直接复用 `src/cli.ts` 的只读审查引擎与 JSON 契约。

## 启动方式

在 `openCR` 仓库根目录执行（需 Node.js 24+）：

```sh
node web/server.ts
```

默认监听本机回环地址 `http://127.0.0.1:4173`。

### 常见环境变量配置（仅服务端读取）

- **GitHub 只读令牌**：避免匿名 60 次/小时限流或读取私有仓库。由你自行创建只读令牌并通过环境变量 `OPENCR_GITHUB_TOKEN` 提供（例如写入不入库的 `.env`）。
- **GitHub 客户端（遇 403 / 匿名限流时）**：设置 `OPENCR_GITHUB_CLIENT=gh` 后，服务端改用本机已登录的 `gh api`（固定 `api.github.com` GET、参数数组、不经 shell）读取仓库、分支与 PR，并传给 CLI。仅限名称匹配的公开仓库，私有仓库或重定向到其他仓库会被拒绝；该模式不读取、不传递任何令牌（`OPENCR_GITHUB_TOKEN` 被忽略），只继承 `HOME` 与 `PATH`。默认仍为 `api`，浏览器无法指定客户端、命令或端点：
  ```sh
  OPENCR_GITHUB_CLIENT=gh node web/server.ts
  ```
- **Codex CLI 模式（默认优先）**：需要仓库根目录 `src/cli.ts` 已包含 `codex` 子命令，且服务端 `PATH` 中已安装并登录 `codex` CLI。无需填写 API Key。默认模型取 `OPENCR_CODEX_MODEL`，未设置时使用 `src/codex.ts` 内置默认值。
- **API 模式（模型服务端点）**：可写入 `.env`（见 `.env.example`）并用 `node --env-file=.env web/server.ts` 启动，也可直接在启动环境中设置（浏览器不提供密钥输入框，也不接受前端传入端点或密钥）：
  ```sh
  OPENCR_BASE_URL="http://127.0.0.1:1234/v1" \
  OPENCR_MODEL="your-model-name" \
  OPENCR_API_KEY="optional-key" \
  node web/server.ts
  ```
  `OPENCR_MODEL` 是 API 模式的默认模型。
- **监听端口 / 回环地址**：
  - `OPENCR_WEB_PORT`：默认 `4173`
  - `OPENCR_WEB_HOST`：默认 `127.0.0.1`，仅允许本机回环地址（`127.0.0.1`、`localhost`、`::1`），拒绝绑定公网或局域网网卡。

## 功能概览

0. **PR 审查**：地址栏可直接粘贴 `https://github.com/owner/repo/pull/123`（含 `/files`、`/commits`、`/checks`、查询串与锚点）。服务端读取并校验 PR 标题、编号、作者、状态、base/head ref、两个固定 SHA、文件数与 +/−，明确标出 fork 来源，无需手工选分支。只有点击「开始 CR」才审查，且按 PR 身份（`--pr`）执行，不会把 fork 分支当作主仓同名分支。提交时附带已读取的两个 SHA，服务端会重新读取 PR：提交或基准变化时返回 409 并提示刷新；报告的仓库、PR 编号、SHA 必须与所选 PR 一致，文件数与 GitHub 元数据不符时强制标记为「覆盖不完整」。PR 无提交或无文件改动时直接 `no_diff`，不调用模型。
   - **固定版本守卫**：Web 启动 CLI 时用 `--pr N --expect-base <SHA> --expect-head <SHA>` 绑定用户确认的两个 SHA。CLI 取回 PR 后、调用任何模型之前核对 `source.base/head`，不一致立即失败（提示「PR 在读取后已更新」，Web 转为 409 刷新提示，未调用模型）。这对参数只能成对用于 `--pr`、必须是完整 40 位 SHA，不能与 `--base/--head/--task` 混用；服务端事后校验与无差异预检保持不变。命令行也可直接使用，例如 `node src/cli.ts codex --repo owner/name --pr 12 --expect-base <SHA> --expect-head <SHA>`。
   - 结果中新增行的文件名与行号链接到固定 head SHA 的 GitHub 地址；旧侧（删除行）路径可能因重命名无法可靠映射，因此不生成链接。PR 标题/编号链接到 GitHub PR 页。
   - 页脚「打开报告」可在浏览器本地查看已有 openCR JSON 报告：文件不上传、不保存、不调用模型，也不会作为页面指令；仅接受 ≤2 MB、字段精确匹配 CLI 输出的报告（校验 GitHub 仓库、40 位 SHA、状态与警告/问题数量一致、已审查文件与行号等），所有内容以纯文本渲染。导入后进入独立的「只读本地报告」查看态：新建表单整体隐藏，不能开始 CR，只有「返回新建审查」，返回后已载入的仓库/PR 输入原样恢复，关闭报告不会自动调用模型。无发现的结果统一写作「本轮未发现问题」，不代表 PR 已通过。校验只能核对格式与一致性，不能证明报告出自 openCR。

1. **仓库自动识别与真实分支拉取**：输入 `https://github.com/owner/repo`（含 `.git` 或尾斜杠）或 `owner/repo`，自动拉取仓库元信息与真实分支列表；支持分页加载、关键词搜索、含斜杠分支名（如 `opencr/demo-head-07ba5ae`）、精确分支查找、切库清空状态及防旧响应覆盖。
2. **默认基准与比较方向**：默认以仓库 `default_branch` 作为基准分支，常规场景仅需选择待审分支；页面显式展示 `基准 → 待审` 比较方向，可直接切换基准分支。网页不提供审查重点与补丁预算入口，沿用 CLI 内部默认预算。
3. **无增量零消耗预检**：相同分支、相同提交 SHA 或 GitHub compare 无增量提交/文件差异时直接拦截，不调用模型。
4. **明确触发与完整状态展示**：仅点击「开始 CR」才触发审查，展示审查中、失败可重试、退出码 2 覆盖不完整（含全部警告）、无发现及发现列表（文件行号、新增/删除行、严重程度、依据与原因、影响、修复建议）。

5. **模型设置**：右上角「模型设置」对话框可选 Codex CLI / API 模式（显示服务端真实可用状态与默认模型），并可填写可选的模型 ID，留空跟随服务端默认；「恢复默认」清除本地偏好。首次访问无需设置，按服务端可用配置自动选默认引擎。偏好（仅引擎与模型 ID，不含任何密钥）保存在当前浏览器 `localStorage`，保存、取消或恢复默认都不会触发审查；保存后引擎或模型发生变化会清除旧结果。已保存的引擎失效时页面会提示前往设置，不会自动改用另一家服务。
   - 服务端按引擎严格校验模型 ID：Codex 仅允许 `字母数字._-`；API 另允许 `: / @ +`（如 `vendor/name:v1`）；最长 128 字符，并拒绝形似密钥的值。校验通过后通过 `--model` 传给 CLI。

## 安全边界

- **仅本机回环**：服务端强制绑定回环地址，并对所有请求执行 `Host`、同源 `Origin` 与 `Sec-Fetch-Site` 校验，附带严格 `Content-Security-Policy`（禁止内联脚本与外部加载）。
- **可信固定子进程**：仅通过当前 Node 可执行文件与固定 `src/cli.ts` 路径异步 `spawn`（`shell: false` 参数数组），传入服务端校验并解析后的 40 位 `--base` / `--head` SHA，正确处理退出码 `0` / `2` / `1`。
- **凭据隔离**：浏览器不能传入或修改密钥、模型地址或命令；子进程按模式最小化注入环境变量（`codex` 模式不传递 `OPENCR_API_KEY` / `OPENCR_BASE_URL`）。
- **gh 模式**：仅在服务端显式 `OPENCR_GITHUB_CLIENT=gh` 时启用；每次读取前核对仓库为名称匹配的公开仓库，路径白名单仅含仓库、分支、提交、compare 与 PR，响应上限 16 MB、120 秒超时，错误信息不回显 gh 输出。
- **固定 GitHub API 域名**：所有 GitHub 请求锁定 `https://api.github.com`，禁用重定向（`redirect: 'error'`），分页仅解析合法页码并重拼固定域名路径。
- **防滥用与脱敏**：内置并发上限（默认 2）、请求体大小上限（16 KB）、请求/审查超时、子进程输出上限、敏感错误信息过滤，以及纯文本安全 DOM 渲染（无 `innerHTML`）。
- **只读原则**：不克隆仓库、不执行被审代码、不发布 GitHub 评论。

## 运行测试

在 `openCR` 根目录执行：

```sh
node --test web/test/*.test.ts
```

`web/test/pr.test.ts` 覆盖 PR 地址解析、fork/过期/错配/文件数不全、gh 开关与公开仓库限制、`--pr` 参数、本地报告校验与恶意输入、固定 SHA 链接；全部使用模拟 GitHub 与模拟审查，不调用真实模型。
