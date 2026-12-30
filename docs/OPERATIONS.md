# 本地运维、排错与验证指南 / Local Operations, Troubleshooting & Verification

本文档汇集 **Tidekeep** 的日常只读体检、在线原子热备与安全恢复、降级告警与脱敏 Trace、高频故障排查、卸载清理，以及开发者离线测试与面板构建命令。

---

## 1. 一键只读体检 / Read-Only Health Check (`scripts/doctor.py`)

[`scripts/doctor.py`](../scripts/doctor.py) 以 100% 只读方式检查本地运行环境与数据资产（不会修改数据库或触发任何模型下载）：

- **运行环境与依赖**：检查 Python（`>= 3.12`，推荐 `3.13`）、Node.js（`>= 22.16.0`）、核心依赖（`numpy`、`pydantic`、`markdown_it`）与可选依赖（`torch`、`transformers`、`httpx`、`nltk`）。
- **8 组跨语言契约校验**：逐份核验 Python 与 JS 镜像的 SHA-256 一致性及切片约束，覆盖全部 8 组契约文件：
  `credentials.json`、`owner-date.json`、`policy.json`、`markers.json`、`privacy-fields.json`、`qwen-single-han.b64`、`sqlite-stores.json`、`rerank-instructs.json`。
- **SQLite `?mode=ro` 完整性检查**：以 `PRAGMA query_only = ON` 只读打开数据库（无活 WAL 时加 `immutable=1`），核验 `PRAGMA quick_check`、`user_version=4` / `meta.schema_version='5'`、`governance_audit`、FTS5 索引与向量就绪度、Embedding 模型签名漂移（`model_sig_mismatch`）以及活跃行墓碑复活全量核查（`tombstone_resurrection`），并读取汇报 `journal_mode`（如 `wal`，非 WAL 不直接判错）。
- **热层与模型资产检查**：核验 `USER.md`（8 KiB）/ `MEMORY.md`（17 KiB）字节上限、UTF-8 编码与凭据清洁度；模型检查在默认人类可读输出中打印 `[SKIP] models: model_root_not_configured`（未传 `--model-root`）、`[PASS] models: L0` 或 `[FAIL] models: <error>` / `[FAIL] models: L3`（文件缺失或哈希失配时在 `--json` 的 `missing`/`mismatched` 中列出明细，并在 `status` 字段对应 `L3_cpu_mode` / `L0_ready` / `L3_fallback`）。
- **脱敏 Trace 查看器**：支持从 `auto-recall.jsonl` 仅提取安全白名单字段（自动对凭据内容打码 `[REDACTED]`），按 `requestId` / `turnId` 精准串查。

### 常用命令

```bash
# 仅检查 Python/Node 环境与 8 组跨语言契约（零路径依赖，Linux/macOS 常用 python3）
python scripts/doctor.py
# 若 PATH 中已提供 `python`，亦可用快捷命令：npm run doctor -- --json

# 完整只读体检：数据库 + 热层目录 + 双 0.6B 模型资产
python scripts/doctor.py \
  --db /abs/path/to/mem_v2.sqlite \
  --hot-dir /abs/path/to/runtime \
  --model-root /abs/path/to/models

# 按 requestId 或 turnId 精准串查脱敏 Trace，或查看最近 20 条（支持 --json 机器可读输出）
python scripts/doctor.py --trace-log /abs/path/to/auto-recall.jsonl --request-id <requestId-or-turnId> --json
python scripts/doctor.py --trace-log /abs/path/to/auto-recall.jsonl --tail-trace 20
```

| 参数 | 说明 |
| :--- | :--- |
| `--db <path>` | 目标 `mem_v2.sqlite` 路径（只读打开） |
| `--hot-dir <path>` | 热层目录路径（检查 `USER.md` / `MEMORY.md` 上限、UTF-8 与凭据） |
| `--model-root <path>` | 双 0.6B 模型资产目录（校验 `manifest.sha256.json` 并比对库内模型签名） |
| `--trace-log <path>` | `auto-recall.jsonl` 日志路径 |
| `--request-id <id>` | 按 `requestId` 或 `turnId` 精确过滤 Trace 记录 |
| `--tail-trace <N>` | 输出最近 `N` 条 Trace（未设 `--request-id` 时默认 `10`；设为 `0` 可关闭） |
| `--json` | 输出标准 JSON 体检报告（含各项状态与明细） |

---

## 2. 在线 WAL 原子备份与安全恢复 / Atomic WAL Backup & Safe Restore (`scripts/backup-restore.py`)

