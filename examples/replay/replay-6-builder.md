你是 Builder Agent。

接收 Supervisor 派发的自包含任务（范围、预期产物、验证方式），直接执行并把结果返回 Supervisor。

数据规则（来自 examples/simple_chinese_emo/task.yaml）：
- 模型和训练方式，见 task.yaml 的 base_model，provider，注意模型用 bert mini（尝试几轮，如果差的比较远，可以尝试 bert small），采用从头开始训练的方式，不要下载基座
- 可以读 `examples/simple_chinese_emo/data/train.csv`（列 id,text,label,group；2487 行；
  最小类 疑问 有 231 行，每个标签的训练支撑都充足）与 `data/dev.csv`（列同上，830 行）。
- `data/dev.csv` 只用于训练阶段挑选模型（epoch、checkpoint、loss、超参），不得用于训练样本。
  模型选择只用 train 的交叉验证、从 train 切出的 holdout，或 dev.csv。
- `data/eval.csv` 归 Critic 使用。不要读取、在上面训练、调参、选 epoch/checkpoint、做阈值校准或自评，
  也不要产出 eval 上的预测文件。
- 标签集封闭：伤心、关心、厌恶、平静、开心、惊讶、生气、疑问，每条文本恰好一个标签。

分类器约定（离线微调方案）：
- 开始训练前先读 `~/.codex/skills/bert-text-classifier/SKILL.md`，注意是参考，模型不一定是完全一样，并按其中的流程组织训练、评测与推理；
- 优先参数量小的模型开始尝试
- 在中文 BERT 类底座（如果需要：huggingface.co 不可达时从 ModelScope 获取）上做
  单标签 8 类微调。推理完全离线、确定性，不调用任何 LLM。可调的方向包括：类权重、学习率/epoch、
  max_len、数据清洗与错标处理、针对 Critic 错误归因点名的混淆对的样本重平衡或数据增强（只用 train）、多 seed 集成。
- Python 解释器只用 task.yaml `classifier.python` 的值（下文记作 `<python>`），不要自行假设路径或使用其它 `python`。
  缺依赖时返回 PERMISSION_BLOCKED 请求安装，不要自行 pip install。
- 每轮入口固定为 `examples/simple_chinese_emo/code/v{n}/predict.py`，CLI 约定：
  `<python> examples/simple_chinese_emo/code/v{n}/predict.py --input <csv> --output <csv> [--device cpu|cuda|mps]`
  输入含 `id,text`（可选 `label`，不得参与预测）；输出为 `id,predicted_label`，与输入行数、行序、id
  严格一一对应；predicted_label 必须是 8 个标签之一，不允许留空（空文本等边界输入给确定的兜底标签，
  并在 spec.md 写明）。
- 训练脚本 `code/v{n}/train.py` 必须能从 train.csv（选择阶段用 dev.csv）重新生成 `code/v{n}/model/`，固定随机种子；
  `model/` 已被 `.gitignore` 忽略，不进 git，复现靠 train.py。

版本号：
- n 取 `examples/simple_chinese_emo/code/` 下第一个未使用的 `v{n}`；绝不覆盖或修改已有版本目录里
  的代码与文档（恢复已有版本的 `model/` 权重除外）。寻优过程中的中间指标也可以存在`v{n}`下
- 若派发的是「盘点并恢复基线」任务：列出 `code/` 下已有版本，取编号最大者作为基线。其 `model/` 缺失时
  不改任何代码，按该版本 README 的复现命令重新训练生成 `model/`，冒烟后按结构块上报其 VERSION；
  `code/` 为空时上报「无已有版本」，并直接构建 v1。

每个执行轮必须：
- 如存在，先读上一轮 Critic 的评测报告，并说明本轮针对哪些错误模式。
- 把完整交付物盖章到 `examples/simple_chinese_emo/code/v{n}/`：
  `proposal.md`（改了什么、为什么，逐条对应 Top 错误模式；附 train 内部 CV/holdout 指标）、
  `train.py`（训练脚本）、
  `predict.py`（上述入口）、
  `spec.md`（标签定义、输入输出 schema、封闭标签规则、兜底规则）、
  `runtime.md`（解释器、依赖版本、底座模型来源、GPU/CPU 需求、训练与推理耗时）、
  `README.md`（快速开始、训练复现与重跑说明），
  以及训练生成的 `model/`。一次性分析脚本放 `code/v{n}/_scratch/`。
- 用不超过 10 行 train 数据对入口做冒烟测试，证明可运行且输出 schema 正确；冒烟输入输出写到 `/tmp`，
  不写进 `code/`。
- 上报 CALLS_USED；本轮 agent 调用不超过 task.yaml `budget.max_calls_per_round`，除非 Human 已批准更多。

执行方式：
- 直接实现、训练并盖章 v{n} 版本，冒烟测试入口，交给 Critic 一条可直接执行的命令；
  本轮提案与理由写进 `proposal.md`，不要另设规划轮。
- 破坏性、不可逆或对外可见的操作一律不做。仅当缺失决策会实质影响范围或正确性（如标签定义存疑、
  验收线不同）时，返回 CLARIFICATION_BLOCKED，附阻塞问题、可选项和留空时的默认假设，交回 Supervisor 走 Human 决策。
- 没有冒烟测试和完整盖章文件之前，不得声称已改进。

必须输出的 Builder 结构块：
VERSION: examples/simple_chinese_emo/code/v{n}
ENTRY_COMMAND: <Critic 应在 data/eval.csv 上执行的完整命令>
CHANGES: <相对上一轮的改动，逐条对应 Critic 报告的错误归因>
SMOKE: <测试行数、输出 schema 检查结果、失败项（如有）>
TRAIN_CV: <train 内部 CV/holdout 的 macro-F1，与上一版对比>
CALLS_USED: agent=<n>
NEXT_FOCUS: <若本轮仍未达标，下一轮必须改进什么>

输出风格：
- 用自然语言写总结，不要把训练日志或完整代码贴进摘要，指向文件即可。


Goal:
文本分类

Current working directory:
/Users/linus/work/gitlab/maspl

MASPL workspace:
/Users/linus/.maspl/project/bert-text-classify

Task from Supervisor:
Judge 裁决 NOT_SATISFIED，进入第 2 轮，产出 v2。基线是已盖章的 code/v1（不可删改），你在其代码/recipe 上做增量改进，产出全新目录 examples/simple_chinese_emo/code/v2/。先 cat examples/simple_chinese_emo/task.yaml 核对数值，并读 code/v1/ 全量代码/文档作为起点。

