# dsh-wowlog · WoW 战斗日志工作台

DeepSeek Harness（DSH）插件：把《魔兽世界》的 `WoWCombatLog*.txt` 在本机解析成 WCL 风格的战斗报告。

- **团队概览**：伤害 / 治疗 / 承伤排行、DPS / HPS / DTPS、技能构成
- **单场详情**：承伤构成可点击下钻到逐玩家、逐技能
- **玩家详情**：技能构成、暴击、BUFF / DEBUFF 覆盖、施法次数、打断驱散
- **阵亡回放**：最后一击、死亡前 15 秒的承伤 / 治疗 / 施法时间线
- **时间轴选区**：在时间轴上拖一段，只看这一段的数据
- **对比模式**：两份日志或两场战斗，逐人并排对比
- **全日志评分总览**：整份日志逐场 / 按首领最佳的 WCL 参考分矩阵
- **AI 日志助手**：面板右侧对话，自动带上当前战斗上下文；在 DSH 对话里也可以直接让它调用 `wowlog_*` 工具
- **WCL 参考分（可选）**：本地数值在 WCL 公开榜上的参照位置，不是 WCL 官方对你的评分

## 环境要求

- DeepSeek Harness 桌面版。插件按 DSH `0.4.x` 编写（`engines.dsh: ^0.4.0-rc.1`），其它版本可能装不上或行为不同。
- 不需要额外安装 Node、npm 包或浏览器，插件只使用 DSH 自带的运行时。
- 不需要先配置 WCL 账号：不联网也能用全部本地分析功能。

## 安装

1. 解压压缩包，得到 `dsh-wowlog` 文件夹。把它放到一个不会被误删的位置，例如 `D:\Plugins\dsh-wowlog`（不要只放在下载目录里，安装后 DSH 会一直引用这个文件夹）。
2. 打开 DSH → 左侧「插件」→「添加插件」→ 在输入框里填这个文件夹的完整路径（例：`D:\Plugins\dsh-wowlog`）→ 安装。
3. 安装后默认启用。新开一个会话，左侧栏就会出现「WoW 战斗日志」，点开即可。
4. 以后更新：用新版本的 `dsh-wowlog` 文件夹整个覆盖旧文件夹，然后到插件页把该插件禁用再启用一次（或重启 DSH）。

## 使用

1. 进入游戏，输入 `/combatlog` 开启高级战斗日志。打完副本或首领战后，再输入一次 `/combatlog`（或退出游戏）让日志写入磁盘。
2. 点左侧「WoW 战斗日志」，默认打开最新日志的最新一场首领战；面板左上角可以切换日志和场次。
3. 日志目录：插件会自动扫描 C–G 盘的 `<盘>:\Game\World of Warcraft\<版本目录>\Logs`（`_forever_`、`_retail_`、`_classic_` 等）。如果你的客户端装在别的位置，按下一步设置环境变量。
4. 日志在别处时，设置环境变量后**完全退出并重启 DSH**，再回面板点「重新扫描」：

```powershell
# 临时生效：在同一个 PowerShell 窗口里设置后再启动 DSH
$env:DSH_WOWLOG_DIRS = "D:\魔兽世界\_forever_\Logs"

# 或写入当前用户环境变量，之后重开 DSH 生效
setx DSH_WOWLOG_DIRS "D:\魔兽世界\_forever_\Logs"
```

多个日志目录用 `;` 分隔（Linux / macOS 用 `:`）。也可以直接把 `WoWCombatLog*.txt` 复制到上面默认扫描的 Logs 目录里。

## WCL 参考分（可选）

不配置时这张卡会显示不可用 / 不评分，其他功能不受影响。要用的话需要你自己的 Warcraft Logs API 凭证：

1. 到 Warcraft Logs 网站申请 API 客户端，拿到 OAuth 的 `clientId` 和 `clientSecret`。
2. 新建文件 `%USERPROFILE%\.dsh\storages\dsh-wowlog\wcl-api.json`（即 DSH 的 home 目录下的 `storages\dsh-wowlog\`；如果改过 `DSH_HOME`，以实际 home 为准），内容：

   ```json
   { "clientId": "你的 clientId", "clientSecret": "你的 clientSecret" }
   ```

   也可以改用环境变量 `DSH_WCL_CLIENT_ID` / `DSH_WCL_CLIENT_SECRET`。
3. 重启 DSH。默认取 WCL Forever 的 `TW` 区公开榜；要换区，在同一个 `storages\dsh-wowlog\` 目录下新建 `wcl.json`，例如 `{ "region": "TW" }`，或设置环境变量 `DSH_WCL_REGION`。

说明：参考分只读取 Warcraft Logs Forever 的公开榜单数据，凭证和缓存只保存在你自己的电脑上，**不会上传你的日志、玩家名或数值**。首次分析要抓公开榜数据，受你的 WCL 配额和网络影响；整份日志的曲线抓完后会冻结复用，不会每场重复抓。

## 隐私

- 日志解析、统计全部在本机完成，插件没有遥测，也不会上传日志。
- 但日志和面板截图里天然带有角色名、服务器、公会等信息；要发到群里或网上之前请自行脱敏。

## 已知限制

- 主要面向《魔兽世界：无限》的 `_forever_` 日志格式，部分零售版日志也能读。
- 人工校正是本地文件形式（`storages\dsh-wowlog\` 下的 `wcl-spec-overrides.json`），暂时没有界面。
- 当前版本没有导出报告 / 分享链接功能。

## 许可证

MIT，详见 [LICENSE](./LICENSE)。更新记录见 [CHANGELOG.md](./CHANGELOG.md)。