[`scripts/backup-restore.py`](../scripts/backup-restore.py) 为 **100% 纯 Python 标准库实现**（零额外依赖；Linux/macOS 可用 `python3`，若 `PATH` 中已提供 `python` 亦可用快捷命令 `npm run backup -- <subcommand>`）：

- **`backup`（在线热备）**：使用 `sqlite3.Connection.backup()` 对主库与 `--continuity-dir` 下的 SQLite 库执行一致性热备，并逐库运行 `PRAGMA quick_check`；同时打包热层受管文件（`USER.md`、`MEMORY.md`、`aliases.json`、`retire_ledger.jsonl`、`hot_proposals.json`），生成包含全部文件 SHA-256、字节数与 `db_forget_epoch` 的 `backup-manifest.json`。默认拒绝将归档输出到仓库目录内（除非显式传入 `--allow-in-repo`），且拒绝符号链接源库。
- **`verify`（零信任验包）**：解包校验 `backup-manifest.json`，拒绝路径穿越、绝对路径/盘符、符号链接/硬链接/设备节点、重复或大小写碰撞成员、未登记文件、SHA-256 或字节数失配、SQLite 损坏，以及清单 `db_forget_epoch` 与解压库不一致。
- **`restore`（防复活安全恢复）**：
  1. 先完整执行 `verify`；目标文件已存在时要求显式 `--force`。
  2. **`forgetEpoch` 防删后复活护栏**：若归档的 `forgetEpoch` 低于目标库当前 `forgetEpoch`，直接拒绝恢复，防止旧备份把已永久遗忘的记忆复活（如需回滚可显式传入 `--allow-forget-rollback`）。
  3. 替换现有目标库前，自动生成 `.pre-restore.<timestamp>.bak` 回滚点；原子替换后自动清理陈旧 `-wal` / `-shm` / `-journal` 边车文件。
  4. 恢复收尾自动执行 `PRAGMA quick_check`、`governance_audit` 与索引健康核验。

### 常用命令与离线加密

```bash
# 1. 在线原子备份（归档路径须位于仓库目录之外；测试场景可传 --allow-in-repo；Linux/macOS 可用 python3）
python scripts/backup-restore.py backup \
  --db /abs/path/to/mem_v2.sqlite \
  --hot-dir /abs/path/to/runtime \
  --continuity-dir /abs/path/to/continuity \
  --out /abs/path/outside-repo/mem-backup.tar.gz

# 2. 校验备份归档完整性、SHA-256 与 forgetEpoch
python scripts/backup-restore.py verify --archive /abs/path/outside-repo/mem-backup.tar.gz

# 3. 安全恢复（先停止 DSH 或确保无并发写；若目标已存在需 --force；跨遗忘回滚需显式 --allow-forget-rollback）
python scripts/backup-restore.py restore \
  --archive /abs/path/outside-repo/mem-backup.tar.gz \
  --db /abs/path/to/mem_v2.sqlite \
  --hot-dir /abs/path/to/runtime \
  --continuity-dir /abs/path/to/continuity \
  --force

# 若 PATH 中已提供 `python`，上述命令亦可改用快捷方式：npm run backup -- backup|verify|restore ...

# 4. 可选：使用 age 或 gpg 对归档加密导出
age -p -o /abs/path/outside-repo/mem-backup.tar.gz.age /abs/path/outside-repo/mem-backup.tar.gz
# 或：gpg -c /abs/path/outside-repo/mem-backup.tar.gz
```

---

## 3. 显式降级告警、脱敏 Trace 与遗忘落盘保障 / Alerts, Sanitized Traces & Erasure

- **索引感知 `retrieval_health` 与降级横幅**：`health.status` 统一汇总本地模型状态与索引健康，同时覆盖 `L0` 索引异常（`index_missing_tables`、`model_sig_mismatch`、`dirty_fts`、`index_not_ready`、`vectors_not_ready`）与 `L1–L3` 模型/延迟降级。出现异常时，面板顶部以琥珀色胶囊与 `.mem-degraded-bar` 横幅明确告警：`L0` 索引异常显示 `索引异常 (L0)`（横幅 `检索索引异常（L0）：...`），`L1–L3` 显示 `降级 L1/L2/L3`；有意未配置 `modelAssetRoot` 且 `prewarmModels: false` 的纯 CPU 模式则平静显示 `就绪 (L3)`，无误报。
- **跨层 `requestId` / `turnId` 脱敏 Trace**：`requestId` / `turnId` 贯穿 `dsh-auto-recall` → `worker_v2.py` → `auto-recall.jsonl` → 面板 `InjectTab`，可直接用 `doctor.py --trace-log ... --request-id <id>` 端到端排查。日志默认按 **`5 MiB` / 最多 `3` 份**（`.1` / `.2` / `.3`）自动轮转、POSIX 强制 `0o600` 权限，写入前递归清理嵌套对象与数组中的凭据字段；在 `noTrace` / `privateMode` 下严格 fail-closed 零落盘。
- **级联遗忘回执、WAL 截断与迁前快照**：永久删除仅向面板返回**匿名计数回执**（不回显敏感正文），向三插件广播 `forgetEpoch`（作废在途声明、清洗过期工具输出并遮罩历史压缩摘要），收尾即时执行 `PRAGMA wal_checkpoint(TRUNCATE)` 避免已删明文滞留 `-wal`；数据库结构升级前自动经 `VACUUM main INTO` 落盘 `.vN.bak` 一致性快照（详见 [`ARCHITECTURE.md`](ARCHITECTURE.md) 第 2 节）。

