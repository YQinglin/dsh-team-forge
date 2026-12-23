<p align="center"><img src="assets/icon.png" width="96" height="96" alt="TeamForge"></p>

# TeamForge · AI 团队工坊

简体中文 · [English](README_EN.md) · [版本记录](CHANGELOG.md) · [MIT 许可证](LICENSE)

**一句需求，组建你的 AI 开发团队。**

TeamForge 是 [@nanmicoder/dsh-agent-teams](https://github.com/NanmiCoder/dsh-agent-teams#readme) 的独立规划扩展。它扫描工作区，根据需求难度、技术栈和可并行的工作安排成员、任务依赖、验证命令和独立审查。

> **创建和运行团队前，请先安装并启用 `@nanmicoder/dsh-agent-teams`。**
> TeamForge 不会自动安装上游插件。只看方案时，单独安装 TeamForge 即可使用 `--preview`。

## 安装与升级

1. 在 DSH Desktop 插件市场搜索 `dsh-agent-teams`，核对作者 NanmiCoder，安装并启用。仅预览可跳过这一步。
2. 下载并解压本仓库。在「插件」中选择「添加插件 → 安装第三方插件」，填写包含 `package.json` 和 `cordis.patch.yml` 的 TeamForge 项目根目录，安装并启用 `dsh-team-forge`。
3. 按桌面应用提示重新加载，新建会话，在目标工作区试用以下命令。

从 `olo-team-init` 升级时，先处理旧会话中未完成的草案，再停用旧插件。新插件的 ID 和命令都已变更，旧命令不再注册，原会话内的初始化进度不会迁移。

## 先看方案

```text
/team-forge --preview 为订单列表增加按日期筛选的功能
```

预览只扫描工作区、校验并展示方案，不创建团队、不派工。要保存草案，请去掉 `--preview` 重新运行。

## 创建和启动团队

```text
/team-forge 为订单列表增加按日期筛选的功能
```

TeamForge 负责规划，Agent Teams 负责保存草案、运行成员、调度任务和执行质量门禁。最小团队由当前队长会话和一名子成员组成。**普通命令会在确认前保存待启动草案。** 请等待完整方案展示后再批准，避免在原生面板提前启动。

新团队名自动附加草案校验时的本地年月日和小时，例如 `slotbook-20261223-13`。同一插件实例在同一工作区、同一小时内遇到重名时追加 `-02`、`-03` 等序号。预览不占号，修改或续建保留原名。序号仅保存在内存中，重启后会重置。

| 后续回复 | 执行效果 |
|---|---|
| `改：增加独立审查人员` | 修改方案。调整质量合同时请解释原要求为何无法完成 |
| `确认启动` | 在支持对话批准的会话中启动已展示的版本，也可在原生面板核对并批准 |
| `继续初始化` | 核对上游状态后继续。若回执不一致，请先核对原生面板 |
| `取消` | 退出初始化，保留已保存的草案，交还 Agent Teams 管理 |

## 从空仓库开始

```text
/team-forge 按 PRD.md 开发预约系统
```

只有需求文档也能建队。实现任务需声明写入范围和完成时要运行的验证命令。TeamForge 只规划命令，执行结果由 Agent Teams 在任务完成时核对。

- 已有项目优先引用扫描返回的 `verifyScriptIds`，例如 `["package.json#test:unit"]`。扫描也识别 .NET 项目和解决方案的构建与测试入口。
- 没有适用脚本时，使用 `verify` 声明命令。后端可用 `["dotnet build"]`，前端可用 `["pnpm --dir frontend run build"]`。等测试项目建好后，再由相应任务运行 `dotnet test`。若仅在 `verifyScriptIds` 中误填了可识别的命令，插件会提示并按 `verify` 校验。
- 计划命令支持常见的 .NET、npm、pnpm、Yarn、pytest、Go、Cargo、Maven 等验证入口。每项只写一条命令，使用普通相对路径。自定义参数和 shell 拼接不在支持范围内。
- `evidence` 可引用 `PRD.md` 或根目录 `.`。允许在 `inScope` 规划新目录，如 `src/api/`。目录以斜线结尾。实现任务要依赖已有的需求任务，写入范围重叠时直接依赖前一个实现任务或拆分范围。

## 初始化暂停时

普通讨论会暂停写入。回复「继续初始化」后，先核对原生状态，再从已确认的进度继续。正在等待回执时请勿重复提交。若上游写入失败或回执不明，请先核对原生面板。

规划时，`id`、`evidence` 和 `verifyScriptIds` 只用于内部草案。执行时仅将最新 `team_forge_next` 的 `args` 传给指定工具，保留描述原文和真实依赖 ID。若守卫明确提示本次未执行，可根据字段差异重新获取参数并纠正两次。达到上限后等待用户回复「继续初始化」。

## 使用 Agent Teams 原生功能

| 命令 | 用途 |
|---|---|
| `/team-forge --tools` | 查看上游 14 个公开工具在当前会话的注册情况。实际执行权限由宿主和上游决定 |
| `/team-forge --status` | 请求调用原生状态工具，查看团队、任务及消息 |
| `/team-forge --native` | 退出初始化并清除本次规划进度，保留原生团队和任务 |
| `/team-forge --native 将任务 task-002 重新分配给 dev` | 退出初始化，并请当前会话使用原生工具处理指定要求 |
| `/team-forge --delete` | 核对并请求归档当前队长管理的团队，也可单独发送「删除团队」 |

初始化期间，TeamForge 按已校验方案限制写入。启动成功、取消初始化或发现已有原生团队后，可直接请求 Agent Teams 编辑草案、管理成员、创建和分配任务、认领或更新任务、修订质量合同、发送消息或恢复团队。原生操作遵循上游的角色、阶段和审批规则。退出规划后无法用「继续初始化」恢复本次进度。

**删除团队会停止成员并归档任务和邮箱，同名旧归档会被覆盖。** 在队长会话发起删除后，核对团队名称、阶段、成员数和任务数，再单独回复「确认删除团队」或「取消删除」。确认后会复查状态，再调用 `agent_teams_delete`。归档不清理项目文件。初始化中断时也可以发起删除。

## 依赖排查

- 未检测到 Agent Teams 时，确认两个插件在同一环境中启用，再新建会话。
- 提示缺少工具或参数时，按提示核对工具权限、批准入口和插件版本。TeamForge 检查会话可用能力，不直接判定安装版本。
- 兼容性参考环境为 DSH Desktop `0.15.1`、Harness `0.2.3-alpha.4`、`@nanmicoder/dsh-agent-teams@0.1.34`。升级后请复测草案保存、质量合同、批准和派工。

## 测试

`npm test` 运行扫描、校验、协议和状态测试。将 `DSH_MODULE_ROOT` 设为 DSH 的 `node_modules` 路径后，可额外运行基于宿主模块和模拟上游工具的依赖检查、预览和批准流程测试。将 `AGENT_TEAMS_ROOT` 设为本机 Agent Teams 包根目录，还可直接测试该版本的任务创建和完成校验规则。

## 致谢

感谢 [NanmiCoder](https://github.com/NanmiCoder) 开发的 [dsh-agent-teams](https://github.com/NanmiCoder/dsh-agent-teams)，为 TeamForge 提供团队管理、成员通信、任务调度和质量管理能力。