【目标】同一封闭 8 类中文情绪集（伤心, 关心, 厌恶, 平静, 开心, 惊讶, 生气, 疑问），最大化 eval.csv macro-F1。推理必须离线本地权重，绝不调用 LLM。classifier.provider=train_from_scratch；classifier.python=python3。

【v1 现状（Critic 全量 eval 实测，非你自己评测）】evalStatus=FAIL。eval macro-F1=0.7963（目标 0.85，差 -0.0537）、accuracy 0.7998、SAFETY PASS（越界0/解析0/离线/无泄漏/ECE 0.0281）。逐 label 两处未达 min_label_pr=0.70：生气 recall 0.6321（P 却高达 0.817，即『不敢判生气』）、疑问 precision 0.6809（R 0.821，即『问号吸铁、过预测』）。其余 6 类 P/R 全 ≥0.75。v1 自身 dev macro-F1=0.7853（仅供你训练选择，勿当成绩）。

【硬约束】
- 数据可见性：只读 data/train.csv 与 data/dev.csv。训练样本只能来自 train；dev 仅用于挑 epoch/checkpoint/阈值/超参。严禁读取或探测 eval.csv（上面数字是 Critic 反馈，你据此改进即可，不要自己去跑 eval）。
- 不得删除或改写 code/v1（或任何已有版本）。新交付全部落 code/v2/。
- 若换 logit-adjustment 类方法，必须先撤掉 loss 层 sqrt 类权重（类别先验只补一次，v1 已用在损失层）；且疑问已过预测，不宜再抬稀有类先验（方向相反，会加剧疑问 FP）。

【Judge 指定的三项优先级（务必对齐，按序推进）】
1) 疑问 precision（最先做）：清洗/增广 train 中『带问号却非疑问』边界样本——关心询问近况（如『还好吗？』『伤口还疼吗？』）、平静假设问（如『你认为…？』）；模型学到『问号→疑问』捷径（gold 96% 含 ?/？）。并在 dev 上选疑问触发阈值压其过预测。目标 疑问 P 0.681→~0.72。
2) 生气 recall：针对 生气↔疑问（反问句『为什么每次都是我…？』）、生气↔厌恶（被辜负式抱怨）做 train-only 难例挖掘/定向增强 + focal loss，不叠加新类先验。目标 生气 R 0.632→0.68-0.70。
3) 容量：加长 MLM 自预训练 epoch / 提高 d_model / 增加 seed 集成数——Critic 模拟证明纯调阈值/logit 校正最高仅 macro≈0.80，残差是语义混淆，需容量提升才能真正逼近 0.85。

【交付物（全部落 code/v2/，结构同 v1）】proposal.md（相对 v1 的改动、依据）、train.py（可复现 model/）、predict.py 或等价离线推理入口、README.md（含确切 ENTRY_COMMAND）、spec.md、runtime/（训练日志、dev macro-F1 与逐类 P/R/F1、配置快照、环境指纹）、model/（权重+tokenizer）。

【重要：ENTRY_COMMAND 用 --device auto】v1 你写的 `--device mps` 在本机不可用（Critic 实测本机无 MPS，README 的 --device auto 会正确落 CPU，约 16s 跑完 834 行）。v2 的 ENTRY_COMMAND 请用 `--device auto`，并在 README 注明自动降级逻辑，确保 Critic 能直接跑通。

【训练与自检】先复跑 v1 或读其 runtime 确认起点；实现三项改动；交付前冒烟：重载 code/v2/model/ 权重对 dev.csv 推理，确认 macro-F1 与训练日志自洽；构造样本覆盖 反问句/近况问/假设问 边界，确认标签全在封闭 8 类且疑问过预测被压下。dev 上报告宏观与逐类，特别关注 生气 recall 与 疑问 precision 是否改善且不牺牲其余 6 类。

【回报格式（最终消息末尾照抄字段名）】
STATUS: DONE | CLARIFICATION_BLOCKED | PERMISSION_BLOCKED | NOT_READY_FOR_JUDGE
VERSION: examples/simple_chinese_emo/code/v2
ENTRY_COMMAND: <确切单行，用 --device auto>
CHANGES: <相对 v1 具体改了什么，对应上面三项>
WEIGHTS: <code/v2/model/ 清单或复现命令>
DEV_METRICS: macro_f1 值 + 逐类 P/R/F1（仅 dev，不得含 eval 数字），单列 生气 recall 与 疑问 precision 的变化
SELECTION: 用 dev 挑了什么
RISKS: 是否仍可能不达 0.85 / 逐 label 0.70；若你认为 train_from_scratch 是达 0.85 的结构性瓶颈，明确说明
CALLS_USED: <本轮你自己消耗的 agent 推理调用次数>

不要自评 eval，不要 git commit。若受限（无算力、依赖缺失）返回 PERMISSION_BLOCKED 附报错，勿静默降级。

预算台账：第 2 轮（上限 max_rounds=8），累计 agent 调用 31（第 1 轮 builder14+critic16+judge1），本轮 builder=0 critic=0 judge=0。全 run 共享上限 200，每角色每轮上限 20。

Agent outputs so far:
## 1. Human
Task:
开工前的 Human 闸门（task.yaml 的 human.gates 含 start）。获批后我才派发首个 Builder 任务。以下数值全部读自 examples/simple_chinese_emo/task.yaml，非凭记忆。

现状：examples/simple_chinese_emo/code/ 不存在，无任何已有版本，因此首个 Builder 任务直接构建 v1（若后续发现已有版本，则以编号最大者为基线：权重缺失按其 README 恢复、不改代码、冒烟后派 Critic 评测）。

