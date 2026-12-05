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

查看 `node dist/cli.js --help` 可获得命令用法。输入与输出均采用 UTF-8。照 `fixtures/river-04.json` 的结构提供剧本、单一语言字幕轨、发行配置和可选的人工锚点。时间范围使用毫秒，始点包含在区间内，终点属于下一段。轨道的 `timeOffset` 会作用到全部字幕。人工锚点以剧本台词标识和 SRT 编号配对，矫正后的时间仍须落在配置的偏差以内。发行配置的 `alignmentBand`（默认 200，取对齐代价单位）限定“近似最优”的范围：与最优路径代价之差不超过该值的合法对齐都会被枚举为候选。

## 对齐分歧与归属确认

连续独白中相邻台词时长接近、译文又把停顿挪位时，单条最优对齐无法表达同样合理的其他归属。系统据此维护：

- **候选对齐（options）**：枚举最优路径加 `alignmentBand` 带内的全部合法、保序对齐（大窗口退化为单条最优并在 `truncated` 标记）。每个候选带代价、质量和该归属下的问题清单。
- **问题支撑度（support）**：在所有候选下都成立的问题标记为 `stable`（硬性错误，尽早呈现）；只在某些候选下成立的标记为 `conditional`，并挂到对应的**对齐分歧（disputes）**区域，说明该缺译或术语错误依赖哪一种对应。
- **归属确认（confirm / unconfirm）**：编辑确认某条台词与某条字幕的配对。确认是软性选择，只在近似最优候选中筛选，不改动时间窗；不被任何候选支持的配对会被拒绝（`confirm_unsupported`）。确认后周边仍须保持合法时间顺序，无法与既有确认同时成立的配对标记为 `conflicting`，受影响的提示随候选收窄一并更新。
- **跨稿沿用**：确认随材料替换保留并重新校验。供应商调整停顿或相邻字幕后，原配对若不再落在任何合理对齐中，会标记为 `stale`，而不是用上一稿的决定压掉新问题；`compare` 会报告每条确认是否仍然适用。
- **放行门槛**：未解决的对齐分歧与未处理问题一样阻断 `deliver`。分歧解决（候选收窄为确认后的唯一归属）后，区域以 `resolved` 保留备查；在所有候选下都相同的硬性错误不依赖分歧，始终计入 `stats.stableBlockers`。开放分歧下的条件性问题不能先行 `waive`（`finding_disputed`）。

## 编辑与发行

- `inspect` 计算对齐、问题和数量，无须创建工作区。场景或角色变更会切断多句共用字幕的配对。场景术语优先于用词相同的全局术语。
- `apply` 接收 `request`、`expected`、`operation` 三项。首次使用 `expected: null`，后续用命令返回的 `generation`。原样重提同一请求会得到原回执。工作区应位于支持硬链接和原子重命名的本地 Linux 文件系统。
- 传入 `{ "kind": "replace", "data": … }` 导入一份输入文件结构的材料。材料改变后建立新版本并重新开始审核。用 `compare` 比对两个版本。
- `worklist` 列出审核问题，支持按场景、字幕、问题代码、级别和处理状态筛选，可用 `offset`、`limit` 翻页。 `timeline` 可看字幕落在哪些台词上。 `suggest` 会在适用时给普通文本提供断行建议。
- 传入 `{ "kind": "decide", "decision": … }` 保存人工决定。决定含问题 ID `finding`、`outcome`（`waive` 或 `reopen`）、`reviewer` 和 `reason`。硬性阻断需要修订材料。
- `disputes` 查看候选对齐、问题支撑度、分歧区域及其状态（`open`/`resolved`/`conflicting`），以及确认在当前材料下的状态。传入 `{ "kind": "confirm", "confirmation": { "anchor": { "utterance", "cue" }, "reviewer", "reason" } }` 确认归属，`{ "kind": "unconfirm", "utterance", "cue" }` 撤销。`worklist` 的每条问题带 `support`、`dispute` 与 `disputeStatus`，并汇总 `disputes`、`stableBlockers`、`openDisputes`。
- 传入 `{ "kind": "deliver", "format": "vtt" }` 签发已完成审核的版本。仍有开放对齐分歧时会被拒绝。使用返回的 `delivery` 标识执行 `export`。后续修改不会覆盖历史签发物。接收方使用 `verify` 检查文件和清单（含未解决分歧校验），也可以提供从独立可信渠道拿到的清单 SHA-256。
