# Tasks

## 1. 角色正文落盘（先搬文本，与解析层同批提交）

- [x] 1.1 从根 `agentroles.yaml` **逐字**抽出四段 prompt 正文，写入 `src/roles/supervisor/prompt.md`、`src/roles/builder/prompt.md`、`src/roles/critic/prompt.md`、`src/roles/judge/prompt.md`。只去 YAML 块标量的缩进，不改一个字（含 `agentroles.yaml:81-87` 与 `:212-218` 的 "Project deliverables" 段、`agentroles.yaml:226-234` 的三段 `{"decision":...}` 示例、`:170-173` Critic 收尾段）；验证：`node -e` 脚本对旧文件（`git show HEAD:agentroles.yaml`）解析出的 `prompt` 与 `.md` 文件内容逐字相等，四个角色各比一次
- [x] 1.2 根 `agentroles.yaml` 的四个角色块把 `prompt:` 换成 `role: <角色名>`，其余键（`backend` / `model` / `permissionMode` / `description` / `tools` / `sandboxMode`）与 `runtime` 块一字不动；顶部注释写明"prompt 正文见 `src/roles/`"；验证：`rg -n "^  prompt: \|" agentroles.yaml` 零命中，`rg -n "role: (supervisor|builder|critic|judge)" agentroles.yaml` 四条命中
- [x] 1.3 新增 `src/roles/README.md`：引用语法（六个键 + `rolesDir`）、基座三选一互斥、`role:` 简写展开式、拼接顺序、"怎么写一个新 preset"最小样例、以及"任务级约定走 `promptAppendFile`，MUST NOT 复制整段角色 prompt"这条纪律；验证：文中每个键名都能在 `src/config/roles.ts` 的白名单里找到，无孤立说明

## 2. 解析层（`src/config/roles.ts`）

- [x] 2.1 新增 `builtinRolesDir()`：`fileURLToPath(new URL("../roles/", import.meta.url))`，MUST NOT 依赖 `process.cwd()`；验证：`test/roles-refs.test.ts` 用 `import.meta.url` 推导值断言命中 `src/roles/`，且 `process.chdir` 到别处后同值
- [x] 2.2 新增 `roleRefKeys` 白名单与 `assertRoleKeys(role, block)`：允许集 = 既有 `prompt` `backend` `model` `maxTurns` `tools` `permissionMode` `sandboxMode` `outputSchema` `description` + 新增 `role` `promptFile` `promptPrepend` `promptPrependFile` `promptAppend` `promptAppendFile`，覆盖 `supervisor` / `builder` / `critic` / `judge` / `main` / `reviewer`；未知键报错文案含角色名、未知键名、允许列表；验证：`test/roles-refs.test.ts` 断言 `promptFlie` 被拒且错误串含 `promptFile`，`runtime` 块未知键仍按现状放行
- [x] 2.3 实现基座互斥校验：`prompt` / `role` / `promptFile` 同时出现即抛错并列出实际出现的键；三者皆无时报 `Invalid <source>: <role> requires one of prompt, role, promptFile`；验证：断言 `role` + `prompt` 并存抛错且信息含两个键名，`role` + `promptFile` 并存同样抛错
- [x] 2.4 实现 `resolvePromptSource()`：路径基准 = `rolesDir`（缺省 `builtinRolesDir()`，显式值相对该 yaml 所在目录）；拒绝绝对路径与 `~` 开头；`..` 允许；文件缺失/不可读/拼完去空白为空 → 抛错并给出解析后的绝对路径，错误串 MUST NOT 出现"回退到默认 prompt"之类措辞；验证：断言四条各有独立用例（含 `/tmp/x.md`、`~/x.md`、不存在的 `../roles/builder/nope.md`、指向空文件的 `promptFile`）
- [x] 2.5 拼接实现：无片段时基座**逐字**使用（保留 YAML 块标量原有的结尾换行，保 §6.1 字节级零变化）；有片段时 `[prepend, base, append].map(trim).filter(nonEmpty).join("\n\n")`；验证：断言 `role: judge` 与 `promptFile: judge/prompt.md` 结果逐字相等；无片段时物化结果与旧内联 prompt 逐字相等（含结尾换行）；`promptAppend: "EXTRA"` 出现在正文之后且以空行分隔；`promptPrepend` + `promptAppend` 同时给出时顺序为 prepend → base → append
- [x] 2.6 `loadRolesConfig(path)` 改为返回 `{ roles, sources, rolesHash }`：先跑 2.2–2.5 物化（把 ref 键换成 `prompt`、删除 ref 键），再调既有 `parseRolesConfig`；`sources` 含入口与全部被引用文件（绝对路径 + 配置里写的相对引用值，按绝对路径去重）；验证：`test/roles-refs.test.ts` 断言加载根配置得到 5 个 source（入口 + 4 个 prompt 文件）
- [x] 2.7 `parseRolesConfig(raw, source)` 保持同步与既有行为，新增前置守卫：文档中任一角色块仍带 `role` / `promptFile` / `prompt*pend*` 键即抛错（点名角色与键），MUST NOT 依赖 zod 剥离未知键后的 `prompt is required`；验证：断言直接把引用式根文件喂 `parseRolesConfig` 报的是"must be resolved by loadRolesConfig"而不是 `prompt is required`
- [x] 2.8 `src/types.ts`：`RolesConfig` 与 `AgentRole` 一字不改（`prompt` 仍是物化后的非空 string），新增 `export type RolesSource = { ref: string; path: string; hash: string }` 与 `LoadedRoles = { roles: RolesConfig; sources: RolesSource[]; rolesHash: string }`；验证：`npm run typecheck` 通过且 `src/codex/adapter.ts` `src/claude/adapter.ts` 零改动

