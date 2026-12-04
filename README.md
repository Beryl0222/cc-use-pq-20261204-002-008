# 字幕校审台

供短剧译制编辑整理单集、单目标语种的字幕。导入带时间的剧本、SRT 和市场规格后，可以检查台词覆盖、译名和字幕可读性，保存审核决定，并以随附清单的 SRT 或 WebVTT 交付。

## 运行

需要 Node.js 22。依赖版本由锁文件固定。

```sh
npm ci
npm run build
npm test
npm run acceptance
```

`npm run acceptance` 使用本地合成剧本，实际导入待修改的字幕、核对修订和放行、导出交付并在接收端复核。

查看 `node dist/cli.js --help` 可获得命令用法。输入与输出均采用 UTF-8。照 `fixtures/river-04.json` 的结构提供剧本、单一语言字幕轨、发行配置和可选的人工锚点。时间范围使用毫秒，始点包含在区间内，终点属于下一段。轨道的 `timeOffset` 会作用到全部字幕。人工锚点以剧本台词标识和 SRT 编号配对，矫正后的时间仍须落在配置的偏差以内。

## 编辑与发行

- `inspect` 计算对齐、问题和数量，无须创建工作区。场景或角色变更会切断多句共用字幕的配对。场景术语优先于用词相同的全局术语。
- `apply` 接收 `request`、`expected`、`operation` 三项。首次使用 `expected: null`，后续用命令返回的 `generation`。原样重提同一请求会得到原回执。工作区应位于支持硬链接和原子重命名的本地 Linux 文件系统。
- 传入 `{ "kind": "replace", "data": … }` 导入一份输入文件结构的材料。材料改变后建立新版本并重新开始审核。用 `compare` 比对两个版本。
- `worklist` 列出审核问题，支持按场景、字幕、问题代码、级别和处理状态筛选，可用 `offset`、`limit` 翻页。 `timeline` 可看字幕落在哪些台词上。 `suggest` 会在适用时给普通文本提供断行建议。
- 传入 `{ "kind": "decide", "decision": … }` 保存人工决定。决定含问题 ID `finding`、`outcome`（`waive` 或 `reopen`）、`reviewer` 和 `reason`。硬性阻断需要修订材料。
- 传入 `{ "kind": "deliver", "format": "vtt" }` 签发已完成审核的版本。使用返回的 `delivery` 标识执行 `export`。后续修改不会覆盖历史签发物。接收方使用 `verify` 检查文件和清单，也可以提供从独立可信渠道拿到的清单 SHA-256。
