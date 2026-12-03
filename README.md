# Roche 小红书链接解析插件

## 安装（只填一个链接）

```txt
https://raw.githubusercontent.com/idikale163-source/roche-xhs-parser/main/manifest.json
```

Roche → 插件管理 → 粘贴上面的链接 → 确认安装。

## 文件

```txt
roche-xhs-parser/
  manifest.json   # 清单，entry 指向下面的插件 JS
  xhs-parser.js   # 插件本体
  README.md
```

## 配置

打开 Roche 桌面「小红书解析」App → 接口设置：

- Worker 模式（推荐）：填 Cloudflare Worker 的 `/mcp` 地址，Key 放 Worker Secret。
- 直连模式：填解析 API Key + 视觉模型 API（OpenAI 兼容）。CORS 报错时填代理前缀。

## 用法

- 聊天输入框 `+` → 「小红书解析」→ 粘贴链接发卡片。
- 直接发小红书链接，插件会自动解析并注入上下文给 AI。

## 数据

配置、历史、文字缓存存于 `roche.storage`；不写入 Roche 主记忆。卸载插件会清掉这些私有数据。
