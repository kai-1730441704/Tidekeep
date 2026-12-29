# 系统架构 / Architecture (`dsh-local-memory`)

`dsh-local-memory` 是面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) 的本地优先长期记忆与上下文连续性底座，兼顾日常陪伴对话与工程工作流。套件由三个可独立或协同挂载的 Cordis 插件（`dsh-memory-panel`、`dsh-auto-recall`、`dsh-continuity`）和一个独立的 Python SQLite WAL + 双 0.6B NDJSON JSON-RPC 2.0 Worker（`runtime/sandbox_v2/worker_v2.py`）组成。

上层应用既可直接将其作为标准 DSH 记忆套件即插即用，重度一体化框架（如含私有社交/好感总线的多角色或 QQ 集成插件）也可通过 `dshMemoryWorker` / `dshAutoRecall` Cordis 服务或 stdio JSON-RPC 复用底层存储、混合检索、去重提纯、级联遗忘与压缩治理能力。

---

## 1. 总体拓扑 / High-Level Topology

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ DSH Host (Node.js / Cordis · 0.3.x / 0.4.0-rc.2 / 0.4.1-alpha.1 compat)      │
│                                                                              │
│  ┌─────────────────────────┐  ┌──────────────────────────┐  ┌──────────────┐ │
│  │ plugins/dsh-auto-recall │  │ plugins/dsh-continuity   │  │ dsh-memory-  │ │
│  │ • pre-step 意图与规划   │  │ • 压缩手帐 Loom (§ops)   │  │ panel        │ │
│  │ • dsh_memory_search     │◄─┼─• KV-Cache 空闲裁剪      │◄─┼─• Worker 托管│ │
│  │ • 流式采纳 + 脱敏 Trace │  │ • 恢复胶囊与 4h 工作折页 │  │ • HTTP + SSE │ │
│  │ • Qwen3 BPE 证据分级    │  │ • 遗忘纪元摘要遮罩       │  │ • React 面板 │ │
│  └─────────────────────────┘  └────────────┬─────────────┘  └──────┬───────┘ │
└────────────────────────────────────────────┼───────────────────────┼─────────┘
                                             │  NDJSON JSON-RPC 2.0 (stdio)
                                             ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ Python Worker (runtime/sandbox_v2/worker_v2.py)                              │
│                                                                              │
│  • SQLite WAL (mem_v2.sqlite, application_id=0x44534D00, user_version=4/v5)  │
│  • 迁前自动快照 (.vN.bak) + 同事务 ShadowConnection 双 FTS5 + Float32 缓存   │
│  • 热层 Markdown (USER.md 8 KiB / MEMORY.md 17 KiB) + CAS + 精确回滚         │
│  • 写链路：7 轮双轨窗口 + 反幻觉核验 + 0.6B 向量自动合并/单槽取代            │
│  • C1 双路检索 + Phase 2B 零云端扩展 + 索引感知 retrieval_health             │
│  • 连续性 RPC：pre_compact_flush / sync_snapshot / fetch_enrichment          │
│  • 双曲遗忘衰减 + 冷归档 + 24h 争议隔离                                      │
│  • 定向级联永久擦除 + SHA-256 墓碑 + 即时 WAL TRUNCATE checkpoint            │
│  • ModelSupervisor (Win64 Job Object / POSIX PG + NVML 迟滞)                 │
└──────────────────┬───────────────────────────────────────┬───────────────────┘
                   │ Loopback HTTP + Bearer                │ Loopback HTTP + Bearer
                   ▼                                       ▼
     ┌───────────────────────────┐           ┌────────────────────────────────┐
     │ llama-server (CUDA)       │           │ reranker_service.py (PyTorch)  │
     │ Qwen3-Embedding-0.6B      │           │ Qwen3-Reranker-0.6B (bf16)     │
     │ Q8_0 GGUF · 1024-dim      │           │ 2-row lm_head + Packed SDPA    │
     └───────────────────────────┘           └────────────────────────────────┘