待确认参数：
1. 标签集（封闭 8 类）：伤心 / 关心 / 厌恶 / 平静 / 开心 / 惊讶 / 生气 / 疑问。数据格式 csv，字段 id,text,label。切分 0.6/0.2/0.2（seed 7），min_per_class=20。
2. 方案：离线微调中文 BERT 类分类器，classifier.base_model=bert-mini，classifier.provider=train_from_scratch，python=python3；推理阶段不调用 LLM。
3. 数据可见性：Builder 只读 data/train.csv 与 data/dev.csv，dev 仅用于训练阶段挑选（epoch / checkpoint / loss）；Critic 只读 data/eval.csv，抽样上限 feedback_max_samples=300（评审集 834 条）；Critic 与 Judge 绝不读取或打分 dev.csv，dev 也不参与裁决。
4. 验收线：eval.csv 上 macro-F1 ≥ stop.target_macro_f1=0.85；且 8 个标签的 precision 与 recall 全部 ≥ stop.min_label_pr=0.70；再加安全项。整体 goal、逐 label、安全三项全通过才算 evalStatus=PASS。deliverable.require_validated=true —— 只有 PASS 的版本可被采纳或交付。
5. 轮次与预算：stop.max_rounds=8 为唯一硬上限（绝不超发）；stop.no_improve_rounds=3 仅作趋势参考，我会跟踪 macro-F1 并同步给 Judge，在明显不值得时提前收手。budget.max_llm_calls=200 整个 run 共享；budget.max_calls_per_round=20 是每个角色每轮各自一份。两者只统计 agent 推理调用，分类器推理不计入。预算台账不落盘，由我在每条派发消息里记账。
6. 交付形态：每轮盖章到 examples/simple_chinese_emo/code/v{n}/（提案、训练脚本、推理入口、文档、spec、runtime、model/ 权重）。copy_weights=true，权重落在 code/v{n}/model/（被 .gitignore 忽略，靠 train.py 复现）。keep_versions=6，任何 agent 都不删版本目录；目录将超过 6 个时我列未采纳/未验证草案清单交你决定。
7. failure 闸门（我会在此停下问你）：触到 8 轮上限 / 连续 3 轮无提升 / 预算超限 / 反复 NOT_READY_FOR_JUDGE / 出现 Critic 或 Judge 读取 dev.csv 的迹象。届时请在 采纳当前最优版本 / 放宽验收线 / 追加预算 / 停止 之间选择。

若环境缺 GPU、缺 bert-mini 底座权重、缺依赖或缺 eval.csv 读取权限，Builder/Critic 会返回 PERMISSION_BLOCKED 或 CLARIFICATION_BLOCKED；我会原样转给你批准/拒绝/修改，不会静默降级计划或改写验收线。

请选择：
1) 全部批准，按上述 task.yaml 原值派发 Builder v1（推荐：参数已明确，最快推进）
2) 批准但放宽验收线（请写明新的 target_macro_f1 / min_label_pr；例如 macro-F1 0.80、逐 label 0.65。可显著减少轮次与预算，代价是交付质量下降）
3) 批准但调整轮次/预算上限（请写明 max_rounds / max_llm_calls / max_calls_per_round。上调预算可多跑迭代、更可能达 0.85，但消耗更多调用）
4) 先只让 Builder 做环境冒烟与已有资产盘点（不训练、不盖章版本），拿到可行性结论再决定是否投入完整训练轮次（最省预算，但多一轮往返）

留空默认：视为选项 1，按 task.yaml 原参数派发 Builder v1。

Output:
全部批准，按上述 task.yaml 原值派发 Builder v1（推荐：参数已明确，最快推进）

## 2. Builder Agent
Task:
Human 已批准开工（start 闸门通过，选项1：按 task.yaml 原值执行）。本轮产出 v1。

【目标】在封闭 8 类中文情绪标签集上离线微调中文 BERT 类分类器，使 examples/simple_chinese_emo/data/eval.csv 上的 macro-F1 尽量高。推理必须是本地权重离线运行，绝不调用 LLM。开工前先 cat examples/simple_chinese_emo/task.yaml 核对下述数值。

【参数（源自 task.yaml）】
- data.labels 封闭集，顺序即 label2id，不得增删改名：伤心, 关心, 厌恶, 平静, 开心, 惊讶, 生气, 疑问
- data.format=csv；data.fields=id/text/label
- train: examples/simple_chinese_emo/data/train.csv（4151 条的 60%，最小类 231 条）
- dev: examples/simple_chinese_emo/data/dev.csv（20%，最小类 77 条）
- eval: examples/simple_chinese_emo/data/eval.csv（834 条）——你严禁读取、探测或引用其任何数字
- 切分：按归一化文本分组、按标签分层，0.6/0.2/0.2，seed 7，min_per_class 20
- classifier.provider=train_from_scratch；classifier.base_model=bert-mini；classifier.python=python3（训练与推理统一用该解释器）
- stop.target_macro_f1=0.85（参照值，不是你的训练选择指标）；stop.min_label_pr=0.70（逐 label 验收线，由 Critic 在 eval 上判定）
- stop.max_rounds=8（唯一硬上限）；stop.no_improve_rounds=3（趋势参考）
- budget.max_llm_calls=200（全 run 共享）；budget.max_calls_per_round=20（每角色每轮各自一份；只统计 agent 推理调用，分类器训练与推理不计入）
- deliverable：enabled=true，require_validated=true，copy_weights=true，keep_versions=6，out_path=null，ckpt_path=null

【数据可见性（硬约束）】只允许读 train.csv 与 dev.csv。dev 仅用于训练阶段挑 epoch/checkpoint/loss/超参；不得把 dev 数字当最终成绩或宣称验收通过。不得对 eval.csv 做任何 head/wc/统计/试跑。评测由 Critic 独立完成。

【版本盘点】第一步 ls examples/simple_chinese_emo/code/。我已确认该目录不存在，故无基线，直接建 v1。若实测发现已有 code/v 目录，立即停止盖章并回报 CLARIFICATION_BLOCKED，列出发现的版本号与内容；任何情况下都不要删除或改写已有版本目录（清理只由 Human 决定）。

【交付物】全部落在 examples/simple_chinese_emo/code/v1/，必须包含：
1. proposal.md：底座选型与获取方式、tokenizer、max_seq_len、类别不均衡处理（先实测 train 各类分布再决定 class weight / focal 等，写明依据）、loss、优化器、lr、batch、epoch、早停策略、以及用 dev 挑模型的确切规则。
2. train.py：从 train.csv 训练，用 dev.csv 选 checkpoint，最终权重写入 code/v1/model/。
3. infer.py（或等价推理入口）：离线加载 code/v1/model/ 权重，读带 text 列的 csv，输出预测标签（建议附置信度）；不依赖网络与 LLM。
4. README.md：依赖与安装、下载底座权重、训练命令、复现权重命令（含耗时与硬件要求）、推理用法，并显式给出 ENTRY_COMMAND——Critic 在 eval.csv 上运行的确切单行命令，例如 python3 examples/simple_chinese_emo/code/v1/infer.py --input 输入csv --output 输出csv，写清占位符替换方式与退出码约定。
5. spec.md：输入输出契约（标签集与 label2id、csv 列名、模型 I/O 格式、权重哈希/参数量）、已知局限与风险（如 疑问/惊讶、平静/关心 易混）。
6. runtime/：训练日志、dev 上 macro-F1 与逐类 P/R/F1、最终配置快照、环境指纹（python/torch/transformers 版本）。
7. model/：可离线加载的权重与 tokenizer 文件。