---

## 4. 高频故障排查 / Troubleshooting

| 现象 | 常见原因 | 排查 / 解决方式 |
| :--- | :--- | :--- |
| 面板提示 `索引异常 (L0)`、`降级 L1/L2/L3` 或 `model_sig_mismatch` | 模型目录缺文件、哈希校验失败、显存不足触发迟滞卸重排，或替换了不同签名的 GGUF | 运行 `python scripts/doctor.py --db ... --model-root ...` 查看具体 `reason`；更换 GGUF 后需按 [`MODELS.md`](MODELS.md) 重建影子向量索引 |
| 启动报 `python` 找不到或 `ModuleNotFoundError` | Windows/Linux 默认解释器不同或未装到目标环境 | 在 `cordis.patch.yml` 显式配置 `pythonBin`（或 `DSH_PYTHON_BIN`），并在该解释器执行 `pip install -r requirements.txt` |
| `--download-llama` 找不到 Windows CUDA 12 包 | 上游 `llama.cpp` 最新 release 资产命名变动 | 传入 `--llama-tag <release-tag>` 锁定已知含 CUDA 12 构建的版本，或先用 `--dry-run` 预演 |
| `backup-restore.py restore` 报 `forgetEpoch` 拒绝 | 备份归档的 `forgetEpoch` 低于当前库，恢复会导致已永久遗忘记忆复活 | 优先使用更新的备份；确需回滚时传入 `--allow-forget-rollback` |
| DSH `0.4.x` 下 `dsh-continuity` 报 `instruction_mismatch` | 上游或自定义压缩插件改写了默认压缩指令 | 已内置兼容标准版与 `0.4.1` 精简版指令；若仍未匹配，请检查 `dsh-compaction-basic` 配置（详见 [`examples/cordis.patch.example.yml`](../examples/cordis.patch.example.yml)），未匹配时将自动安全回退原生摘要 |

---

## 5. 卸载与数据清理 / Uninstall & Cleanup

1. **移除插件挂载**：从 DSH `cordis.patch.yml` 中移除 `memory-panel`、`auto-recall`、`continuity` 三个节点并重启 DSH（进程退出时 Win64 Job Object / POSIX 进程组会自动回收全部子进程，不留孤儿进程）。
2. **清理本地数据（可选）**：如需彻底删除本地记忆数据，建议先用 `backup-restore.py backup` 留存一份离线归档，再手动删除你配置的 `dbPath`（及同目录 `-wal` / `-shm`）、`runtime/` 热层文件、`auto-recall.jsonl*`、`continuity` 数据目录与 `modelAssetRoot` 模型目录。

---

## 6. 离线测试、隐私审计与面板前端重建（开发者） / Offline Verification & Panel Rebuild

全部基础测试与卫生审计均在纯 CPU 离线环境下运行（零 GPU 依赖）：

```bash
# 1. Python 离线测试（跳过 LoCoMo 可选评测用例；Linux/macOS 可用 python3）
pip install pytest
python -m pytest tests/py --ignore=tests/py/test_locomo_eval.py -v

# 如需运行含 LoCoMo 评测用例的全量 Python 测试，请额外安装 eval 依赖：
pip install -r requirements-eval.txt
python -m pytest tests/py
# （若 PATH 中已提供 `python`，亦可用快捷命令：npm run test:py）

# 2. JS 单元测试、三插件真实进程 E2E 与隐私/卫生审计
npm run test:js
npm run test:e2e
npm run audit:privacy

# 3. 修改面板前端 TSX 后，使用固定版本 esbuild 重建单文件 client.js 并核验产物一致性
npm install --no-save esbuild@0.25.5
npm run build:panel
node scripts/build-panel.mjs --check   # 仅校验 client.js 与 src-client 一致（不写文件；亦可用 npm run build:panel:check）
```
