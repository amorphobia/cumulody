# Cumulody

Cumulody 让 Subsonic 播放器通过 Cloudflare Worker 读取个人 115 音乐目录。提供一个已授权的 Open115 refresh token，即可浏览目录、播放原文件和拖动进度。歌曲 ID 取自 115 文件 ID，切换接入方式后仍可使用原 ID。

## 从 Cloudflare 网页部署

1. 在 **Workers & Pages** 选择从 GitHub 导入本仓库，部署命令使用 `npx wrangler deploy`。已有 Cumulody Worker 的用户可以直接修改该 Worker 的设置。
2. 在 Worker 的 **Settings → Variables and Secrets** 添加下表中的运行时配置，然后选择 **Deploy**。从旧版本迁移时只需新增 `DRIVE115_REFRESH_TOKEN`。保留原来的目录和播放器账号设置。
3. 在播放器或下面的探针中使用生产地址。首次读取目录时，Worker 会向 115 换取访问凭据。只调用 `ping` 不会触发换取。

| 名称 | 建议类型 | 值 |
| --- | --- | --- |
| `DRIVE115_REFRESH_TOKEN` | Secret | 为此部署单独取得的 Open115 refresh token，仅填值。 |
| `DRIVE115_ROOT_CID` | Text | 115 音乐目录地址中的数字 CID。请选择具体子目录，根目录 `0` 不受支持。 |
| `SUBSONIC_USER` | Text | Cumulody 播放器用户名。 |
| `SUBSONIC_PASSWORD` | Secret | 自定义的播放器密码。 |

使用本人账号通过适用于该部署的 115 开放平台授权流程取得 refresh token。服务端使用它兑换 access token，无需另填 access token 或 App Secret。**为 Cumulody 单独授权**，Primuse、其他服务以及单独运行的本地实例各自使用独立授权。同一份 refresh token 在一个实例续期后，另一实例手里的旧值可能失效。

Worker 会在同一个 Durable Object 中保存最新的凭据，并串行处理刷新。仓库的 Wrangler 配置会在部署时创建绑定。常规续期和重新部署都无需改动初始 Secret。授权过期或撤销时，在网页更新 `DRIVE115_REFRESH_TOKEN` 并部署，下一次访问会使用新授权。

## 验证目录与播放

在仓库根目录使用 Node.js 22.13 或更高版本。探针只需要播放器用户名和密码，它们可以来自 PowerShell 环境变量或本地 `.dev.vars`。

```powershell
$env:SUBSONIC_USER = Read-Host '播放器用户名'
$env:SUBSONIC_PASSWORD = Read-Host '播放器密码' -MaskInput
node --env-file-if-exists=.dev.vars scripts/probe.js https://cumulody.example.workers.dev
```

将地址换成实际 Worker 地址。也可以在地址后加上要测试的歌曲 ID。探针读取音乐目录，并分别请求原文件开头和中段的一个字节。两次均显示 `HTTP 206` 且 `Content-Range` 匹配，即可在播放器中验证播放和拖动。

如果 Open115 能列出曲目，但获取播放地址失败，可以在歌曲 ID 后加上 `--compare-pickcode`。Worker 会按文件 ID 在该曲目的父目录里找到对应记录，对照目录的 `pc` 和详情的 `pick_code`，再使用目录值测试两个位置。输出中的 `MATCH` 表示一致，`DIFFERENT` 表示不同，`UNAVAILABLE` 表示目录未提供可对照的值。普通播放器仍使用详情值。

## 本地开发

在本地验证 Open115 时，为本地开发使用独立的 refresh token。复制示例并填写引号内的值，再启动 Worker。在另一个终端运行 `npm run probe` 即可验证本地实例。

```powershell
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars
npm test
npx wrangler@4 dev
```

本地 Wrangler 将轮换后的凭据保存在被 Git 忽略的 `.wrangler` 目录中。清除该状态后，如初始令牌已失效，需要重新授权。

## 接口与接入方式

| 接口 | 行为 |
| --- | --- |
| `ping`、`getOpenSubsonicExtensions` | 验证播放器凭据、发现 `formPost` 扩展。扩展发现可公开访问。 |
| `getMusicFolders`、`getIndexes`、`getMusicDirectory` | 返回音乐库入口，分页读取当前目录的子目录和曲目。 |
| `getSong` | 读取文件详情并检查它仍属于配置的音乐目录。 |
| `stream` | 通过 Open115 获取原文件下载地址，由 Worker 转发 GET、HEAD 和 Range 请求。 |

端点路径为 `/rest/<方法名>`，也接受 `.view` 后缀。默认返回 XML，`f=json` 返回 JSON。播放器使用 Subsonic 的 `u/t/s` 盐化令牌，支持 GET 查询参数和 POST 表单。Open115 的 Bearer 凭据只发送至 115 API。Worker 转发音频时只向播放器返回音频及相关响应头。

仅配置 `DRIVE115_COOKIE` 的已有实例可以继续使用旧版网页接口，并可用探针的 `--compare-local` 对照 Cookie。配置 refresh token 后，所有目录和音频请求都走 Open115。Cookie 模式的对照命令如下。

```powershell
node --env-file-if-exists=.dev.vars scripts/probe.js https://cumulody.example.workers.dev s-123456789 --compare-local
```

曲目标题目前取自文件名。专辑与艺术家标签、封面、D1 索引以及 Feishin 的完整曲库浏览属于后续工作。

[115 开放平台](https://open.115.com/) · [OpenSubsonic](https://opensubsonic.github.io/docs/opensubsonic-api/) · [Cloudflare Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