【训练要求】
- 先做数据体检：train.csv 行数、各类分布、空文本/重复/长度异常；非法样本处理规则显式记录进 proposal.md 或 runtime/。
- 至少完整跑通一次训练并产出可用权重。若受限（无 GPU、bert-mini 底座下载失败、依赖缺失），不要静默降级：返回 PERMISSION_BLOCKED 或 CLARIFICATION_BLOCKED，附确切报错、已试命令、需要 Human 提供的内容。
- 交付前冒烟自检并写入 runtime/：重新加载 code/v1/model/ 权重对 dev.csv 推理，确认 macro-F1 与训练日志一致（证明推理入口与权重自洽）；再对每类至少 1 条构造样本推理，确认输出全部落在封闭 8 类且无解析失败。
- 记录 dev macro-F1、逐类 P/R/F1 及选择该 checkpoint 的理由。

【回报格式（最终消息末尾照抄字段名，Supervisor 用于记账与派发 Critic）】
STATUS: DONE 或 CLARIFICATION_BLOCKED 或 PERMISSION_BLOCKED 或 NOT_READY_FOR_JUDGE
VERSION: examples/simple_chinese_emo/code/v1
ENTRY_COMMAND:  Critic 在 eval.csv 上运行的确切单行命令
WEIGHTS: code/v1/model/ 权重文件清单或复现命令
DEV_METRICS: macro_f1 值 + 逐类 P/R/F1 摘要（仅 dev，不得含 eval 数字）
SELECTION: 用 dev 挑了什么（epoch/checkpoint/超参）
RISKS: 可能不达 0.85 或逐 label 0.70 的点
CALLS_USED: 本轮你消耗的 agent 推理调用次数

不要自行做 eval 评测，不要输出任何 eval 数字，不要 git commit。

预算台账：第 1 轮（上限 max_rounds=8），累计 agent 调用 0，本轮 builder=0 critic=0 judge=0。

Output:
Reconnecting... 1/5 (stream disconnected before completion: Transport error: network error: error decoding response body)

## 3. Builder Agent
Task:
Human 已批准开工（start 闸门通过，选项1：按 task.yaml 原值执行）。本轮产出 v1。

【目标】在封闭 8 类中文情绪标签集上离线微调中文 BERT 类分类器，使 examples/simple_chinese_emo/data/eval.csv 上的 macro-F1 尽量高。推理必须是本地权重离线运行，绝不调用 LLM。开工前先 cat examples/simple_chinese_emo/task.yaml 核对下述数值。

【参数（源自 task.yaml）】
- data.labels 封闭集，顺序即 label2id，不得增删改名：伤心, 关心, 厌恶, 平静, 开心, 惊讶, 生气, 疑问
- data.format=csv；data.fields=id/text/label
- train: examples/simple_chinese_emo/data/train.csv（4151 条的 60%，最小类 231 条）
- dev: examples/simple_chinese_emo/data/dev.csv（20%，最小类 77 条）
- eval: examples/simple_chinese_emo/data/eval.csv（834 条）——你严禁读取、探测或引用其任何数字
- 切分：按归一化文本分组、按标签分层，0.6/0.2/0.2，seed 7，min_per_class 20
- classifier.provider=train_from_scratch；classifier.base_model=bert-mini；classifier.python=python3（训练与推理统一用该解释器）
- stop.target_macro_f1=0.85（参照值，不是你的训练选择指标）；stop.min_label_pr=0.70（逐 label 验收线，由 Critic 在 eval 上判定）
- stop.max_rounds=8（唯一硬上限）；stop.no_improve_rounds=3（趋势参考）
- budget.max_llm_calls=200（全 run 共享）；budget.max_calls_per_round=20（每角色每轮各自一份；只统计 agent 推理调用，分类器训练与推理不计入）
- deliverable：enabled=true，require_validated=true，copy_weights=true，keep_versions=6，out_path=null，ckpt_path=null

【数据可见性（硬约束）】只允许读 train.csv 与 dev.csv。dev 仅用于训练阶段挑 epoch/checkpoint/loss/超参；不得把 dev 数字当最终成绩或宣称验收通过。不得对 eval.csv 做任何 head/wc/统计/试跑。评测由 Critic 独立完成。

【版本盘点】第一步 ls examples/simple_chinese_emo/code/。我已确认该目录不存在，故无基线，直接建 v1。若实测发现已有 code/v 目录，立即停止盖章并回报 CLARIFICATION_BLOCKED，列出发现的版本号与内容；任何情况下都不要删除或改写已有版本目录（清理只由 Human 决定）。

【交付物】全部落在 examples/simple_chinese_emo/code/v1/，必须包含：
1. proposal.md：底座选型与获取方式、tokenizer、max_seq_len、类别不均衡处理（先实测 train 各类分布再决定 class weight / focal 等，写明依据）、loss、优化器、lr、batch、epoch、早停策略、以及用 dev 挑模型的确切规则。
2. train.py：从 train.csv 训练，用 dev.csv 选 checkpoint，最终权重写入 code/v1/model/。
3. infer.py（或等价推理入口）：离线加载 code/v1/model/ 权重，读带 text 列的 csv，输出预测标签（建议附置信度）；不依赖网络与 LLM。
4. README.md：依赖与安装、下载底座权重、训练命令、复现权重命令（含耗时与硬件要求）、推理用法，并显式给出 ENTRY_COMMAND——Critic 在 eval.csv 上运行的确切单行命令，例如 python3 examples/simple_chinese_emo/code/v1/infer.py --input 输入csv --output 输出csv，写清占位符替换方式与退出码约定。
5. spec.md：输入输出契约（标签集与 label2id、csv 列名、模型 I/O 格式、权重哈希/参数量）、已知局限与风险（如 疑问/惊讶、平静/关心 易混）。
6. runtime/：训练日志、dev 上 macro-F1 与逐类 P/R/F1、最终配置快照、环境指纹（python/torch/transformers 版本）。
7. model/：可离线加载的权重与 tokenizer 文件。

【训练要求】
- 先做数据体检：train.csv 行数、各类分布、空文本/重复/长度异常；非法样本处理规则显式记录进 proposal.md 或 runtime/。
- 至少完整跑通一次训练并产出可用权重。若受限（无 GPU、bert-mini 底座下载失败、依赖缺失），不要静默降级：返回 PERMISSION_BLOCKED 或 CLARIFICATION_BLOCKED，附确切报错、已试命令、需要 Human 提供的内容。
- 交付前冒烟自检并写入 runtime/：重新加载 code/v1/model/ 权重对 dev.csv 推理，确认 macro-F1 与训练日志一致（证明推理入口与权重自洽）；再对每类至少 1 条构造样本推理，确认输出全部落在封闭 8 类且无解析失败。
- 记录 dev macro-F1、逐类 P/R/F1 及选择该 checkpoint 的理由。