```

---

## 2. 核心子系统 / Core Subsystems

### 2.1 存储层、迁前自动快照、影子 FTS 与热层治理 (`migrations/`, `schema.py`, `hot.py`, `core/governance.py`)

- **单文件 SQLite WAL 存储**：强制 `PRAGMA synchronous=FULL`、`PRAGMA foreign_keys=ON`、`PRAGMA application_id=0x44534D00`、`PRAGMA user_version=4` 与 `meta.schema_version='5'`。
- **迁前自动快照（`migrations/index.py` + `_contracts/sqlite_migrations_py.py`）**：
  - `_prepare` 在可写打开文件库且检测到 `application_id == 0` 或 `user_version < target` 需要迁移时，自动注入 `db_path`。
  - `prepare_schema` 在任何物理变更开始前，先执行 `VACUUM main INTO '<db_path>.v<version>.bak'`（若已存在则自动附加 `.1`/`.2` 递增后缀）落盘一份一致性完整快照，再在单个 `BEGIN IMMEDIATE` 事务中线性回放迁移步骤，收尾校验 `foreign_key_check`、必选表/列清单与 `migration_cookie`。
- **同事务影子提交钩子（`ShadowConnection`）**：脏 FTS5 标记（`cfts_dirty`）在提交事务内部直接刷入 `clean_fts`，实现写入与全文索引零异步漂移。
- **热层 Markdown 治理（`USER.md` 8 KiB / `MEMORY.md` 17 KiB）**：所有修改经由 `hot.propose` → `hot.apply` 完成 SHA-256 乐观锁（CAS）、unified diff 预览、崩溃恢复意图（`hot_write_intents`）、移除纠错规则二次确认（`correction_requires_confirm`）与字节级 `oplog.rollback`。

### 2.2 写链路前置治噪与提纯 (`windows.py`, `cloud_schema.py`, `dynamics_engine.py`)

1. **双轨快慢窗**：普通对话暂存至 `memory_windows` 并按 7 轮批量入队提纯（`window_distill`，实测减少 **85.7%** 云端调用）；用户显式立下的硬规则绕过批窗，在 **126.4 ms** 内同步落盘 `L_pinned`。
2. **确定性反幻觉核验**：所有写入候选均通过 Pydantic 契约与 `cloud_schema.grounded` 校验，在落库前拒绝否定反转、第三人称偏好/转述、悬空指代、虚构角色扮演与凭据（`credentials.json`）；玩笑自动降级至 `T0_1d`，一次性临时请求封顶 `T1_7d`。
3. **实时 0.6B 向量去重与单槽取代（`merge_long_neighbors`）**：在写 RPC 关键路径之外，本地 `Qwen3-Embedding-0.6B` 向量同步完成后，对同主题高相似邻居（`>= 0.86`）自动执行近重复合并（`long_near_duplicate`，实测余弦 `0.9625`）与单槽冲突取代（`single_slot_conflict`，实测余弦 `0.9925`），自动退役旧 `L_long` 并写入 `supersession_links`，查旧词也能命中最新有效后继。
4. **层级配额与冷归档**：`T0_1d` 强制 `25/日` 准入配额；过期记忆清扫进入 `cold_archive` + `cold_fts`，支持限期检索并在确认命中后重新唤醒。

### 2.3 C1 双路检索、索引感知降级与跨层脱敏 Trace (`runtime/sandbox_v2/`, `plugins/dsh-auto-recall/`)

**扁平无环检索模块结构（`runtime/sandbox_v2/`）**：
- `retrieval.py`：顶层编排门面，无循环依赖。
- `retrieval_index.py`：同事务 `ShadowConnection` `clean_fts`、常驻 Float32 `ram_block`（`RAW` / `CTX`）、`inspect_index_health` 与 `embed_model_sig` 签名漂移检查。
- `retrieval_exposure.py`：可见性过滤、说话人提取与 `L2`/`L3` `degraded_admit` 降级准入规则。
- `retrieval_models.py`：环回 embedding / reranker 适配器、向量打分与进程内预热缓存。
- `retrieval_candidates.py`：多路候选召回融合、`turn_next` 短回复邻接、碎片拼接与输出塑形。
- `retrieval_expand.py`：单次 GEMM 代数 PRF（含硬冲突说话人排斥 `HARD_ACTOR_CONFLICTS`）/阻尼正交残差/1 跳扩散、双 0.6B 非对称双语 facet 投影（`D_F = raw_mat @ F_d.T`, `P_intent`）与 DF 门控单跳桥接实体 `clean_fts` 探测。
- `c1.py` / `c1_query.py` / `c1_passage.py` / `c1_select.py` / `c1_gate.py`：双路重排调度、零 I/O 意图指令路由（`strict_attr` / `partial_fact` / `clue`）、`dense_span` 与 `[Photo: ...]` 尾部保护、零 DDL 双时态锚定（`bitemporal.py`）、`16→32` Pass-2 扩展与 `HotPath` Pass-1 延迟隔离、自适应 `3→8` 子模覆盖 + Float32 MMR 选排、双机制保形 `rr_margin` 弃权与 `rr_evidence.premise_flags`、主动 `{source, section, actor, offset}` 过滤分页与过滤零命中 `drop_filter` 提示。

**`v0.2.0` 索引感知 `retrieval_health` 降级机制（`worker_v2.py`, `retrieval_index.py`, `Toolbar.tsx`）**：
- `worker_v2.py:handle_health_status` 同时汇总 `local_models` 与 `inspect_index_health(conn, expected_model_sig=...)`，输出紧凑的只读 `retrieval_health` 载荷：
  `level`、`degraded`、`reason`、`index_reason`、`configured`、`embed_status`、`reranker_status`、`last_level`、`last_fallback`、`last_ts`、`dirty_fts`、`vectors_ready`、`index_missing_tables`、`model_sig_mismatch`。
- 降级判定覆盖两类原因：
  1. **模型与延迟阶梯（`L0 → L1 → L2 → L3`）**：`l3_lockout`、`gpu_disabled`、模型报错/超时、`hot_path_l1`（Pass-1 EWMA `> 220 ms` 收紧预算并跳过 Pass-2）、`hot_path_l2`、`hot_path_l3`。
  2. **索引完整性与模型签名漂移**：即使本地模型已就绪，只要检测到 `index_missing_tables`（缺表）、`model_sig_mismatch`（GGUF SHA-256 与库内 `meta.embed_model_sig` 不一致）、`dirty_fts`（未刷盘脏全文）、`index_not_ready`（`clean_fts` 未就绪）或 `vectors_not_ready`（已配置模型且非 `L3` 且存在待同步向量），即刻标记 `degraded: true` 并在面板展示琥珀色胶囊与 `.mem-degraded-bar` 横幅（`L0` 索引异常显示 `索引异常 (L0)` 与 `检索索引异常（L0）：...`，`L1–L3` 显示 `降级 L1/L2/L3`）；而有意未配置模型的 CPU `L3`（`models_unconfigured`）显示平静 `就绪 (L3)`。

**跨层 `requestId`/`turnId` 脱敏 Trace 与日志轮转（`dsh-auto-recall/lib/trace.js`, `worker_v2.py`, `InjectTab.tsx`, `scripts/doctor.py`）**：
- 全链路关联：`dsh-auto-recall` 生成不透明 `requestId`（`<= 64` 字符，经凭据校验）与 `turnId`，传入 `worker_v2.py` (`recall.query`) 并在响应原样回显，同步写入 `auto-recall.jsonl` 与面板 `InjectTab`（常驻展示 `L0–L3` 徽标；调试模式下展示 `req:<8>`、降级原因与 `rejectedReasons`），支持 `scripts/doctor.py --trace-log ... --request-id <id>` 精准串查。
- 深度脱敏与轮转：`trace.js` 写入前对嵌套数组/对象键值递归执行凭据清理（包括 `password`、`api_key`、`secret`、`Bearer ...` 等分拆键值），先序列化快照再入串行队列，避免后续对象变更污染落盘记录；日志文件达到 **`5 MiB`** 时顺序轮转保留最多 **`3`** 份历史（`.1` / `.2` / `.3`），POSIX 强制 `0o600` 权限。
- 隐私隔离：`noTrace` / `privateMode` / `private_keyword` 下严格 fail-closed：内存中仅留结构化字段（`private_keyword` 跳过不附 `turnId`），不写入磁盘；且每次遗忘事件会立即清空 Worker 内的 `_last_retrieval`。

### 2.4 证据锚定式上下文压缩连续性与 KV-Cache 裁剪 (`plugins/dsh-continuity/`)

- **独立本地 SQLite WAL 存储**（`application_id = 0x44534300`，独立迁移链），私密/无痕期间延迟零写入，仅在公开边界落盘。
- **压前刷写、恢复胶囊与双模式工作折页**：监测上下文压力并调用 Worker `continuity.pre_compact_flush` / `sync_snapshot` / `fetch_enrichment`；将 `cwd`、活跃文件路径与待办隔离在 4 小时 TTL `【工作折页】` 内，仅对工程相关回合投射，避免路径噪音污染日常聊天。
- **压缩手帐 Loom（`compaction.js`, `journal.js`, `evidence.js`）**：拦截 DSH `llm/stream` 压缩流，输出受限结构化手帐（`【此刻】/【延续】/【近事】`）；每条延续项必须通过 `§ops:`（`add`/`upd`/`drop`）并与真实用户原话 HMAC 校验绑定，限 7 天保鲜期与最多 2 代延续（`↻0→↻2`），生成中途隐私或遗忘变更立即 fail-closed 撤销。
- **KV-Cache 感知空闲裁剪（`pruner.js`, `cache-audit.js`）**：评估 `> 8 KiB` 的 `tool/result` 残留，只有当未来折现读取节省超过一次性前缀缓存重填成本（`worthPruning`）时，才在空闲维护窗口执行裁剪。

### 2.5 流式采纳与定向级联永久遗忘 (`adoption.js`, `governance.js`, `forgetting.py`, `privacy.js`)

- **流式采纳确认**：`dsh-auto-recall` 在内存监听 `llm/stream`，仅当可见文本或成功工具调用（含 `'tool-calls'` / `'tool_calls'` 终态）正常完成时发送 `recall.confirm`；中断或报错的流永不强化记忆半衰期。
- **定向级联永久擦除与即时 WAL Checkpoint（`forgetting.py`）**：
  - `cascade_forget` 开启 `PRAGMA secure_delete=ON`，在事务内级联删除目标关联的 `memories`、`chunks`、三张 FTS5 索引（并执行 `'optimize'` 压缩倒排表）、向量、边、冷归档、前瞻循环与待处理任务队列（并中止在途云端分发）。
  - 仅落盘 64 位 SHA-256 墓碑（`forget_tombstones`，磁盘零明文），递增 `forgetEpoch` 并写入崩溃可重试的 `forget_cleanup:<epoch>` 标记；随后 `resume_cleanup` 清理内存向量缓存、磁盘 `.npz` 缓存、手工目录与 JSONL 镜像。
  - **收尾即时执行 `PRAGMA wal_checkpoint(TRUNCATE)`**，确保已删除明文不会残留在 `-wal` 边车日志中。
- **三插件联动撤销与匿名回执**：`dsh-memory-panel/lib/governance.js` 自动向 `dsh-auto-recall`（作废在途声明并清洗过期 `dsh_memory_search` 工具输出为 `[memory result expired]`）与 `dsh-continuity`（原子写入 `pendingForgets`/`forgetFloors`、修复工具配对 `repairToolPairing`、将旧压缩摘要遮罩为 `[早期对话摘要已因遗忘操作隐藏，请以当前对话和最新记忆库为准]`）广播 `forgetEpoch`；面板前端仅展示匿名计数回执（清理条目数、墓碑数、镜像数与 Epoch，不回显敏感正文）。

### 2.6 本地运维工具链与 `backup-restore` 防复活护栏 (`scripts/`)

- **`scripts/setup-models.py`**：双 0.6B 与 `llama-server` 一键下载/安全解压、`.cache/` 自动清理与 `manifest.sha256.json` 校验。
- **`scripts/doctor.py`**：100% 只读综合体检（环境、8 组契约镜像哈希、SQLite `?mode=ro` + WAL/FTS/向量/签名漂移/活跃行墓碑复活核查、热层、模型资产与隐私安全的 `--tail-trace` / `--request-id` 日志检视）。
- **`scripts/backup-restore.py`**（100% 纯标准库）：
  - `backup`：通过 `sqlite3.Connection.backup()` 在线原子热备主库与连续性库 + `PRAGMA quick_check` + 热层文件打包，并将 `db_forget_epoch` 写入 `backup-manifest.json`（默认拒绝输出到仓库根目录内，除非 `--allow-in-repo`）。
  - `verify`：严格拒绝路径穿越、符号链接/硬链接/设备文件、重复或大小写碰撞成员、未登记文件、SHA-256 失配及损坏库，并校验 `db_forget_epoch` 与解压库一致。
  - `restore`：先完整 `verify`；若目标已存在需 `--force`；**`forgetEpoch` 防复活护栏**在 `archive_forget_epoch < target_forget_epoch` 时直接拒绝恢复（防止旧备份将已永久遗忘的记忆复活，仅允许显式 `--allow-forget-rollback` 覆写）；落盘前自动对现有目标库生成 `.pre-restore.<timestamp>.bak` 回滚点；原子替换后清除旧 `-wal`/`-shm`/`-journal` 边车并自动执行 `_post_restore_audit`（`governance_audit` + `inspect_index_health`）。

---

## 3. DSH `0.3.x / 0.4.x` 宿主适配层 / DSH `0.3.x / 0.4.x` Compatibility Layer

| 适配面 | DSH `0.3.0-rc.2` – `0.3.0-rc.5` | DSH `0.4.0-rc.2` (`29eacede`) & `0.4.1-alpha.1` (`feb0b027`) |
| :--- | :--- | :--- |
| **运行基线与面板加载** | Node `>= 22.16.0`（Desktop `0.3.0-rc.5` 内置 Node `24.22.3`）；内置 `client.js` 单参 `factory(require)` 兼容 | Node `^24.22.3 \|\| >=26.13.1`；保持 `client.js` 单参 `factory(require)` 兼容 |
| **认证、HTTP/SSE 与 LLM 路由** | `connection:authentication` + `webServer.register`；读取 `llm.adapters` | `createOwnerCheck` 双键兼容 `connection:authentication` 与 `connection.authentication`（LIFO 释放保留旧有效绑定）；相对路径 SSE（`dsh-mem/events`）；`reverse-rpc.js` 优先调用公开 `llm.listProviders()` 并统一解析 `LlmError` 大写/拒答错误码与 `failure` 嵌套载荷 |
| **Preset 隔离与压力预算** | 直接通过 `ctx` 读取 `compaction` / `toolResultPruner`；预算扣除 `reservedCompletionTokens` | `agentService(ctx, agent, key)` 经 `agentPresets.serviceFor` 穿透 Web/Desktop preset 隔离；`thresholds.js` 通过 `v4Policy` 区分 `0.4.0+` 公式（不扣 `reservedCompletionTokens`、默认 `0.90 / 32_768`），避免误伤 `0.3.0-rc.4/5`；`agent/request-error` + `agent/request-finish` 双监听补齐 `max-tokens` 溢出恢复 |
| **压缩指令与超窗/遗忘守卫** | 单一 `COMPACTION_INSTRUCTION`、`<compacted-summary>` 与 `PREAMBLE` | `journal.js` / `compaction.js` 通过 `isCompactionInstruction` 同时匹配标准版与 `0.4.1-alpha.1` 精简版 `COMPACTION_INSTRUCTION_V041`；`<recent-messages>` 顺序词法剥离 + 新版 `CHECKPOINT_PREAMBLE`；严格字面 `OMISSION_NOTE` Fail-Closed 前缀对齐与 `groupTurns` `forgetFloor` 跨轮守卫 |
| **上下文源与 PTC 主动召回** | 基础上下文源过滤；直调 `dsh_memory_search` 工具与 `'tool-calls'` 终态确认 | 补齐 14 项 `0.4.0+` 尾随非对话 `role: 'user'` 上下文源过滤及 `tool-jobs` 空闲唤醒路由守卫；`0.4.1-alpha.1` 默认 `ptc`（`run_code` 沙箱）模式下以 `rootCallId` / `tool/ptc-dispatch` 打通采纳确认、历史过期擦除与 `filterDerived` 隐私剥离 |
| **工具宿主与生态共存** | PTC 工具 schema 冻结兼容；Standard Schema `Config` 完全支持 | `dsh_memory_search` 与 `continuity_manage` 声明 `host: 'independent'`（兼容远程 SSH/exec-host）；与 `@deepseek-ai/dsh-session-search-sqlite` 及 `@deepseek-ai/dsh-tool-session-query` 零冲突共存；`chat` 预设白名单与 `dsh config schema` 诊断说明见下文 |

**`0.4.0-rc.2` / `0.4.1-alpha.1` 关键机制细节**：
- **`agentService` 穿透 preset 隔离（`dsh-continuity/src/runtime.js`, `checkpoint.js`, `pruner.js`）**：`agentService(ctx, agent, key)` 优先通过 `agentPresets.serviceFor(agent, key)` 解析目标会话所属 preset 内的 `compaction` 配置与 `toolResultPruner` 实例（在缺失 `agentPresets` 或包装 agent 不支持时自动回退根 `service(ctx, key)`），确保 Web/Desktop 多 preset 隔离下压前检查点与空闲裁剪持续生效。
- **`v4Policy` 压力公式区分与 `max-tokens` 溢出恢复（`thresholds.js`, `checkpoint.js`）**：仅当宿主暴露 `agentPresets`（`v4Host`）或策略配置包含 `0.4.0` 专有键（`quoteBeforeSummary`、`includeFailedToolCalls`、`summaryToolResultLimits`、`maxSummaryOmissions`）时才启用 `v4Policy`（`reservedCompletionTokens = 0`、默认 `thresholdRatio = 0.90`、`headroomTokens = 32_768`），严格不改变 `0.3.0-rc.4/5` 预算计算；同时 `requestFinish` 识别 `reason.kind === 'max-tokens'`（且携带 `maxTokens`）并按 `OVERFLOW` 路径触发硬刷写恢复。
- **双版 `COMPACTION_INSTRUCTION`、严格字面 `OMISSION_NOTE` Fail-Closed 与 `forgetFloor` 跨轮守卫（`journal.js`, `compaction.js`, `privacy.js`）**：
  - `isCompactionInstruction` 同时接受经典版 `COMPACTION_INSTRUCTION` 与 `0.4.1-alpha.1` 精简版 `COMPACTION_INSTRUCTION_V041`，避免上游指令精简导致误报 `instruction_mismatch`。
  - 超窗重试裁剪时，仅当首条消息通过 `isOmissionNote` 严格字面核验（精确两键 `role`/`content`、正文为 `'[... earlier messages omitted ...]'`）且尾部在派生事件流中具备**唯一非零偏移匹配**（且紧邻前一条真实消息不与之不可区分）时才允许对齐；否则 `publicSlice` 立即 fail-closed 返回 `{ neutral: true }`（且省略占位不计入有效对话消息）。
  - `groupTurns(plugin, session, rows, excluded, floor)` 将同一轮次分组内任意 `seq < floor` 的非 `system/message`、非压缩摘要事件标记为 `group.blocked = true`，防止已遗忘轮次经跨轮工具或消息关联复活。
- **PTC `run_code` 主动召回追踪与 `ptcDispatchHasMemory` 防误擦（`active-tool.js`, `adoption.js`, `privacy.js`）**：
  - `adoption.js` 结合 `ptcSessionRootCalls`（`WeakMap<session, Set>`）与有界 `ptcMemoryRootCalls`（128 会话 LRU `Map`，单会话上限 2,048 条 `rootCallId`）及 `ptcScannedSessions`（`WeakSet` 延迟扫描 `session.snapshotEvents()`，并在 `session/disposed` 时释放）记录经 `run_code` 派发 `dsh_memory_search` 的根调用。
  - `ptcDispatchHasMemory` 过滤 `isError: true` 与空命中状态（`no_match` / `blocked` / `invalid_query` / `already_loaded` / `timeout` / `unavailable` / `limit_reached` / `disabled` 且无 `evidence`/`coldMatches`），防止误擦未实际加载记忆的普通 `run_code` 结果；对无法 JSON 解析或被 spill 截断的载荷保持 fail-closed 视为含记忆。
  - `llm/stream` 基于 `rootCallId` 核对序列化输出并完成采纳确认或历史过期擦除（`[memory result expired]`）；`dsh-continuity` 的 `filterDerived` 同步扫描 `tool/ptc-dispatch` / `tool/ptc-dispatch-start`，将 `rootCallId` 纳入压缩隐私剥离范围。
- **14 个新上下文源与 `tool-jobs` 空闲唤醒守卫（`conversation-rules.js`, `reverse-rpc.js`）**：两端同步将 14 项 `0.4.0+` 尾随非对话 `role: 'user'` 注入源（`latest-reminder`、`session-reference`、`plugin-reference`、`action-cards`、`todo-reminder`、`tool-goal`、`tool-jobs`、`cua-held-inputs`、`cua-inputs-released`、`cua-activity`、`hooks-claude-code`、`hooks-codex`、`timeline-priority`、`dsh-session-title-llm`）排除出真实用户回合判定；`reverse-rpc.js:ordinaryChat` 在倒序扫描遇到 `tool-jobs` 后若早于真实用户回合先遇到 `assistant` 消息即拒绝捕获路由，避免空闲会话后台任务通知借旧用户回合触发提纯。
- **与 `session-search-sqlite` 共存及宿主预设说明**：与默认挂载的 `@deepseek-ai/dsh-session-search-sqlite` 及实验性 `@deepseek-ai/dsh-tool-session-query` 在工具名、Cordis 服务名与本地数据库文件上完全独立、共存运行；宿主会话日志及 `session-search-sqlite` 派生索引由宿主维护，独立于本地 `mem_v2.sqlite` 遗忘范围。`0.4.1-alpha.1` 的 `chat` 预设启用 `includeRuntimeContext: false` 与工具白名单 `[web_search, web_fetch]`，该模式下被动 `dsh-auto-recall` 与连续性隐私记录正常生效；Standard Schema `Config` 运行与同步正常，`dsh config schema` 诊断显示为 `unsupported`。

---

## 4. 设计定位与适用范围 / Scope & Design Profile

- **单机个人工作区（1k–50k 条记忆）**：聚焦本地 SQLite WAL、低显存（~2.45 GiB）与零外置服务，面向单机个人与开发工作区。
- **跨平台范围**：Win64 Job Object 与 POSIX 进程组隔离均已实现；自动化 CUDA 12/13 双 0.6B 托管在 Windows 实测验证，Linux/macOS 开箱运行 CPU `L3` 并支持对接本机 POSIX `llama-server`。
- **双语启发式画像**：确定性否定、拒答、日期锚定、说话人归因与压缩手帐规则主要面向中文与中英双语日常/工程对话，并借助双 0.6B 神经检索桥接跨语种与纯英文场景。