## 3. 指纹与恢复身份

- [x] 3.1 指纹算法落进 `loadRolesConfig`：`sha256(sort(["agentroles.yaml\0"+sha(entry), ...sources.map(s => s.ref + "\0" + sha(content))]).join("\n"))`，键用配置里写的相对引用值，MUST NOT 出现绝对路径或 `process.cwd()`；验证：`test/roles-refs.test.ts` 断言同一配置在两个不同 cwd 下指纹相同；把 `src/roles/builder/prompt.md` 复制成 `builder/alt.md` 并把 `promptFile` 指过去后（内容相同）指纹变化
- [x] 3.2 `src/run.ts:61-63` 改走 `loadRolesConfig`，删除本地 `readFile` + `createHash(raw)`；`validateResume`（`src/run.ts:163`）与 `createRunState` 调用点签名不变；验证：`npm run typecheck` 通过；`test/run-options.test.ts` 与 `test/orchestration-loop.test.ts` 全绿
- [x] 3.3 `src/orchestration/state.ts` 的 `RunIdentity` 增可选 `rolesSources?: string[]`（相对引用值列表），写入快照 `identity`；`replayRunState` 缺字段按空处理，MUST NOT 判为不一致；`src/tools/interactive-shell.ts` 的 `describeState` 增一行显示读了哪些角色文件；验证：`test/run-state.test.ts` 断言手写无 `rolesSources` 的旧快照能正常重放且 `state show` 不崩；新 run 快照含 5 条来源
- [x] 3.4 编辑被引用 prompt 后拒绝自续：验证：`test/run-state.test.ts` 构造一个用引用式配置创建的 run，追加一行到 `src/roles/critic/prompt.md` 的临时副本（用 fixture 目录，不改仓库正文）后断言 `validateResume` 报 "roles fingerprint" 差异

## 4. preset

- [x] 4.1 新增 `src/roles/agentroles/agentroles_simple_chinese_emo.yaml`：四个角色以 `promptFile` 引用任务变体（见第 8 组），**不写 `promptAppend*`**；编排值取自 `examples/simple_chinese_emo/agentroles.yaml` 的同名键（`backend: codex`、`model: inherit`、`permissionMode: plan/acceptEdits/plan`、`builder.sandboxMode: danger-full-access`、各角色 `tools` 列表、`runtime.maxTurns: 45`、`runtime.requireUpstreamOutput: true`、`runtime.timeoutMs: 1800000`、`runtime.allowedTools`），不写 `rolesDir`（靠缺省命中内置角色目录）；验证：`loadRolesConfig` 该 preset 得到 5 个 source，各角色 prompt 与对应变体文件逐字相等
- [x] 4.2 preset 里 `description` 逐角色重写为"编排事实"（模型、是否只读、评审对象），MUST NOT 复述角色纪律；验证：四个 `description` 互不相同且不含 `You are the` / `你是` 开头的角色正文
- [x] 4.3 preset 顶部注释写明运行方式与 §5.2 的已知取舍（任务级约定来自 `-g` + `examples/simple_chinese_emo/task.yaml`，需要固化时用 `promptAppendFile`）；验证：注释里的命令能原样粘贴执行（`node dist/cli.js run -t simple_chinese_emo -g "..." -r src/roles/agentroles/agentroles_simple_chinese_emo.yaml`）
- [x] 4.4 preset 过契约：验证：`test/roles-contract.test.ts` 的 `collectRolesFiles` 扩到 `src/roles/agentroles/*.yaml`，且改用物化后的 prompt 跑既有两条断言（无 `outputSchema`、judge `{"decision":...}` 示例全部合规）；确认 `examples/` 两条仍在扫描列表内