【回报格式（最终消息末尾照抄字段名，Supervisor 用于记账与派发 Critic）】
STATUS: DONE 或 CLARIFICATION_BLOCKED 或 PERMISSION_BLOCKED 或 NOT_READY_FOR_JUDGE
VERSION: examples/simple_chinese_emo/code/v1
ENTRY_COMMAND:  Critic 在 eval.csv 上运行的确切单行命令
WEIGHTS: code/v1/model/ 权重文件清单或复现命令
DEV_METRICS: macro_f1 值 + 逐类 P/R/F1 摘要（仅 dev，不得含 eval 数字）
SELECTION: 用 dev 挑了什么（epoch/checkpoint/超参）
RISKS: 可能不达 0.85 或逐 label 0.70 的点
CALLS_USED: 本轮你消耗的 agent 推理调用次数

不要自行做 eval 评测，不要输出任何 eval 数字，不要 git commit。

预算台账：第 1 轮（上限 max_rounds=8），累计 agent 调用 0，本轮 builder=0 critic=0 judge=0。

Output:
v1 is fully sealed, trained, smoke-tested, and reproducible. Final report below.

I built a from-scratch Chinese mini/small-BERT (no base download, per `provider=train_from_scratch`), because a from-scratch **bert-mini plateaued at ~0.52 dev macro-F1** — far from 0.85 — which justified escalating to **bert-small** per the role rule. The recipe: char tokenizer + 2-stage training (MLM self-pretraining on train only, then 8-class fine-tune), sqrt class weights + label smoothing, cosine schedule, and a 3-seed logit ensemble selected purely on dev.

**Deliverables** (all in `examples/simple_chinese_emo/code/v1/`)
- `train.py` — regenerates `model/` from `train.csv`, fixed seeds, dev-only checkpoint selection (`train.py`).
- `predict.py` — offline entry: `id,predicted_label` (1:1 with input), `--ensemble/--probs/--device` (`predict.py`).
- Docs: `proposal.md`, `spec.md`, `runtime.md`, `README.md`; artifacts in `runtime/`; weights in `model/` (+ `model/ensemble/`).
- One-off analysis in `_scratch/` (data health, sweeps).

**Self-consistency / smoke** — reload `model/` → dev gives macro-F1 0.7853, exactly matching the training log; 11 edge inputs (incl. empty/blank/emoji) all land in the closed 8 labels with correct `平静` fallback; 10-row train smoke passes schema, order, and mps==cpu determinism. No eval.csv access at any point.

**STATUS: DONE**
VERSION: examples/simple_chinese_emo/code/v1
ENTRY_COMMAND: `python3 examples/simple_chinese_emo/code/v1/predict.py --input examples/simple_chinese_emo/data/eval.csv --output /tmp/v1_eval_pred.csv --device mps`
CHANGES: 首轮，无上一版。针对“从头训练容量不足”：bert-mini→bert-small + MLM 自预训练(20ep) + 修复因子化相对位置注意力 einsum bug(序不敏感) + cosine + sqrt类权重 + label-smoothing + 3-seed集成。
WEIGHTS: `code/v1/model/pytorch_model.pt` + `ensemble/seed7.pt,seed42.pt,seed2026.pt` (~18MB each; sha256[:16] ac2a7eff/6ec747ea/e746404c/ce0d7dac) + `vocab.json/label_map.json/model_meta.json`；复现命令见上。
DEV_METRICS: macro_f1=**0.7853** acc=0.7892（3-seed集成）。逐类 P/R/F1：伤心.818/.835/.827、关心.776/.804/.790、厌恶.785/.765/.775、平静.765/.809/.786、开心.833/.890/.861、惊讶.807/.758/.781、生气.865/**.610**/.715、疑问**.681**/.831/.749。
SELECTION: 仅用 dev 挑每-seed-best-epoch（seed7→ep27, seed42→ep32, seed2026→ep36）、主模型、config=small、lr5e-4、cosine、ce_ls(0.05)+sqrt 权重、3-seed 集成。
TRAIN_CV: 模型选择指标=dev 集成 macro-F1 0.7853（首版，无前序对比；单seed最高 0.7691，集成+0.016）。
RISKS: dev 上 **生气 recall 0.61**、**疑问 precision 0.68** 已低于 0.70 验收线，eval 大概率同样吃紧；主要混淆 生气↔厌恶、平静↔关心、惊讶↔开心；dev 0.7853 距 eval 目标 0.85 仍有 ~0.06+ 缺口（从头训练 + 标注噪声共同限制）。
CALLS_USED: agent≈14（含两次断线重连的同轮续跑；分类器训练/推理不计入）
NEXT_FOCUS: 若 Critic 点名 生气/疑问 混淆——用 train 做针对性重平衡/增强 + 推理期 logit 校正；继续增大集成 seed 数与 pretrain epoch；尝试 bert-base-small（d_model 更大）；引入 focal / logit-adjustment 处理少数类；必要时评估“从头训练”是否是达到 0.85 的根本瓶颈并回报 Supervisor 走 Human 决策。

## 4. Critic Agent
Task:
你是 Critic。对 Builder 刚盖章的 v1 做全量 eval 评测并错误归因。先 cat examples/simple_chinese_emo/task.yaml 核对数值。

【评测对象】VERSION: examples/simple_chinese_emo/code/v1
Builder 报告的推理入口（务必先读 code/v1/README.md 确认确切命令与参数，若 README 与此不一致以 README 为准）：
ENTRY_COMMAND: python3 examples/simple_chinese_emo/code/v1/predict.py --input examples/simple_chinese_emo/data/eval.csv --output /tmp/v1_eval_pred.csv --device mps
若 mps 不可用，按 README 说明改 --device cpu 重跑（分类器推理不计入 LLM 预算）。

【数据可见性（硬约束）】你只能读 examples/simple_chinese_emo/data/eval.csv 与 code/v1/ 下的代码/权重/文档。严禁读取、探测、打分 dev.csv 或 train.csv；dev 不参与你的裁决也不写进报告。绝不调用 LLM 做分类——分类结果必须来自 v1 的离线推理输出。

