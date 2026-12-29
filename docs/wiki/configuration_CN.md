# 插件配置

[English](./configuration.md) | 简体中文

Web profile 配置文件：`~/.dsh/profiles/web/cordis.patch.yml`。使用其他 profile 时替换 `web`。

在已有 Qoder 插件条目的 `config` 中按需配置，保留其他字段：

```yaml
- id: provider-qoder
  name: dsh-provider-qoder
  config:
    showModelRates: true
    modelTransport: legacy
    requestCompression: true
    requestCompressionMinChars: 4096
    requestCompressionLevel: 1
    modelQueueMaxWaitMs: 3600000
    responseHeaderTimeoutMs: 60000
    streamIdleTimeoutMs: 300000
    preserveThinking: true
    replaceSystemPrompt: true
    includeEnterpriseByok: false
```

以下选项仅通过 YAML 配置，设置页面不提供编辑入口。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `showModelRates` | `true` | 在会话模型下拉列表中显示计费倍率和促销标签。设为 `false` 可隐藏。需要 DSH `0.2.1-alpha.5` 或更高版本。 |
| `modelTransport` | `legacy` | 模型传输渠道，支持 `legacy` 和 `http` |
| `requestCompression` | `true` | 设置为 `false` 关闭 Zstd 请求体压缩 |
| `requestCompressionMinChars` | `4096` | 触发压缩尝试的请求体字符数阈值 |
| `requestCompressionLevel` | `1` | Zstd 压缩等级，`1` 到 `22` 的整数 |
| `modelQueueMaxWaitMs` | `3600000`（60 分钟） | 单次逻辑模型调用的累计排队上限，多次排队共用，不包含正常生成耗时 |
| `responseHeaderTimeoutMs` | `60000`（1 分钟） | 等待模型请求 HTTP 响应头的时限 |
| `streamIdleTimeoutMs` | `300000`（5 分钟） | SSE 数据空闲超时时间 |
| `preserveThinking` | `true` | 请求是否携带历史推理内容 |
| `replaceSystemPrompt` | `true` |  替换dsh默认提示词。 |
| `includeEnterpriseByok` | `false` | 在 Qoder 模型目录中包含企业专属 BYOK（`byok_enterprise`）模型。开启后需在 **设置 → Qoder** 中手动刷新模型，才能将新发现的模型加入已保存目录 |

- 时间单位均为毫秒，要求正整数；排队上限最大为 `2147483647`。`0` 不表示无限等待。

## 模型传输渠道

`modelTransport` 支持 `legacy` 和 `http`：

- `legacy`（默认）：通过 COSY 渠道发送模型请求。
- `http`（试验功能）：通过`/v1/chat/completions`（openAI风格）接口发送模型请求。

例如，选择 HTTP 渠道并关闭压缩时，在已有插件条目中设置：

```yaml
  config:
    modelTransport: http
    requestCompression: false
```

## 请求体压缩

`requestCompression` 为布尔值，默认 `true`，对两种模型渠道均有效。在 YAML 中设置为
`false` 可关闭 Zstd 请求体压缩。渠道选择与压缩开关可以独立配置。

开启后，满足条件且字符数达到 `requestCompressionMinChars` 的请求体会尝试压缩，
压缩等级由 `requestCompressionLevel` 指定。
