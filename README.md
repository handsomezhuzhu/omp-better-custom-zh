# better-custom-zh

Oh My Pi（omp）的中文自定义模型渠道向导。基于
[ratatulieoi/better-custom](https://github.com/ratatulieoi/better-custom)
（MIT）修改，保留原有能力，重做了中文文案与 Tern 原生界面适配。

## 它解决什么

omp 没有通用的「填 baseUrl + Key 新建渠道」交互界面。这个扩展补上：

```text
/better-custom
```

- 添加渠道：协议 → 接口地址 → 渠道 ID → Key 来源 → 探测/手填模型 → 确认保存
- 编辑渠道：重新探测模型、批量设置上下文、逐个编辑模型、重命名、删除
- 删除渠道：选择后确认，直接改 `models.yml`

## 中文版改了什么

- 所有菜单、输入框、确认框、错误提示改为中文。
- 使用 Tern 原生选择器：`ctx.ui.select`（图标 + 描述 + 搜索）和
  `ctx.ui.askDialog`（多选模型）。不再手绘 `render(width)` 文本行，
  因此 Tern 会用自己的主题、间距、窄屏布局和键盘导航来画。
- 图标：`server` / `plus` / `pen` / `trash` / `key` / `sparkle` /
  `eye` / `layers` / `hash` / `code`，终端没有对应图标时自动省略。
- 支持逐步回退：每个选择菜单底部都有「← 返回上一步」，输入框按 `Esc`
  返回上一步；已填内容会保留，方便修改后继续。
- 手动输入模型时，`Esc` 会逐个移除最后添加的模型，移除完后再按一次
  返回模型列表；确认页取消也会回到模型选择。
- 编辑/删除渠道列表可返回主菜单；编辑模型列表可返回渠道菜单；
  `baseUrl` / 请求头两步输入也能互相回退。
- 模型多选优先用 Tern 的勾选对话框；宿主不支持时退回原生 checkbox 选择循环。
- Key 来源改为四种：
  1. 直接保存（明文写 `models.yml`）
  2. 环境变量（写 `$VAR`，不落明文）
  3. 命令读取（写 `!cmd`，运行时执行）
  4. 无密钥（本地/免鉴权，写入占位符）
- 保存前显示摘要：渠道 ID、协议、地址、Key 来源、模型数量、写入路径，
  并明确提示 YAML 会被重写、注释可能丢失。
- 新模型默认：文本 + 图片，思考强度上限 `xhigh`，可在「编辑渠道 → 逐个编辑模型」里改。

## 安装

一键从 GitHub 安装：

```bash
omp plugin install github:handsomezhuzhu/omp-better-custom-zh
```

安装后重启 omp（新扩展模块不会靠 `/reload` 热加载），然后输入：

```text
/better-custom
```

也可以用 `omp install` 短命令，或指定分支/标签：

```bash
omp install github:handsomezhuzhu/omp-better-custom-zh
omp plugin install 'github:handsomezhuzhu/omp-better-custom-zh#main'
```

## 更新

从 GitHub 安装的用户，按插件名升级：

```bash
omp plugin upgrade better-custom-zh
```

或直接重新安装同一来源：

```bash
omp plugin install github:handsomezhuzhu/omp-better-custom-zh
```

升级后**重启 omp**。扩展代码、hooks、自定义工具不会靠 `/reload-plugins` 热更新；只有 skills / slash commands / subagents / MCP 才走 `/reload-plugins`。

检查版本：

```bash
omp plugin list
# 应显示 better-custom-zh@0.2.0 或更新版本
```

如果升级后仍是旧版本，强制重装：

```bash
omp plugin uninstall better-custom-zh
omp plugin install github:handsomezhuzhu/omp-better-custom-zh
```

本地 `link` 的用户不需要升级命令，直接改仓库后重启 omp。

本地开发用 `link`，改完重启 omp 即生效：

```bash
omp plugin link E:/omp-better-custom-zh
```

或复制到用户扩展目录：

```bash
# Windows
xcopy /E /I E:\omp-better-custom-zh "%USERPROFILE%\.omp\agent\extensions\better-custom-zh"
```

## 使用顺序

### 添加渠道

1. 选择协议：OpenAI 兼容 / Anthropic 兼容 / Ollama 兼容
2. 填接口地址（OpenAI 协议通常要带 `/v1`）
3. 填渠道 ID（留空会按域名生成建议值）
4. 选择 Key 来源并填值
5. 选择「自动探测 /models」或「手动输入」
6. 多选要加入的模型
7. 确认摘要后保存

保存后打开 `/model` 即可看到 `渠道ID/模型ID`。

### 编辑渠道

- 重新探测新模型
- 批量设置上下文窗口
- 逐个编辑模型：思考强度、视觉、上下文、最大输出、请求头 / 端点覆盖、删除
- 重命名渠道
- 手动添加模型

## 配置位置

沿用 omp 的模型配置：

```text
~/.omp/agent/models.yml
```

已有 `models.yaml` / `models.json` 会保持原格式。YAML 保存会重写文件，
**不保留注释**；改前建议备份。

## 已知限制

- 自动探测依赖 `GET {baseUrl}/models` 返回 OpenAI 风格
  `{ "data": [ { "id": "..." } ] }`；Anthropic 风格端点请手动输入模型。
- 未知模型回退到 omp 默认上下文（通常 128k）。
- 这是本地分支，未发布 npm；升级上游后需要手动合并。
- 第三方扩展，会读写 `models.yml` 并处理 Key，请自行审阅源码。

## 上游与许可

- 上游：[ratatulieoi/better-custom](https://github.com/ratatulieoi/better-custom)
- 更上游：[real-wudaoshi/better-custom](https://github.com/real-wudaoshi/better-custom)
- 许可：MIT，见 `LICENSE`
