# 变更日志 / Changelog

记录 **Tidekeep** 各版本的关键变更。

---

## [0.2.1] - 2026-12

### 适配与新增 / Compatibility & Added
- **DSH `0.4.0-rc.2` (`29eacede`) 核心运行时全量适配**：
  - `dsh-auto-recall`（`conversation-rules.js`）与 `dsh-memory-panel`（`reverse-rpc.js`）同步补齐 14 项 `0.4.0+` 新增尾随非对话 `role: 'user'` 上下文源过滤（`latest-reminder`、`session-reference`、`plugin-reference`、`action-cards`、`todo-reminder`、`tool-goal`、`tool-jobs`、`cua-*`、`hooks-*`、`timeline-priority`、`dsh-session-title-llm`），并在 `reverse-rpc.js` 增加 `tool-jobs` 空闲唤醒路由守卫。
  - `dsh-continuity` 新增 `agentService`（经 `agentPresets.serviceFor` 穿透 Web/Desktop preset 隔离访问 `compaction` 与 `toolResultPruner`）、`thresholds.js` `v4Policy` 压力预算公式区分（不扣 `reservedCompletionTokens`、默认 `0.90 / 32_768`，避免影响 `0.3.0-rc.4/5`）以及 `checkpoint.js:requestFinish` 的 `max-tokens` 溢出恢复路径。
  - `dsh-memory-panel`（`reverse-rpc.js`）优先调用公开 `llm.listProviders()`（回退 `llm.adapters`），并补齐 `LlmError` 大写/拒答错误码（`CONTENT_REFUSED`、`HTTP_429`、认证/路由缺失码）与嵌套 `failure` 载荷解析。
  - 核验与默认挂载的 `@deepseek-ai/dsh-session-search-sqlite` 及实验性 `@deepseek-ai/dsh-tool-session-query` 零工具名/服务名/索引冲突共存，并在文档明确宿主会话日志及 `session-search-sqlite` 派生索引位于本地 `mem_v2.sqlite` 遗忘作用域之外。
- **DSH `0.4.1-alpha.1` (`feb0b027`) 运行时适配**：
  - `dsh-continuity`（`journal.js` / `compaction.js`）新增 `COMPACTION_INSTRUCTION_V041` 双版本压缩指令匹配，兼容上游精简版压缩指令。
  - `dsh-auto-recall`（`active-tool.js` / `adoption.js`）与 `dsh-continuity`（`privacy.js:filterDerived`）适配默认 `ptc`（`run_code` 沙箱）模式下 `dsh_memory_search` 的 `rootCallId` / `tool/ptc-dispatch` 主动召回采纳确认、历史过期擦除与压缩隐私剥离。

### 加固与修复 / Hardening & Fixes
- **PTC 主动召回反误擦加固**：`adoption.js` 使用 `WeakMap` + 128 会话有界 LRU `Map`（单会话上限 2,048 条）与 `session/disposed` 清理追踪 PTC 根调用；新增 `ptcDispatchHasMemory` 过滤报错与空命中状态避免误擦未加载记忆的 `run_code` 输出，同时对截断/不可解析 spill 载荷维持 fail-closed。
- **超窗重试 Fail-Closed 与跨轮遗忘防复活加固**：`dsh-continuity/src/continuity/privacy.js` 实现严格字面 `OMISSION_NOTE` 前缀唯一匹配与未核验 fail-closed（`{ neutral: true }`），并在 `groupTurns` 增加 `forgetFloor` 跨轮守卫，阻断 `seq < floor` 的非系统关联事件借跨轮分组复活。
- **Windows CI 共享虚拟机耗时阈值容错修复**：为 `plugins/dsh-continuity/test/{layers,worker}.test.mjs` 中紧缩墙钟断言增加 `CI` 环境 `3×` 阈值倍率，消除共享虚拟机调度抖动引发的偶发超时误报。
- **文档与版本同步**：同步更新 `README.md` 兼容矩阵、`docs/ARCHITECTURE.md` DSH 适配层说明，并将 `package.json` 版本号升至 `0.2.1`。
- **仓库与品牌更名**：项目及仓库更名为 **Tidekeep**（原 `dsh-local-memory`），三个 Cordis 插件包名（`dsh-memory-panel`、`dsh-auto-recall`、`dsh-continuity`）保持不变以兼容现有配置。

---

## [0.2.0] - 2026-12

### 新增 / Added
- **DSH `0.4.0-alpha.1` (`e018ed8b`) 核心运行时适配与 `0.3.0-rc.2`–`0.3.0-rc.5` 全量核验**：
  - `dsh-memory-panel` HTTP 鉴权双键兼容（`connection:authentication` + `connection.authentication`，支持 LIFO 释放）与相对路径 SSE 订阅（`dsh-mem/events`）。
  - `dsh_memory_search` 与 `continuity_manage` 工具声明 `host: 'independent'`，适配远程 SSH / exec-host 环境，且与实验性 `@deepseek-ai/dsh-tool-session-query` 零工具名冲突可共存。
  - `dsh-auto-recall` 补齐 `'tool-calls'` / `'tool_calls'` 工具流式采纳终态确认与 `assistant/message` `event.time` 优先兼容。
  - `dsh-continuity` 增加 `agent/request-error` + `agent/request-finish` 双监听，并在 `journal.js` 中新增 `<recent-messages>` 顺序词法剥离与新版 `CHECKPOINT_PREAMBLE` 识别。
