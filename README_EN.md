<p align="center"><img src="assets/icon.png" width="96" height="96" alt="TeamForge"></p>

# TeamForge · AI Team Planner

[简体中文](README.md) · English · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)

Turn a development request into a team plan in DeepSeek Harness. TeamForge scans the workspace and proposes roles, task dependencies, verification commands and independent reviews based on the scope of the work.

> **Creating and running a team requires [@nanmicoder/dsh-agent-teams](https://github.com/NanmiCoder/dsh-agent-teams#readme).** Install and enable it separately. Preview works with TeamForge alone.

## Install in DSH Desktop

1. For team creation, search the plugin market for `dsh-agent-teams` by NanmiCoder and enable it.
2. Download and extract this repository. In Plugins, choose Add plugin → Install third-party plugin. Enter the path to the folder containing `package.json` and `cordis.patch.yml`. Install and enable `dsh-team-forge`.
3. Reload if prompted. Open a new session in the target workspace.

Upgrading from `olo-team-init`? Resolve pending drafts before disabling the old plugin. The command has changed and in-memory progress does not migrate.

## Preview a plan

```text
/team-forge --preview Add a date filter to the orders page
```

Preview scans the workspace and validates a proposed plan without saving a team or dispatching tasks. Run the command again without `--preview` to create a draft.

## Create a team

New team names include the local date and hour of draft validation, for example `slotbook-20261223-13`. Within the same plugin instance and workspace, repeated names in that hour receive suffixes such as `-02` and `-03`. Previews do not reserve names. Edits and retries keep the assigned name. The counter resets on restart.

```text
/team-forge Add a date filter to the orders page
```

The current session leads the team. Agent Teams saves a staged draft with at least one member **before approval**. Wait until the full plan appears before approving it in the native panel. The following chat controls use the exact Chinese phrases shown.

| Reply | Effect |
|---|---|
| `改：增加独立审查人员` | Request an independent reviewer. Give a reason when changing a task contract. |
| `确认启动` | Approve the displayed plan where chat approval is available. |
| `继续初始化` | Check upstream state and resume. If the records disagree, inspect the native panel. |
| `取消` | Exit planning and return control to Agent Teams, keeping the saved draft. |

## Starting with a requirements document

Run `/team-forge Implement PRD.md` even if the workspace has no scripts. Each implementation task declares its write scope and the commands to run once the work is ready. TeamForge does not run them during planning.

- Prefer scanned `verifyScriptIds` such as `["package.json#test:unit"]`. The scanner also detects .NET projects and solutions.
- When no suitable script exists, use `verify` with commands such as `["dotnet build"]` or `["pnpm --dir frontend run build"]`. Schedule `dotnet test` after the test project exists. Recognized commands supplied only in the ID field are checked as commands with a warning.
- Planned commands support common .NET, npm, pnpm, Yarn, pytest, Go, Cargo and Maven workflows. Use one command per entry and simple relative paths. Custom flags and shell chains are unsupported.
- Cite `PRD.md` or `.` as evidence for a new module. End directory scopes with a slash, as in `src/api/`. Include requirements in the implementation dependency chain when present. Split overlapping writes or depend directly on the earlier implementation.

## Resume planning

An unrelated message pauses writes. Reply with `继续初始化` to check upstream status and resume from confirmed progress. Avoid resubmitting pending writes. Check the native panel if a write fails or the receipt is unclear.

Keep `id`, `evidence` and `verifyScriptIds` in the internal draft. Pass only the latest `team_forge_next.args` to the specified tool, preserving the description and resolved dependency IDs. If the guard explicitly reports that no write ran, use the field differences to fetch fresh arguments and correct the call up to twice. Then wait for the user to resume.

## Use native Agent Teams tools

| Command | Effect |
|---|---|
| `/team-forge --tools` | Check which of the 14 public tools are registered. Host and upstream permissions still apply. |
| `/team-forge --status` | Ask the session to retrieve team status, tasks and messages. |
| `/team-forge --native` | Exit planning and clear local progress while preserving the upstream team and tasks. |
| `/team-forge --native Reassign task-002 to dev` | Exit planning and ask the session to use native tools for the request. |
| `/team-forge --delete` | Request archival of the current captain’s team. The Chinese message `删除团队` also works. |

During initialization TeamForge checks writes against the validated plan. After launch, cancellation or discovery of an existing team, use native tools directly for plan edits, membership, task assignment, claims, updates, contract amendments, messaging and resumption. Agent Teams enforces role, phase and approval rules. Exiting planning ends the local initialization session.

**Archiving interrupts members and replaces any previous archive with the same name.** In the captain session, review the team name, phase and counts, then reply with `确认删除团队` to confirm or `取消删除` to cancel. TeamForge checks status again before calling `agent_teams_delete`. Tasks and mailboxes are archived and project files remain untouched. This works even if initialization stalled.

## Compatibility and tests

If team creation is unavailable, check that both plugins are enabled in the same environment. Check tool permissions and approval options, then start a new session. The reference setup uses DSH Desktop `0.15.1`, Harness `0.2.3-alpha.4` and Agent Teams `0.1.34`.

Run `npm test`. Set `DSH_MODULE_ROOT` to the DSH installation's `node_modules` directory for the additional host integration test with simulated upstream tools. Set `AGENT_TEAMS_ROOT` to the installed Agent Teams package directory to test its task creation and completion rules directly.

## Acknowledgments

Thanks to [NanmiCoder](https://github.com/NanmiCoder) for [dsh-agent-teams](https://github.com/NanmiCoder/dsh-agent-teams), which runs team members, coordinates tasks and enforces quality gates.
