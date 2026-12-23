import { prefix } from './session.js'

// Agent Teams 0.1.34 的公开业务工具，实际权限以当前会话为准。
export const operations = {
  create: '创建团队', approve: '批准启动', edit_plan: '编辑草案',
  add_member: '添加成员', remove_member: '移除成员', create_task: '创建任务',
  reassign_task: '重新分配', claim_task: '认领任务', update_task: '更新任务',
  amend_task: '修订质量合同', send_message: '发送消息', status: '查询状态',
  resume: '恢复团队', delete: '结束并归档'
}

// 管理操作仅接受独立指令，避免从讨论、引用和任务描述中触发。
export const deleteRequest = /^(?:\/team-forge\s+--delete|删除团队)[。！!]?$/u
export const managementRules = [
  '本轮管理当前团队。先调用 team_forge_next，按其 tool 和 args 调用一次，再调用 team_forge_next。',
  '收到 awaiting_confirmation 时完整展示团队、影响和确认及取消口令，立即结束本轮。禁止自行确认。',
  '收到 blocked 或工具错误时说明原因并停止。删除成功后报告已归档并停止。'
].join('\n')

/** 只保留确认操作所需的公开状态，避免复制邮箱和任务正文。
 * @param op 当前管理请求。
 * @param snapshot 上游状态回执。
 */
export function checkTarget(op, snapshot) {
  if (snapshot?.viewer !== 'captain' || !snapshot.team_id || !snapshot.team_name ||
      !['staged', 'running'].includes(snapshot.phase) || !Array.isArray(snapshot.members) || !Array.isArray(snapshot.tasks)) {
    op.error = '无法确认当前队长身份或团队信息，请核对原生面板。'
    return
  }
  const target = {
    id: snapshot.team_id, name: snapshot.team_name, phase: snapshot.phase,
    members: snapshot.members.length, tasks: snapshot.tasks.length
  }
  if (op.target && Object.keys(target).some(key => target[key] !== op.target[key])) {
    op.error = '团队或阶段、成员数、任务数已变化，请重新发起操作。'
    return
  }
  op.target = target
  op.checked = true
}

/** 给出管理操作的下一步，确认前不得返回删除调用。
 * @param op 当前管理请求。
 */
export function managementNext(op) {
  if (op.error) return { status: 'blocked', reason: op.error }
  if (op.pending) return { status: 'waiting', reason: 'archive_in_progress', message: '正在等待归档回执，请勿重复删除。' }
  if (!op.checked) return { tool: prefix + 'status', args: {} }
  if (op.confirmed) return { tool: prefix + 'delete', args: {} }
  return {
    status: 'awaiting_confirmation', team: { ...op.target },
    impact: '停止成员、归档任务和邮箱，同名旧归档会被覆盖，项目文件保留。',
    confirm: '确认删除团队', cancel: '取消删除'
  }
}