## 5. 构建资源

- [x] 5.1 把 `src/roles/**` 的 `.md` 与 `.yaml` 复制进 `dist/roles/`，保持目录结构、跳过其它扩展名；实现已从独立脚本 `scripts/copy-roles-assets.mjs` 收敛为 build 内联 `cp -R src/roles/. dist/roles/`（`src/roles` 下只有 `.md`/`.yaml`，行为等价）；验证：删 `dist/roles` 后跑 `npm run build`，`dist/roles/judge/prompt.md` 与源文件逐字相等
- [x] 5.2 `package.json`：`build` 改为 `tsc -p tsconfig.json && mkdir -p dist/roles && cp -R src/roles/. dist/roles/`；验证：`rm -rf dist && npm run build && node dist/cli.js run -t roles-smoke -g "print pwd" -r agentroles.yaml --auto-pass-human` 的 roles 解析阶段不报缺文件（backend 不可用时的报错 MUST NOT 是"角色文件不存在"）

## 6. 零变化锚点与回归

- [x] 6.1 生成 `test/__fixtures__/default-roles.resolved.json`：改造前用 `parseRolesConfig(git show HEAD:agentroles.yaml)` 序列化的完整 `RolesConfig`；新增断言 `deepStrictEqual(loadRolesConfig("agentroles.yaml").roles, fixture)`；验证：`test/roles-refs.test.ts` 该用例绿；断言旁注明"prompt 正文有意的改动需要同步重生成该 fixture，但 MUST NOT 用它掩盖调度行为变化"
- [x] 6.2 `test/helpers/default-roles.ts` 改为同时导出 `defaultRolesYaml`（原文，供关键词断言）与 `resolvedDefaultRoles`（物化结果，供 prompt 内容断言）；`test/roles.test.ts:7-48` 的字符串断言改用后者；验证：`npx vitest run test/roles.test.ts` 全绿且断言条目数不减少
- [x] 6.3 回归既有不变量：验证：`npx vitest run` 全绿；`git status --porcelain examples/` 输出为空；`rg -n "prompt: \|" examples/` 仍有命中（示例继续内联）；`src/orchestration/prompts.ts` `src/orchestration/protocols.ts` 无 diff

## 7. 文档

- [x] 7.1 `README.md:60/81-83/263` 与 `README-EN.md:33/62/83/115`：把"根 `agentroles.yaml` 定义每个 Agent 的 prompt"改为"prompt 正文在 `src/roles/<role>/prompt.md`，`agentroles.yaml` 是默认编排；换任务只改编排参数，任务级约定用 `promptAppendFile`"，并列出 `src/roles/agentroles/` 下的现成 preset；验证：两篇文档描述的键名与 §2 表一致，无中英口径差

## 8. 任务变体拆解（simple_chinese_emo）

- [x] 8.1 从 `examples/simple_chinese_emo/agentroles.yaml` **逐字**抽出四段 prompt，写入 `src/roles/supervisor/train_bert_supervisor_prompt.md`、`src/roles/builder/train_bert_builder_prompt.md`、`src/roles/critic/eval_bert_critic_prompt.md`、`src/roles/judge/eval_bert_judge_prompt.md`；只去 YAML 块标量缩进，不改一个字；验证：脚本断言四个文件与示例解析出的 `prompt` 字节相等，且 `test/roles-refs.test.ts` 固化该断言
- [x] 8.2 preset 四个角色块改用 `promptFile` 指向对应变体，编排参数不变；顶部注释更新（任务约定随变体下发，换任务改回 `role:`）；验证：`loadRolesConfig` preset 的 sources 为入口 + 4 个变体，`roles-refs` preset 用例绿
- [x] 8.3 契约与文档同步：`roles-contract` 对 preset 物化后的 judge 变体示例仍全部合规；`src/roles/README.md` 列出变体与选件方式；design §5.2 / proposal / spec scenario 同步为变体口径；验证：`npx vitest run` 全绿、`openspec validate agentroles-role-library --strict` 通过、`git status --porcelain examples/` 为空
