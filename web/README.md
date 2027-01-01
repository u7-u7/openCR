# openCR Web（本机自部署只读界面）

围绕「输入仓库地址 → 下拉框选分支 → 开始 CR」设计的轻量化中文 Web 界面与本机 Node 24 HTTP 服务。运行时零第三方依赖、无需数据库，直接复用 `src/cli.ts` 的只读审查引擎与 JSON 契约。

## 启动方式

在 `openCR` 仓库根目录执行（需 Node.js 24+）：

```sh
node web/server.ts
```

默认监听本机回环地址 `http://127.0.0.1:4173`。

### 常见环境变量配置（仅服务端读取）

- **GitHub 只读令牌（推荐）**：避免匿名 60 次/小时限流或读取私有仓库。已登录 `gh` 时可在启动命令前临时注入（保持关闭命令回显）：
  ```sh
  OPENCR_GITHUB_TOKEN="$(gh auth token --hostname github.com)" node web/server.ts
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
- **固定 GitHub API 域名**：所有 GitHub 请求锁定 `https://api.github.com`，禁用重定向（`redirect: 'error'`），分页仅解析合法页码并重拼固定域名路径。
- **防滥用与脱敏**：内置并发上限（默认 2）、请求体大小上限（16 KB）、请求/审查超时、子进程输出上限、敏感错误信息过滤，以及纯文本安全 DOM 渲染（无 `innerHTML`）。
- **只读原则**：不克隆仓库、不执行被审代码、不发布 GitHub 评论。

## 运行测试

在 `openCR` 根目录执行：

```sh
node --test web/test/web.test.ts
```