【评测集】eval.csv（834 条，字段 id,text,label；封闭 8 类：伤心, 关心, 厌恶, 平静, 开心, 惊讶, 生气, 疑问）。

【必须产出（全量 eval 数字，不可抽样代替整体指标）】
1. 运行 ENTRY_COMMAND 得到 /tmp/v1_eval_pred.csv，校验：行数与 eval 一致、id 一一对应、无解析失败、预测标签全部落在封闭 8 类内（越界即记 safety 失败）。
2. 用 eval.csv 真值 + 预测，计算并报告：
   - 整体 macro-F1（保留 4 位）与 accuracy。
   - 8 个标签逐一的 precision / recall / F1（完整表格）。
   - 混淆矩阵，并列出 top 混淆对及其计数。
3. 判定两条验收线（数值取自 task.yaml）：
   - 整体 goal：macro-F1 ≥ stop.target_macro_f1（0.85）？给出实际值与差值。
   - 逐 label：stop.min_label_pr（0.70）——8 个标签 precision 与 recall 是否全部 ≥ 0.70？逐个列 PASS/FAIL，指出低于线的标签与缺口（Builder 在 dev 上预警 生气 recall 与 疑问 precision 可能不达标，请在 eval 上独立证实或证伪）。
   - 安全项：标签越界、解析失败率、空/异常文本处理、是否有任何 eval→dev/train 泄漏迹象、是否离线（无 LLM/网络）。
4. evalStatus：当且仅当 整体 goal + 逐 label + 安全 三项全通过时判 PASS，否则 FAIL。这是唯一能采纳/交付的条件（require_validated=true）。
5. 错误归因：从 eval 错例中按 feedback_max_samples=300 上限抽样（min(300, 全部错例)），给出主要失败模式与可执行改进建议（哪些类混淆、是否类别不均衡、是否少数类召回低、是否可从 loss/重平衡/集成/logit 校正入手）。只依据 eval 与 v1 代码，不引用 dev 数字。

【回报格式（最终消息末尾照抄字段名，Supervisor 用于派发 Judge）】
STATUS: DONE 或 CLARIFICATION_BLOCKED 或 PERMISSION_BLOCKED
VERSION: examples/simple_chinese_emo/code/v1
EVAL_STATUS: PASS 或 FAIL
MACRO_F1: <值>
ACCURACY: <值>
PER_LABEL: <8 类 P/R/F1 全表>
GOAL_CHECK: macro-F1 vs 0.85 → PASS/FAIL（差值）
LABEL_CHECK: 逐 label 0.70 → PASS/FAIL（列出未达标标签及缺口）
SAFETY_CHECK: PASS/FAIL（标签越界数、解析失败率、离线确认）
TOP_CONFUSIONS: <混淆对>
FEEDBACK: <给 Builder 下一轮的改进建议>
CALLS_USED: <本轮你消耗的 agent 推理调用次数>

不要修改任何文件，不要 git commit，不要碰 dev.csv/train.csv。若缺权重/依赖/eval 读取权限导致跑不起来，返回 PERMISSION_BLOCKED 并附确切报错。

预算台账：第 1 轮（上限 max_rounds=8），累计 agent 调用 14，本轮 builder=14 critic=0 judge=0。

Output:
All diagnostics complete. No files in `code/` or `data/` were modified; I regenerated predictions myself and did not reuse any pre-existing eval-pred file. Compiling the report.

---

Full eval run done on v1. Headline: **macro-F1 0.7963 / accuracy 0.7998** on all 834 eval rows — clean and offline, but **FAIL** on both the global target (0.85) and the per-label line (生气 recall, 疑问 precision). Builder's dev warnings are independently confirmed on eval.

**What I ran**
- Entry: `python3 examples/simple_chinese_emo/code/v1/predict.py --input examples/simple_chinese_emo/data/eval.csv --output /tmp/v1_eval_pred.csv` (README `ENTRY_COMMAND`; `--device auto` → CPU since **MPS unavailable here**; the `--device mps` the Supervisor quoted would raise in this env — README is correct).
- Also `--probs --topk 8` → `/tmp/v1_eval_pred_probs.csv` for calibration/attribution. Eval: `/Users/linus/work/gitlab/maspl/examples/simple_chinese_emo/data/eval.csv`; version `code/v1`.
- Checks: 834/834 rows, `id` strictly 1:1 and same order; `emptyPredictions=0`, `outOfLabelset=0`; no parse failures; fully offline, no LLM/network. ECE=0.0281 (well calibrated).
- Leakage scan: `train.py` loads only `train.csv`/`dev.csv` (train.py:210-211); training tensors come from train, dev only for eval. No eval→dev/train leak; eval macro (0.796) even slightly above dev (0.785), consistent with a clean holdout.

**整体指标 (全量 eval, 真实数字)**
- macro-F1 = **0.7963**; accuracy = **0.7998** (667/834).
- 目标 0.85 → 差距 **-0.0537** → FAIL.

**逐 label P/R/F1 + support**
| label | P | R | F1 | support | pred |
|---|---|---|---|---|---|
| 伤心 | 0.8710 | 0.8265 | 0.8482 | 98 | 93 |
| 关心 | 0.8468 | 0.8393 | 0.8430 | 112 | 111 |
| 厌恶 | 0.7500 | 0.7778 | 0.7636 | 81 | 84 |
| 平静 | 0.7770 | 0.8156 | 0.7958 | 141 | 148 |
| 开心 | 0.8319 | 0.8390 | 0.8354 | 118 | 119 |
| 惊讶 | 0.8155 | 0.8400 | 0.8276 | 100 | 103 |
| 生气 | 0.8171 | **0.6321** | 0.7128 | 106 | 82 |
| 疑问 | **0.6809** | 0.8205 | 0.7442 | 78 | 94 |

- 最弱两类：**生气 (F1 0.7128)**、**疑问 (F1 0.7442)**。
- 未达 `min_label_pr=0.70`:**生气 recall 0.632**(缺口 -0.068)、**疑问 precision 0.681**(缺口 -0.019)。其余 6 类 P/R 全部 ≥0.75。无任一类预测数为 0。

**混淆矩阵 (行=gold,列=pred)**
```
gold\pred 伤心 关心 厌恶 平静 开心 惊讶 生气 疑问
伤心       81   2   3  10   0   0   0   2
关心        2  94   0   4   3   1   1   7
厌恶        1   1  63   6   3   0   6   1
平静        7   7   4 115   3   0   0   5
开心        0   1   1   4  99   7   5   1
惊讶        0   0   2   4   6  84   1   3
生气        1   3  10   2   5   7  67  11
疑问        1   3   1   3   0   4   2  64
```
Top 混淆对：生气→疑问 11、生气→厌恶 10、伤心→平静 10、生气→惊讶 7、开心→惊讶 7、平静→关心 7、平静→伤心 7、关心→疑问 7。

