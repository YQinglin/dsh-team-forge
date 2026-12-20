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

| 后续回复 | 执行效果 |
|---|---|
| `改：增加独立审查人员` | 修改方案。调整质量合同时请解释原要求为何无法完成 |
| `确认启动` | 在支持对话批准的会话中启动已展示的版本，也可在原生面板核对并批准 |
| `继续初始化` | 核对上游状态后继续。若回执不一致，请先核对原生面板 |
| `取消` | 停止初始化。已保存的草案仍保留，可在原生面板放弃 |

## 依赖排查

- 未检测到 Agent Teams 时，确认两个插件在同一环境中启用，再新建会话。
- 提示缺少工具或参数时，按提示核对工具权限、批准入口和插件版本。TeamForge 检查会话可用能力，不直接判定安装版本。
- 兼容性参考环境为 DSH Desktop `0.15.1`、Harness `0.2.3-alpha.4`、`@nanmicoder/dsh-agent-teams@0.1.34`。升级后请复测草案保存、质量合同、批准和派工。

## 测试

`npm test` 运行扫描、校验、协议和状态测试。将 `DSH_MODULE_ROOT` 设为 DSH 的 `node_modules` 路径后，可额外运行基于宿主模块和模拟上游工具的依赖检查、预览和批准流程测试。

## 致谢

感谢 [NanmiCoder](https://github.com/NanmiCoder) 开发的 [dsh-agent-teams](https://github.com/NanmiCoder/dsh-agent-teams)，为 TeamForge 提供团队管理、成员通信、任务调度和质量管理能力。
