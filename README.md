# 港口随机抽船器

战舰世界亚服 Web 工具。支持昵称免登录、单人加权抽船、分舰队同级抽船和港口黑名单。在线版可部署到 Cloudflare Pages，本地版使用 Windows 和 Node.js v26.13.1。两种模式都没有第三方 npm 依赖。

## 启动

双击 `启动抽船器.bat`，服务就绪后会打开默认浏览器。也可在此目录运行 `node server.mjs` 或 `npm start`，访问 `http://127.0.0.1:8765`。按 `Ctrl+C` 停止服务。打开网页后可直接选择「载入示例舰队（离线体验）」体验单人和分舰队，账号管理中可以一键移除示例。

## 部署到 Cloudflare Pages（免费在线版，发给好友直接用）

1. 将仓库推送到 GitHub，建议设为 Private。新提交默认忽略 `.env` 和本地 `data/`，提交前确认 Git 未跟踪它们。
2. 打开 Cloudflare Dashboard，进入 **Workers & Pages → Create → Pages → Connect to Git**，选择该仓库。控制台也可能把最后一项显示为 **Import an existing Git repository**。 [Cloudflare Git 部署指南](https://developers.cloudflare.com/pages/get-started/git-integration/)
3. 构建设置中，**Framework preset** 选 **None**，**Build command** 留空，**Build output directory** 填 `public`。以仓库根目录为项目根目录，Pages 会一同部署根目录的 `functions/`。 [Pages Functions 指南](https://developers.cloudflare.com/pages/functions/get-started/)
4. 在环境变量或部署后的 **Settings → Variables and Secrets** 中为生产环境设置 `WG_APP_ID` 和 `WG_REALM=asia`。建议将 Application ID 存为加密的 Secret。预览环境如需查询 WG，也要配置这两个值。 [Pages 环境变量与 Secret](https://developers.cloudflare.com/pages/functions/bindings/)
5. 点 **Save and Deploy**，然后将 `https://<project>.pages.dev` 发给好友。若部署后才添加变量，重新部署使其生效。国内部分网络访问 `pages.dev` 偏慢时，可在该项目的 **Custom domains** 绑定自己的域名，并实际测试访问速度。 [Pages 构建配置](https://developers.cloudflare.com/pages/configuration/build-configuration/) · [Pages 自定义域名](https://developers.cloudflare.com/pages/configuration/custom-domains/)

在线版把档案、出击记录与偏好存于当前浏览器。实时昵称和船池查询经 Pages Functions 访问 WG。无需 WG 账号登录即可使用公开战绩，也可随时载入离线示例。已运行本地服务时，可在地址末尾加 `?mode=cloudflare` 验收浏览器存储流程。

## 添加自己的舰队

- **亚服昵称快速导入（免登录）**在账号管理内输入昵称并点击搜索结果。在「港口与黑名单」可补加未出击的船、标记卖出或拉黑。使用昵称同步需要该玩家开放公开战绩。
- **本地 WG 官方登录（精确港口）**位于账号管理的「高级」折叠项。授权后同步当前港口，再尝试读取公开场次。授权最长 14 天，过期后重新登录即可。授权可在 WG 账号管理的会话页撤销。
- **刷新**会更新舰船和场次，保留黑名单、卖出标记、手动添加的船和本轮降重计数。

## 分享小队

在 Pages 网站的「分舰队盲盒」勾选要分享的成员，点击编组栏或账号管理底部的「复制小队分享链接」。链接携带所选真实成员的 ID、昵称和舰船标记。好友打开后会自动补拉公开船池、合并标记并勾选这些成员。已有档案的本轮降重与出击记录会保留。也可在「导入小队分享码/JSON」粘贴链接或分享码。如果小队配在本地服务上，可先导出 JSON 并在 Pages 网站导入，再生成公网链接。

## 抽船和出击

- **单人出击**可按舰种、等级、船型和国家筛选。「查看候选池权重」会列出每艘船的当前命中率。按空格可快速抽取。只有「确认出击」会计入降重，可以单条撤销或重置本轮。
- **分舰队盲盒**勾选 2–5 位成员，可单独设置每位成员的舰种。共同等级按当前成员、筛选和规则实时计算。自动模式对可行等级等概率抽取，同级船按权重分配。卡片上的命中率是该分配步骤在可行船池中的条件概率。「单独换一艘同级」保留其他成员的战舰，「全队确认出击」一次记录所有成员。
- **冷板凳加权**使用 WG 可取得的公开场次之和。缺少场次时以 0 参与计算。

## 配置与备份

- `.env` 支持 `WG_APP_ID`、`WG_REALM`（默认 `asia`）、`HOST`（默认 `127.0.0.1`，仅接受回环地址）和 `PORT`（默认 `8765`）。修改后重启。亚服 OpenID 使用 WG 的 World of Tanks API 域名；WoWS 数据走 WoWS API 域名。
- 批处理启用 Node 的环境代理支持。有代理时可通过 `HTTPS_PROXY` 等环境变量配置，`NO_PROXY` 可包含 `127.0.0.1,localhost,::1`。百科会在启动时补拉缺失或超过 24 小时的缓存，也可点击顶栏的百科状态手动刷新。
- 本地档案保存在 `data/store.json`，百科保存在 `data/encyclopedia-cache.json`。在线版的百科在浏览器中单独缓存 24 小时。两个模式都可导入导出 JSON 备份。同 ID 的配置与出击记录由备份更新，已有的本地授权仍保留。导出文件不含访问令牌，在新环境通过官方登录刷新精确港口需重新授权。

运行 `node --test --test-isolation=none` 执行测试。