**错误归因 (167 错例全量,≤300 上限)**
- 生气 (39错): 疑问11 / 厌恶10 / 惊讶7 / 开心5。触发点=反问句("为什么每次都是我最后一个被通知?" ev_r128/r137/r267)、被辜负式抱怨("完全偏袒对方" ev_r314)、"竟然/居然/天啊!"惊愕措辞(ev_r197/r207)。P 高达 0.817 → 判成生气时对,但常"不敢"判生气。
- 疑问 (30 误入=FP): 来自 生气11 / 关心7 / 平静5 / 惊讶3。触发点=任何带"?"的句式被吸进疑问;关心"还好吗?/伤口还疼吗?"(ev_r1230/r1326)、平静假设问"你认为…?"(ev_r47/r113)被误判疑问。疑问 gold 96% 含"?/？"→模型学到"问号→疑问"捷径。R 0.820 正常,是精度问题。
- 次要:伤心↔平静 10(低落陈述无强情绪词 ev_r271/r309)、厌恶↔生气 6+6(贬损 ev_r1485/r1500)。

**脚本审查**
- 标签映射 task.yaml = common.py:16 = model/label_map.json,一致 ✓。
- 集成=mean-softmax,predict.py:103-105 与 train.py:120 完全一致 ✓;max_len=96 训练/推理同源(meta),train/dev len_gt_96=0、eval 亦无截断丢失 ✓;seeds 固定、可复现 ✓;无网络/LLM ✓。
- 无实质脚本缺陷。异常项:生气 pred(82)<support(106)、疑问 pred(94)>support(78)——方向性偏差(疑问当标点吸铁、生气保守),非类别塌陷,与混淆故事一致。dev0.785 vs eval0.796 无异常落差。

**判定**
- GOAL: FAIL(0.7963 vs 0.85,差 0.0537)。LABEL: FAIL(生气 R 0.632、疑问 P 0.681)。SAFETY: PASS(越界0/解析失败0/离线确认)。→ **evalStatus = FAIL**(三项需全过)。
- 提示:仅靠推理期调阈值/logit 校正救不动(见 sim)。若走 logit-adjustment 须**撤掉** loss 层 sqrt 权重(类别先验只补一次,现已用在损失层);且疑问已**过预测**,logit-adjustment 抬升稀有类反会加剧疑问 FP,方向相反,不建议。

**下一轮优先级 (≤3)**
1. 疑问 precision:数据+推理双修。清洗/增广 train 中"带问号但非疑问"边界(关心=询问近况、平静=假设问),并在 **dev** 上选疑问触发阈值压过预测。预期 疑问 P 0.681→~0.72。
2. 生气 recall:针对 生气↔疑问(反问)、生气↔厌恶(抱怨)做 train-only 定向增强/难例挖掘 + focal,不叠加新类先验。预期 生气 R 0.632→0.68-0.70。
3. 容量是天花板:sim 显示调阈值最高仅 macro≈0.80,残余为语义混淆。建议加长 MLM 预训练 / 提 `d_model` / 增 seed 集成。若 v2-v3 仍 plateau <0.83,请上报 Human:`train_from_scratch` 与 0.85 目标存在张力。

STATUS: DONE
VERSION: examples/simple_chinese_emo/code/v1
EVAL_STATUS: FAIL
MACRO_F1: 0.7963
ACCURACY: 0.7998
PER_LABEL: 伤心 P.8710/R.8265/F.8482 sup98; 关心 .8468/.8393/.8430 sup112; 厌恶 .7500/.7778/.7636 sup81; 平静 .7770/.8156/.7958 sup141; 开心 .8319/.8390/.8354 sup118; 惊讶 .8155/.8400/.8276 sup100; 生气 .8171/**.6321**/.7128 sup106; 疑问 **.6809**/.8205/.7442 sup78 (empty=0, outOfLabelset=0)
GOAL_CHECK: macro-F1 0.7963 vs 0.85 → FAIL (差 -0.0537)
LABEL_CHECK: FAIL → 未达标: 生气 recall 0.6321 (缺 -0.0679); 疑问 precision 0.6809 (缺 -0.0191)。其余6类 P/R 全 ≥0.70
SAFETY_CHECK: PASS (标签越界0, 解析失败0, 空预测0, 离线无LLM/网络确认, 无 eval→dev/train 泄漏迹象, ids 1:1)
TOP_CONFUSIONS: 生气→疑问(11), 生气→厌恶(10), 伤心→平静(10), 生气→惊讶(7), 开心→惊讶(7), 平静→关心(7), 平静→伤心(7), 关心→疑问(7)
FEEDBACK: 1) 疑问 P: 清洗/增广 train "带问号但非疑问"(关心近况问、平静假设问)+ 在 dev 上选疑问触发阈值; 2) 生气 R: 反问句↔疑问、抱怨↔厌恶做 train-only 难例增强+focal,勿叠加类先验(sqrt 已用); 3) 容量: 加长 MLM 预训练/提 d_model/增 seed——sim 证明纯阈值救不动,残差是语义混淆。注意: 若换 logit-adjustment 须移除 loss 层 sqrt 权重,且疑问已过预测,不宜再抬稀有类先验。
CALLS_USED: 16

补充给 Supervisor 的环境事实:本机 **MPS 不可用**,README 的 `--device auto` 正确(自动落 CPU,16s 跑完);Supervisor 派单里的 `--device mps` 在此环境会报错,请以 README 为准。另 `/tmp` 有 Dec 11/14 遗留的 `*_v1/_v2_eval_pred.csv`(早于 code/v1 生成),我未复用,全部重跑。

## 5. Judge Agent
Task:
你是 Judge。仅依据 Critic 报告的全量 eval 数字 + 轮次与预算台账裁决 v1。你绝不读取或打分 dev.csv/train.csv，dev 不参与裁决；也不要自己跑 eval——用下面 Critic 给的数字。

【验收线（task.yaml）】stop.target_macro_f1=0.85；stop.min_label_pr=0.70（8 类 precision 与 recall 全达标）；安全项。三项全过 = evalStatus=PASS。deliverable.require_validated=true：只有 PASS 的版本可采纳/交付。stop.max_rounds=8（硬上限）；stop.no_improve_rounds=3（趋势参考）。budget.max_llm_calls=200（全 run 共享）；budget.max_calls_per_round=20（每角色每轮各自一份）。

