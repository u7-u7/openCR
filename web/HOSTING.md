# 自部署 GitHub App 初审

Node 24 单进程、单管理员、仅公开仓库。默认关闭。未配齐时托管模块不访问外部服务，原有手动 PR、分支、模型设置和 CLI 可单独使用。网页顶栏的「仓库托管」入口读取下方接口：未配置时给出回调地址与 HTTPS webhook 指引，配置后可登录 GitHub、选择已安装的公开仓库并开启、暂停、恢复或停止托管，查看最近报告和邮件状态。登录只在点击按钮后跳转固定的 GitHub 授权页，回到页面后自动进入托管视图。手动审查输入与结果在切换视图时原样保留。

## 部署者配置

1. 在 GitHub 创建专用 GitHub App。Callback URL 固定为 `http://127.0.0.1:4173/api/github/callback`，若改端口，同步修改 App 和下方代理。只给 Repository permissions 中的 Metadata、Contents、Pull requests 读取权限，订阅 Pull request，启用 JSON webhook 和独立高熵 secret。只安装到要托管的公开仓库，安装本身不会启动审查。
2. 给服务账户提供下表环境变量，可参考根目录 `.env.example`。密钥放在项目外仅服务账户可读的环境文件或进程管理器的受保护配置中，不提交、不写日志。配置变更后重启。状态目录必须是该账户专用的本机目录，避免共享、同步盘和网络文件系统。
3. 在仓库根目录用 `node --env-file=/absolute/private/opencr.env web/server.ts` 启动。持续运行可用 systemd 或 launchd 设置同一服务账户、固定工作目录和 Node 24 绝对路径、开机启动及退出重启。**同一状态目录只运行一个实例**。保持主机在线，关闭浏览器或退出登录不会停掉已托管仓库。远程主机请通过 SSH 将本地相同端口转发到远端回环，浏览器始终打开 `http://127.0.0.1:4173/`。只在可信单用户主机上使用，手动接口仍信任本机。
4. 登录后选择仓库并显式启用。通过 GitHub App 的 Recent Deliveries 排查投递，服务离线、过载或投递失败时需手动重新投递。首次启用、恢复、重启都不会批量回扫旧 PR。

| 配置 | 用途 |
| --- | --- |
| 必填 OPENCR_APP_ID、OPENCR_OWNER_ID | 分别为 App 数字 ID 与唯一管理员的 GitHub 用户数字 ID，后者不能填用户名、组织 ID 或安装 ID |
| 必填 OPENCR_APP_CLIENT_ID、OPENCR_APP_CLIENT_SECRET | 同一 GitHub App 的 OAuth 客户端配置 |
| 必填 OPENCR_APP_PRIVATE_KEY | App RSA PEM 全文，支持换行或字面量 `\n` |
| 必填 OPENCR_WEBHOOK_SECRET | 与 GitHub 一致的随机串，至少 32 字符 |
| 必填 OPENCR_STATE_DIR | 绝对路径，自动创建 0700 目录，已有目录须属当前用户且组和其他人无权限 |
| OPENCR_WEB_HOST、OPENCR_WEB_PORT | 托管要求 127.0.0.1，建议固定端口，默认 4173 |
| OPENCR_HOSTING_MODE=api（默认） | 必填 OPENCR_BASE_URL 和 OPENCR_MODEL，按服务需要提供 OPENCR_API_KEY，可选 OPENCR_PROVIDER。沿用 src/model.ts，HTTPS 或本机 HTTP，120 秒超时 |
| OPENCR_HOSTING_MODE=codex | 无需模型 URL 或 API Key。要求服务账户已登录兼容的 Codex，PATH 可找到 codex。可选 OPENCR_CODEX_MODEL，省略时用 src/codex.ts 默认模型。独立 Node 子进程只继承 HOME、PATH、CODEX_HOME，复用隔离目录、禁工具和事件校验，Codex 180 秒超时，外层 190 秒。不会自动换引擎 |
| OPENCR_DAILY_LIMIT | 可选，1–1000，默认 20。所有托管仓库共用 UTC 自然日调用次数，调用前记账，失败也占一次。手动审查独立 |
| OPENCR_RESEND_KEY、OPENCR_MAIL_FROM、OPENCR_MAIL_TO | 可选，一起提供 Resend 密钥、验证过的发件地址和本人单个收件地址，只填裸邮箱。缺项时仍保存报告 |