- **索引感知 `retrieval_health` 与 Embedding 模型签名漂移检测**：
  - `worker_v2.py` 在 `health.status` 中联动 `inspect_index_health`，显式暴露 `dirty_fts`、`vectors_ready`、`index_missing_tables`、`model_sig_mismatch` 并在异常时驱动面板降级横幅。
  - `retrieval_index.py` 将 `Qwen3-Embedding-0.6B.gguf` 的 SHA-256 持久化写入 `meta.embed_model_sig`，支持运行时与 `doctor.py` 离线检测模型替换导致的向量空间漂移。
- **跨层脱敏 Trace 与日志自动轮转**：
  - 全链路透传不透明 `requestId` / `turnId`（`dsh-auto-recall` → `worker_v2.py` → `auto-recall.jsonl` → `InjectTab` → `doctor.py --request-id`）。
  - `auto-recall.jsonl` 新增 `5 MiB` / 最多 `3` 份顺序轮转、POSIX `0o600` 权限、嵌套对象凭据递归脱敏，以及 `noTrace` / `privateMode` 零落盘保障。
- **数据安全与防复活护栏**：
  - `migrations/index.py` + `sqlite_migrations_py.py` 物理迁移前自动通过 `VACUUM main INTO` 落盘 `.vN.bak` 一致性快照。
  - `forgetting.py` 定向级联永久删除收尾即时执行 `PRAGMA wal_checkpoint(TRUNCATE)`，面板删除改为仅返回匿名计数回执。
  - `scripts/backup-restore.py` 新增 **`forgetEpoch` 防删后复活护栏**（默认拒绝将更早 `forgetEpoch` 的归档恢复到更高 `forgetEpoch` 的目标库，需显式 `--allow-forget-rollback` 才允许覆写）、恢复前 `.pre-restore.<timestamp>.bak` 自动回滚点及恢复后 `governance_audit` + 索引核验。
- **本地运维工具链补全**：
  - `scripts/setup-models.py` 支持 `--download-all` / `--download-embed` / `--download-llama` / `--llama-tag` / `--hf-mirror`（严格 HTTPS）/ `--dry-run`、压缩包安全校验、自动清理 `.cache/`，并新增独立依赖清单 `requirements-setup.txt`。
  - `scripts/doctor.py` 覆盖 8 组跨语言契约哈希核验、SQLite `?mode=ro` 墓碑复活与索引签名漂移抽查及脱敏 trace 查看器。

### 变更与文档 / Changed & Docs
- 重写 `README.md` 为中文优先 + 顶栏 English Summary 的精简速查首页，明确“标准 DSH 记忆插件即插即用替代”与“重度一体化框架底层底座”双定位。
- 新建 `docs/BENCHMARKS.md` 承接完整 RTX 5080 实测数据、合成 200 条与 LoCoMo-10 v3 全类分解及复现命令。
- 全面更新 `docs/MODELS.md`、`docs/ARCHITECTURE.md`（中文优先 + 双语小标题）与 `examples/cordis.patch.example.yml`。

---

## [0.1.0] - 2026-12

### 初始发布与 Phase 1 / Phase 2A / Phase 2B 基线
- 发布三大解耦 Cordis 插件（`dsh-memory-panel`、`dsh-auto-recall`、`dsh-continuity`）与独立 SQLite WAL + 双 0.6B Python Worker（`runtime/sandbox_v2/worker_v2.py`）。
- 完成 `retrieval*.py` / `c1*.py` 扁平无环模块化重构，交付 2 行裁剪 `lm_head` + 块对角打包 SDPA 重排服务（`runtime/reranker_service.py`）、单次 GEMM 代数 PRF/残差/扩散、双语 facet 投影、DF 门控桥接探测、零 DDL 双时态锚定（`bitemporal.py`）、`16→32` Pass-2 扩展、双机制保形 `rr_margin` 弃权与 `{actor, offset}` 主动分页。
- 交付 7 轮双轨写窗、反幻觉写入核验、实时 0.6B 向量自动合并与单槽取代、热层 CAS 与回滚、定向级联永久遗忘、证据锚定式压缩手帐 Loom 与 KV-Cache 空闲裁剪。
- 锁定 RTX 5080 全量基准（合成 200 条全链路 FPR `0.00%` / `auto` R@3 `100.0%`、LoCoMo-10 v3 `L0` R@8 `75.83%` / Cat 5 弃权 `55.83%`、治理 30/30、写链路 5/5）及 Python / JS / 3 插件真实进程 E2E 测试套件。