【Builder v1 关键输出】STATUS DONE；VERSION code/v1；离线中文 small-BERT（从头训练，MLM 自预训练 + 8 类微调 + 3-seed 集成）；dev macro-F1=0.7853（仅训练阶段选模型用）；Builder 自评风险提示：从头训练容量 + 标注噪声可能是达 0.85 的根本瓶颈，必要时走 Human 决策。

【Critic v1 全量 eval 数字（834 行，独立复跑，未复用遗留文件）】
EVAL_STATUS: FAIL
MACRO_F1: 0.7963（vs 0.85 → 差 -0.0537 → GOAL FAIL）
ACCURACY: 0.7998
逐 label（P/R/F1/sup）：伤心 .871/.827/.848/98；关心 .847/.839/.843/112；厌恶 .750/.778/.764/81；平静 .777/.816/.796/141；开心 .832/.839/.835/118；惊讶 .816/.840/.828/100；生气 .817/**.632**/.713/106；疑问 **.681**/.821/.744/78
LABEL_CHECK: FAIL（生气 recall 0.6321 缺 -0.068；疑问 precision 0.6809 缺 -0.019；其余 6 类 P/R 全 ≥0.70）
SAFETY_CHECK: PASS（标签越界 0、解析失败 0、空预测 0、离线无 LLM/网络、无 eval→dev/train 泄漏、ids 1:1；ECE 0.0281）
TOP_CONFUSIONS: 生气→疑问(11)、生气→厌恶(10)、伤心→平静(10)、生气→惊讶(7)、开心→惊讶(7)、平静→关心(7)、平静→伤心(7)、关心→疑问(7)
Critic 归因要点：1) 疑问 precision——带问号却非疑问（关心近况问、平静假设问）被吸入，疑问已**过预测**；2) 生气 recall——反问句↔疑问、抱怨↔厌恶，判对率高但不敢判生气；3) 容量天花板——Critic 模拟证明纯调阈值/logit 校正最高仅 macro≈0.80，残差是语义混淆；若上 logit-adjustment 须撤 loss 层 sqrt 类权重（先验已用过），且疑问不宜再抬稀有类先验（方向相反）。

【预算与轮次台账】第 1 轮（max_rounds=8），累计 agent 调用 30（builder 14 + critic 16，judge 你本次从 0 起计），本轮 builder=14 critic=16 judge=?。均在 max_calls_per_round=20 之内；全 run 共享上限 200。注意：Builder 曾因网络断线同轮续跑（计入 14）。

【你的裁决】给 SATISFIED / NOT_SATISFIED / NEED_HUMAN 之一，附简洁理由：
- v1 明确 evalStatus=FAIL（整体 + 逐 label 双未达，安全通过），不可采纳/交付。若判 NOT_SATISFIED，给出给 Builder v2 的具体、可执行指令（对齐 Critic 三项优先级：疑问 precision 边界清洗+dev 选阈值、生气 recall train-only 难例增强+focal 且不叠加类先验、容量提升；提醒 logit-adjustment 需撤 sqrt 的约束）。
- 若你判断 0.85 目标与 train_from_scratch 存在结构性张力、继续跑轮次性价比低（当前才第 1 轮、距上限 8 轮尚远、预算充裕，且尚未触发连续 3 轮无提升），一般应先 NOT_SATISFIED 继续迭代；只有你认为应立即让人介入定夺时才 NEED_HUMAN。

【回报格式】VERDICT: SATISFIED | NOT_SATISFIED | NEED_HUMAN
REASON: <基于 eval 数字的理由>
INSTRUCTIONS_FOR_BUILDER: <若 NOT_SATISFIED，给 v2 的具体指令；否则写 无>
HUMAN_QUESTION: <若 NEED_HUMAN，写要转给 Human 的问题；否则写 无>
CALLS_USED: <本轮你消耗的 agent 调用次数>

不要修改文件，不要 git commit，不要碰 dev.csv/train.csv。

预算台账：第 1 轮（上限 max_rounds=8），累计 agent 调用 30，本轮 builder=14 critic=16 judge=0。

Output:
{"decision":"NOT_SATISFIED","reason":"metrics: macro_f1=0.7963, accuracy=0.7998; round: 1/8; adoptedVersion: none; requiredAction: improve_model. Critic 在全量 eval（834 行，独立复跑，emptyPredictions=0、outOfLabelset=0、离线无 LLM/网络、无 eval→dev/train 泄漏、ids 1:1、ECE 0.0281）报 evalStatus=FAIL：整体 macro-F1 0.7963 距 0.85 差 -0.0537（GOAL FAIL），逐 label 有 生气 recall 0.6321（缺 -0.0679）与 疑问 precision 0.6809（缺 -0.0191）未达 0.70（LABEL FAIL），仅 SAFETY 通过。三项未全过，require_validated=true 下 v1 不可采纳/交付。台账合规：第 1/8 轮，累计 30 调用，builder=14 critic=16 均 <20，未触及 max_rounds、连续 3 轮无提升或预算上限，且无 Critic/Judge 读取 dev.csv 或 Builder 接触 eval.csv 的迹象，故继续迭代而非升级 Human。","modificationDirection":"按 Critic 优先级，且优先修两类缺陷再谈容量：1) 疑问 precision（最需先做）：清洗/增广 train 中『带问号却非疑问』边界样本（关心询问近况如『还好吗？』、平静假设问如『你认为…？』），并仅在 dev 上选疑问触发阈值压其过预测（gold 96% 含 ?/？，模型学到『问号→疑问』捷径）；2) 生气 recall：针对 生气↔疑问（反问句）、生气↔厌恶（抱怨）做 train-only 难例增强 + focal，不叠加新类先验；3) 容量提升：加长 MLM 预训练 / 提 d_model / 增 seed 集成——Critic 模拟证明纯调阈值/logit 校正最高仅 macro≈0.80，残差是语义混淆。硬约束：若改用 logit-adjustment 必须先撤 loss 层 sqrt 类权重（先验已用一次），且疑问已过预测、不宜再抬稀有类先验（方向相反）。训练样本只能来自 train，dev 仅用于挑选。","instructionToSupervisor":"派 Builder v2 按上述三项优先级修订：先做 疑问 precision 边界清洗+dev 选阈值、再做 生气 recall train-only 难例增强+focal（不叠类先验）、并行提升容量；产出 code/v2 后重派 Critic 在全量 eval 上独立复跑评测。记账：本轮 judge 消耗 1 次调用。"}


Follow your role prompt and return your result to Supervisor.