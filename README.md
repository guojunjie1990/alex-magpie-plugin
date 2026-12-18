# alex-magpie-plugin

Magpie 网关中间件（Gateway middleware）：

1. 在每条回复正文开头写实际应答的模型名（`provider/model`）。
2. 走 `group/auto` 路由的最终回答末尾追加 Auto 档位（`flash` / `plus` / `pro` / `ultra`），并提示用户可回复档位名纠正；不回复即视为认可。
3. 下一轮识别用户的纠正或认可，写入 Magpie 日志（`AUTO_DECISION` / `AUTO_FEEDBACK`），供每日脚本归集。

## 支持平台

中间件本体是纯 JavaScript/JSON，macOS 与 Windows 通用。先安装 Magpie：

- **macOS（Homebrew）**：`brew install magpie`
- **Windows（Scoop）**：`scoop install magpie`

`scripts/sync-tier-map.py` 也跨平台：优先读环境变量 `MAGPIE_DATA`，其次执行 `magpie data` 自动解析数据目录，再按平台默认路径兜底（macOS `~/.config/magpie`；Windows Scoop `%USERPROFILE%\scoop\persist\magpie-ai-latest\data`）。

## 文件

- `model-name.middleware.js` — 中间件本体（Magpie 在 moejs 里运行，无 fs/fetch），内置 `DEFAULT_TIER_BY_MODEL` 映射，开箱即用。
- `package.json` — Magpie 的包声明（`magpie.middleware` 指向中间件）。
- `options.example.json` — 插件 options 示例（`tierByModel` 档位映射）。
- `scripts/sync-tier-map.py` — 从本机 Magpie 路由组同步内置 `DEFAULT_TIER_BY_MODEL` 并推送仓库的脚本（跨平台）。

## 上传到 GitHub

1. 在 GitHub 新建一个空仓库，例如 `alex-magpie-plugin`（公开仓库，方便各电脑拉取）。
2. 在本目录执行：

   ```bash
   git init -b main
   git add .
   git commit -m "feat: magpie model-name middleware"
   git remote add origin https://github.com/<你的用户名>/alex-magpie-plugin.git
   git push -u origin main
   ```

## 在其他电脑上安装

Windows PowerShell 和 macOS Terminal 使用同一条命令：

```bash
magpie plugin add github:<你的用户名>/alex-magpie-plugin
```

> 之前用本地路径 `magpie plugin add ./model-name.middleware.js` 装过的话，先 `magpie plugin rm <那个路径>`（或 `magpie plugin off <路径>`），否则两个中间件会同时生效，模型名会重复。

然后设置档位映射（可选：插件已内置 `DEFAULT_TIER_BY_MODEL`，不需要设置即可有 Auto 反馈提示；设置 `tierByModel` 会覆盖内置映射。Pro/Ultra 共享的模型写数组，界面显示为 `pro/ultra`）：

```bash
magpie plugin options <插件名> '{"tierByModel": {...见 options.example.json...}}'
```

`<插件名>` 用 `magpie plugin list` 里显示的名字（仓库名 `alex-magpie-plugin`）。设置完 `magpie plugin list` 应显示 `gateway middleware onRequest, onProvider, onEvent, onResponse`。

已经开启 Magpie 同步的电脑：这个插件是用 git 装的，属于随同步包携带的插件（`provider.Carried`），在源电脑设好 options 后同步会把插件条目和 options 带过去。若没有自动装上，在目标电脑执行一次上面的 `magpie plugin add` 即可。

## 选项

| 选项 | 说明 | 默认 |
|---|---|---|
| `template` | 模型名前缀模板，`{model}` 为 `provider/model` | `[模型: {model}]\n` |
| `tierByModel` | `provider/model` → 档位或档位数组（`flash` / `plus` / `pro` / `ultra`） | 内置 `DEFAULT_TIER_BY_MODEL`（不设 options 也生效） |
| `feedbackAck` | `reject` 时用 HTTP 拒绝回执；默认由 `group/flash` 出一句确认 | `ack` |

Auto 组拆分或成员变化后，需要更新内置 `DEFAULT_TIER_BY_MODEL`。仓库里的 `scripts/sync-tier-map.py` 会自动比较本机 Magpie 路由组与 `model-name.middleware.js` 里的内置映射，并更新该文件（同步镜像到 `package.json`、`options.example.json`）、提交、推送：

```bash
# macOS / Linux
python3 scripts/sync-tier-map.py --dry-run   # 只查看差异
python3 scripts/sync-tier-map.py             # 有差异时更新并推送

# Windows
python scripts/sync-tier-map.py --dry-run
python scripts/sync-tier-map.py
```

## 反馈记录与每日归集

中间件只 `console.log` 结构化行到 Magpie 的 `app.log`，不写文件。反馈记录与每日归集脚本放在 Magpie Library 的一个技能目录里（随 Library 同步）：

- `data/library/skills/auto-router-feedback/records/<hostname>.jsonl`
- `data/library/skills/auto-router-feedback/feedback.py`

每日由 Orca 自动化 `Auto 路由反馈归集`（Bot-BCI，每天 09:00 Asia/Shanghai）运行。
