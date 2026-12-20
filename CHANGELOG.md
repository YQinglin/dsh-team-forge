# 版本记录

## 0.1.3 · 待发布

- 插件更名为 TeamForge，包名与插件 ID 更新为 `dsh-team-forge`，命令改为 `/team-forge`。升级前请处理旧草案并停用 `olo-team-init`。
- 支持独立运行 `/team-forge --preview <目标>`，无须启用 Agent Teams。
- 建队前检查 Agent Teams 工具及批准入口，缺少能力时提示处理方法。
- 增加插件图标、中英文使用说明和 MIT 许可证。

## 0.1.2 · 内部版本

- 通过队长会话的系统提示传递规划规则，避免将内部指令作为用户消息显示。