后台使用服务器模型，忽略浏览器偏好、手动 GitHub 令牌及 gh 登录。公开 PR 作者能通过推送触发模型开销，建议同时配置供应商预算。模型会收到公开文件名与补丁，请仅使用可信模型服务。不会检出、运行 PR 或向 GitHub 写评论。

## HTTPS 入站

GitHub Webhook URL 填 `https://hooks.example.org/api/github/webhook`。以下为专用 Nginx 虚拟主机示例。不要代理根路径、所有 API、登录回调或管理页面。保留原始请求体和 GitHub 签名头，拒绝路径变体和查询参数。

```nginx
server {
    listen 443 ssl;
    server_name hooks.example.org;
    ssl_certificate /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    location = /api/github/webhook {
        if ($request_method != POST) { return 405; }
        if ($request_uri != /api/github/webhook) { return 404; }
        client_max_body_size 2000000;
        proxy_set_header Host 127.0.0.1:4173;
        proxy_set_header Cookie "";
        proxy_set_header Authorization "";
        proxy_pass http://127.0.0.1:4173/api/github/webhook;
    }
    location / { return 404; }
}
```

使用 [GitHub App 用户登录与 PKCE](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) 和 [用户可见安装与仓库分页接口](https://docs.github.com/en/rest/apps/installations)。个人令牌只在会话内存中保留，后台为单个仓库请求[只读安装令牌](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)。列表缺少公开状态或管理员权限时，逐项查仓库详情，失败时隐藏该项。启用时总是查详情，要求 ID 和全名一致、明确公开且用户有管理员权限。私有或内部仓库不可选。运行期间依赖安装授权。人员权限变化时请主动暂停或移除安装。

按 [GitHub 验签规则](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) 校验原始字节 HMAC-SHA256，最大 2,000,000 字节。签名错误 403，队满 503。202 `{"accepted":true}` 表示入队或处理了授权事件，false 表示忽略。按 [pull_request 事件](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request) 的 opened、ready_for_review、reopened 和 synchronize 处理非草稿。保留最近 2048 次已接受投递的 ID 和签名摘要，以及 2048 个已处理版本。按安装、仓库、PR、base 和 head 去重。有限窗口外仍会核对当前公开仓库身份、PR 状态及两端 SHA。

签名只覆盖正文，投递 ID 和事件名不在签名内。窗口内相同投递 ID 忽略，PR 还按正文摘要去重。安装删除、暂停、移除仓库和管理员撤权即使正文相同，新投递也会再次暂停相应订阅、清空排队任务并取消待发邮件。管理员撤权还会清除登录会话和未完成的登录。持有有效撤销报文的人可更换投递 ID 再次触发暂停，请保护报文和签名。

单进程共用一个查权标记。收到上述撤销事件或执行暂停、移除时，所有在途启用请求（含首次启用和其他仓库）都会失效，旧结果无法写回。若返回 403，请确认权限后重新显式启用。

## 队列与恢复

- 本地 queue.json 通过 0600 临时文件刷新后原子替换，包含订阅、队列、用量和最近 50 份记录。报告上限 256,000 字节，保存前使用页面同一校验器。非法路径、超长说明等不合规结果记为 failed，不保存报告，启用邮件时仅通知审查未完成。有效报告可能含模型引用的代码，应按敏感数据保护。更换管理员或 App 时使用新目录。状态不可写时停止托管，检查磁盘与目录后重启。
- 最多 32 个待处理或执行中的任务，后台串行，1 小时过期。GitHub 每请求 10 秒，付费前的临时读取错误共尝试 3 次。PR 或比较接口返回 404/422 时重新申请安装令牌并核对仓库。仍有权且公开时只将本任务记为 stale，失权或不再公开时暂停仓库。读取失败不会将该次数据送给模型。比较固定 SHA，调用前后复核 PR，沿用引擎 120,000 字节补丁预算与覆盖警告。进入模型调用后崩溃，重启记为 interrupted，避免重复付费。需要复查时走手动审查。
- 先保存，再通过固定的 Resend HTTPS 接口发送 PR 链接、版本、状态和计数，不发送补丁、发现正文、密钥或错误详情。10 秒超时，使用版本键幂等，失败后隔 30、60 秒重试，共最多 3 次，1 小时内有效。暂停或移除会丢弃排队任务、取消待发邮件并忽略在途审查结果。已提交给供应商的调用或邮件无法撤回。

## 页面接口约定

以下均相对 `/api/github/`，浏览器同源 fetch，POST 用 JSON 和原生 Origin，不自行存令牌。所有名称、文件名、警告和模型文本按不可信纯文本展示。错误统一为 `{"status":"error","message":"..."}`。400 参数错误，401 需登录，403 验证失败或无权限，404 不存在，502 上游或存储异常，503 未启用或队满。

1. GET `status` 可匿名。未配置时显示 steps 并保留手动入口。配置后的匿名响应省略 login、subscriptions、queued。登录后以 subscriptions 判断托管状态，paused 为 true 时显示恢复。queued 含正在执行的审查。时间均为 Unix 毫秒。

```json
{"configured":false,"authenticated":false,"mailEnabled":false,"steps":["配置 GitHub App、管理员 ID 和服务器模型","检查本机状态目录及权限，重启服务"]}
{"configured":true,"authenticated":true,"mailEnabled":true,"mode":"codex","dailyLimit":20,"used":1,"login":"owner","subscriptions":[{"id":12,"installation":7,"name":"demo/lib","paused":false}],"queued":0}
```

2. POST `login` 传 `{}`，收到 `{"url":"https://github.com/login/oauth/authorize?..."}` 后用 location.assign 顶层跳转。服务端将一次性 state 绑定到 5 分钟浏览器 Cookie，使用 S256。GET `callback` 成功后 303 回到 /，重新获取 status。会话 Cookie 为 HttpOnly、SameSite=Lax，30 分钟有效，重登替换旧会话。POST `logout` 传 `{}`，返回 `{"authenticated":false}`。
3. GET `repositories` 返回 `{"repositories":[{"id":12,"installation":7,"name":"demo/lib"}]}`，服务端汇总分页。POST `subscriptions` 只传 `{"id":12,"action":"enable"}`，启用和恢复都会重新查权。改用 pause 返回 `{"subscriptions":[{"id":12,"installation":7,"name":"demo/lib","paused":true}]}`，remove 移除后返回剩余列表，如 `{"subscriptions":[]}`。历史保留。
4. GET `reports` 返回最新在前的列表，GET `reports/<key>` 返回单条元数据及可选的 report。直接使用返回的 key。列表的 reviewed、expected、findings 为计数，详情使用 report 内的数组和 source.expectedFiles。以下为节选，SHA 和 key 已缩写。

```json
{"reports":[{"id":12,"name":"demo/lib","installation":7,"pr":3,"base":"aaa…","head":"bbb…","key":"7-12-3-aaa…-bbb…","url":"https://github.com/demo/lib/pull/3","time":1798761600000,"status":"findings","mail":"pending","tries":1,"next":1798761630000,"reviewed":1,"expected":1,"findings":1}]}
{"status":"findings","mail":"sent","report":{"mode":"automatic","status":"findings","source":{"repo":"demo/lib","pr":3,"expectedFiles":1},"stats":{"files":1,"included":1},"reviewed":["a.ts"],"warnings":[],"findings":[{"file":"a.ts","side":"new","line":1,"severity":"high","reason":"原因","impact":"影响","suggestion":"建议"}]}}
{"status":"failed","mail":"failed","tries":3}
```

- findings 有发现，no_findings 本轮未发现，incomplete 覆盖不完整，即使发现数为零也应突出 warnings。其余状态无 report，failed 失败、stale 版本或状态变化、expired 过期、interrupted 中断、revoked 无权访问、limited 超出日限额。均不能显示为通过。
- mail 独立展示。disabled 未配置或无需发送，pending 待发或重试中（tries 已尝试次数，next 为下次可尝试时间），sent 服务商已接收，failed 发送失败，cancelled 已取消。邮件失败勿触发重新审查。
