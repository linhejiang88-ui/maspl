# agent-orchestration Specification

## Purpose

定义 MASPL Runtime 四角色调度循环的可观察行为：角色配置如何解析、如何派发、何时向人提问、如何校验 Judge 判定、以及一次运行如何结束。本 delta 补上角色 prompt 的复用与编排契约。

## ADDED Requirements

### Requirement: 角色 prompt 可复用编排

roles 配置 MUST 支持以引用方式取得角色 prompt，使同一份角色正文可被多个编排复用：每个角色块 MAY 用 `role`、`promptFile`、`promptPrepend`、`promptPrependFile`、`promptAppend`、`promptAppendFile` 声明 prompt 来源，顶层 MAY 用 `rolesDir` 指定引用基准目录。

基座来源 MUST 是 `prompt`（内联）、`role`、`promptFile` 三者之一且仅一个；同时出现 MUST 报错并列出实际冲突的键，MUST NOT 按优先级静默择一。`role: <name>` MUST 等价于 `promptFile: <name>/prompt.md`，展开结果逐字相同。

prompt 的物化 MUST 保持字节级可预期：无任何片段时，基座文件内容 MUST 逐字作为最终 prompt（含其原有的结尾换行）；存在 `prepend` / `append` 片段时，各部分 MUST 去除首尾空白后按 `prepend → 基座 → append` 的顺序以空行拼接。物化结果去空白后为空 MUST 报错。被引用的文件缺失、不可读 MUST 报错并在错误信息中给出解析后的绝对路径，MUST NOT 回退为空 prompt 或内置默认正文——空 prompt 会让角色在没有纪律的情况下跑完整轮且日志无异常。

`promptFile` 与两个 `*File` 键 MUST 相对 `rolesDir` 解析，`rolesDir` MUST 相对该 roles 文件所在目录解析；`..` MUST 被允许，绝对路径与 `~` 前缀 MUST 被拒绝。`rolesDir` 缺省 MUST 为随包内置角色目录，且 MUST 由配置模块自身位置推导，MUST NOT 依赖进程当前目录。

角色块内的未知键 MUST 报错（含角色名、未知键名与允许键列表），MUST NOT 静默剥离后继续。`runtime` 块的宽松度不变。

同步解析入口 `parseRolesConfig` MUST 只接受已物化（含非空 `prompt`）的文档；收到仍带引用键的文档 MUST 报"引用未经加载器解析"类错误，MUST NOT 报成 `prompt is required`。

编排 MUST NOT 改变 Runtime 行为契约：物化后的 `RolesConfig.prompt` 仍是非空字符串，两个 backend adapter 取用 prompt 的方式 MUST 保持不变。

#### Scenario: preset 直接复用角色库

- **GIVEN** `src/roles/agentroles/agentroles_simple_chinese_emo.yaml` 的四个角色块都只以引用（`role:` 或 `promptFile:` 指向角色库内的变体文件）取得 prompt，其余全是编排参数
- **WHEN** 以该文件运行 `maspl run`
- **THEN** 每个角色的 prompt 等于其引用文件（如 `src/roles/builder/train_bert_builder_prompt.md`）的正文
- **AND** `backend` / `model` / `tools` / `permissionMode` / `runtime` 按该文件的编排值生效

#### Scenario: 追加片段只补项目约定

- **GIVEN** 某角色块写 `role: critic` 与 `promptAppend: "本项目 eval.csv 只由 Critic 读取。"`
- **WHEN** 加载该配置
- **THEN** 最终 prompt 为 `src/roles/critic/prompt.md` 正文、空行、追加片段
- **AND** Runtime 不因追加内容改变对 Critic 输出的校验方式

#### Scenario: 基座来源冲突

- **WHEN** `builder` 块同时含 `role: builder` 与内联 `prompt`
- **THEN** 加载报错并点名 `builder` 与这两个键
- **AND** 运行不开始，不产生 run 目录

#### Scenario: 引用文件不存在

- **WHEN** `promptFile: builder/typo.md` 指向不存在的文件
- **THEN** 报错信息含解析后的绝对路径
- **AND** MUST NOT 以空 prompt 启动 Builder

#### Scenario: 未解析引用直接进入同步解析

- **WHEN** 把仍含 `role:` 的文档直接交给 `parseRolesConfig`
- **THEN** 报错指明该引用需经 `loadRolesConfig` 解析
- **AND** 不报成 `prompt is required`

#### Scenario: 绝对路径引用被拒绝

- **WHEN** `promptFile` 的值为 `/tmp/builder.md`
- **THEN** 加载报错说明只接受相对引用
- **AND** 不读取该路径

#### Scenario: 示例配置保持内联自包含

- **GIVEN** `examples/*/agentroles.yaml` 的角色块只有内联 `prompt`
- **WHEN** 加载任一示例配置
- **THEN** 解析路径不读取 `src/roles/` 下任何文件
- **AND** 配置内容与其改写前逐字一致

### Requirement: 内置角色库随包分发

构建产物 MUST 包含 `src/roles/` 下的角色 prompt 与 preset（`.md` 与 `.yaml`），路径与源目录结构一致。从构建产物运行 MUST 能解析引用内置角色的配置。

#### Scenario: 构建后从 dist 运行

- **GIVEN** 执行 `npm run build`
- **WHEN** 以 `node dist/cli.js run -r agentroles.yaml` 启动
- **THEN** 四个角色的 prompt 从 `dist/roles/<role>/prompt.md` 解析成功
- **AND** 不因缺角色文件而失败

## MODIFIED Requirements

### Requirement: 随包角色配置描述直接执行

随包发布的角色配置（内置角色 prompt、根目录 `agentroles.yaml`、`src/roles/agentroles/` 下的 preset、示例配置）MUST NOT 出现 `PLAN_ONLY` / `EXECUTE_APPROVED_PLAN` 模式指令，MUST 描述"直接执行、完成前给出真实验证证据"。

默认角色的 prompt 正文 MUST 只有 `src/roles/<role>/prompt.md` 一处来源，根目录 `agentroles.yaml` 作为默认编排引用它们；除明确自包含的示例配置外，MUST NOT 在别处保留同一角色正文的第二份副本——通用角色纪律的修改 MUST 只改角色库一处即对所有引用它的 preset 生效。

#### Scenario: 根目录默认模板

- **WHEN** 读取仓库根目录的 `agentroles.yaml`
- **THEN** 内容不含 `PLAN_ONLY` 字样
- **AND** orchestrator prompt 仍保留向人确认范围与风险的指引
- **AND** 其四个角色块以引用取得 prompt，不再内联正文

#### Scenario: 修改通用纪律只改一处

- **GIVEN** 某个 preset 的 `critic` 块写 `role: critic`
- **WHEN** 修改 `src/roles/critic/prompt.md` 的正文
- **THEN** 该 preset 下次加载即用新正文
- **AND** 无需在该 preset 中同步修改任何 prompt 文本

#### Scenario: CLI 不再生成角色配置

- **WHEN** 用户运行 `node dist/cli.js init-roles`
- **THEN** CLI 报未知命令并以非零状态退出
