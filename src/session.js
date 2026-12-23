import { canonical, taskArguments } from './plan.js'

// 上游工具名称集中在这里，便于升级时核对。
export const prefix = 'agent_teams_'
export const baseTools = ['status', 'create', 'add_member', 'create_task']
const compare = (a, b) => canonical(a) === canonical(b)
const amendmentFields = ['objective', 'acceptance', 'verify', 'inScope', 'outOfScope']
const editableFields = ['subject', 'description', 'assignee', 'dependencies']

/** 按上游协议比较参数，仅返回字段名和修正提示，不回显参数内容。
 * @param tool 去掉上游前缀的工具名。
 * @param actual 宿主调用参数。
 * @param expected 已校验的操作参数。
 */
export function argumentIssues(tool, actual, expected) {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return ['args 应为 JSON 对象']
  // 只有创建任务时，省略依赖才等价于无依赖。编辑时省略表示保留原值。
  const input = tool === 'create_task' ? { dependencies: [], ...actual } : actual
  const extra = Object.keys(input).filter(key => !Object.hasOwn(expected, key))
  const missing = Object.keys(expected).filter(key => !Object.hasOwn(actual, key) && !compare(input[key], expected[key]))
  const changed = Object.keys(expected).filter(key => Object.hasOwn(actual, key) && !compare(input[key], expected[key]))
  const issues = []
  const names = keys => keys.slice(0, 12).map(key => /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key) ? key : '未知字段').join('、')
  if (extra.length) issues.push('多余字段：' + names(extra))
  if (missing.length) issues.push('缺少字段：' + names(missing))
  if (changed.length) issues.push('值不一致：' + names(changed))
  if (tool === 'create_task' && extra.some(key => ['id', 'evidence', 'verifyScriptIds'].includes(key))) {
    issues.push('id、evidence、verifyScriptIds 仅用于内部草案，请移除')
  }
  if (changed.includes('description')) {
    const text = value => typeof value === 'string' ? value.trim().replace(/\r\n?/g, '\n') : undefined
    issues.push(text(actual.description) === text(expected.description)
      ? '请保留 description 的首尾空白和换行格式' : '请原样复制 description，包括引号、换行和验收标准')
  }
  return issues
}

/** 校验授权操作，使用与错误反馈相同的参数规则。
 * @param tool 上游工具短名。
 * @param actual 实际参数。
 * @param expected 计划参数。
 */
export function matchesArguments(tool, actual, expected) {
  return argumentIssues(tool, actual, expected).length === 0
}

/** 核对公开快照和已确认写入的回执。
 * @param state 当前初始化状态。
 * @param snapshot 上游公开状态。
 */
export function matches(state, snapshot) {
  if (snapshot.team_id !== state.teamId || snapshot.phase !== 'staged') return false
  if (snapshot.viewer !== undefined && snapshot.viewer !== 'captain') return false
  if (state.teamName && snapshot.team_name !== undefined && snapshot.team_name !== state.teamName) return false
  if (state.teamDescription && snapshot.description !== undefined && snapshot.description !== state.teamDescription) return false
  if (!Array.isArray(snapshot.members) || !Array.isArray(snapshot.tasks)) return false
  if (snapshot.members.length !== state.members.size || snapshot.tasks.length !== state.tasks.size) return false
  if (new Set(snapshot.members.map(member => member?.name)).size !== state.members.size ||
      new Set(snapshot.tasks.map(task => task?.id)).size !== state.tasks.size) return false
  return snapshot.members.every(member => {
    const expected = state.members.get(member?.name)
    return expected && (member.role ?? '') === expected.role &&
      ['provider','model','reasoning_effort','tool_policy'].every(key => expected[key] === undefined || member[key] === expected[key])
  }) && snapshot.tasks.every(task => {
    const expected = [...state.tasks.values()].find(record => record.realId === task?.id)?.args
    return expected && task.status === 'pending' && task.subject === expected.subject &&
      task.kind === expected.kind && (task.assignee || '') === (expected.assignee || '') &&
      (task.dependencies === undefined || Array.isArray(task.dependencies)) &&
      compare([...(task.dependencies ?? [])].sort(), [...expected.dependencies].sort()) &&
      [...amendmentFields, 'reviewedTaskId'].every(key => task[key] === undefined || compare(task[key], expected[key]))
  })
}

/** 生成当前阶段允许的下一项写入计划。
 * @param state 当前初始化状态。
 */
export function nextWrite(state) {
  const draft = state.plan?.normalizedDraft
  if (!draft || !state.statusReady || state.blocked || state.preview) return null
  if (!state.teamId) return { tool: 'create', args: { name: draft.name, description: draft.description, approval: 'required' } }
  const member = draft.members.find(value => !state.members.has(value.name))
  if (member) return { tool: 'add_member', args: member, member }
  const removedMembers = [...state.members.keys()].filter(name => !draft.members.some(member => member.name === name))
  const edits = []
  const updatedMembers = []
  for (const desired of draft.members) {
    const existing = state.members.get(desired.name)
    if (compare(existing, desired)) continue
    const { name, executionPrompt, ...fields } = desired
    if (['provider','model','reasoning_effort','executionPrompt'].some(key => existing[key] !== undefined && desired[key] === undefined)) return { blocked: '取消已有路由或执行提示需放弃草案后重建' }
    edits.push({ action: 'update_member', member_name: name, ...fields,
      ...(executionPrompt === undefined ? {} : { execution_prompt: executionPrompt }),
      ...(existing.tool_policy && !desired.tool_policy ? { tool_policy: '' } : {}) })
    updatedMembers.push(desired)
  }
  const updates = []
  for (const task of draft.tasks) {
    const realId = state.ids.get(task.id)
    if (!realId) return { tool: 'create_task', args: taskArguments(task, state.ids), localId: task.id }
    const expected = taskArguments(task, state.ids)
    const existing = state.tasks.get(task.id).args
    if (existing.kind !== expected.kind || existing.reviewedTaskId !== expected.reviewedTaskId) return { blocked: '修改任务类型或审查对象需放弃草案后重建' }
    const amendment = Object.fromEntries(amendmentFields.filter(key => key === 'objective'
      ? !compare(existing[key], expected[key])
      : !compare(existing[key] ?? [], expected[key] ?? [])).map(key => [key, expected[key] ?? []]))
    if (Object.keys(amendment).length) {
      if (!state.editReason) return { blocked: '质量合同修改需要用户提供修改原因' }
      return { tool: 'amend_task', args: { task_id: realId, reason: state.editReason, ...amendment }, localId: task.id, expected: { ...existing, ...amendment } }
    }
    const change = Object.fromEntries(editableFields.filter(key => !compare(existing[key] ?? '', expected[key] ?? '')).map(key => [key, expected[key] ?? '']))
    if (Object.keys(change).length) {
      edits.push({ action: 'update_task', task_id: realId, ...change })
      updates.push({ localId: task.id, realId, args: expected })
    }
  }
  const removedTasks = [...state.tasks.keys()].filter(id => !draft.tasks.some(task => task.id === id)).reverse()
  for (const id of removedTasks) edits.push({ action: 'remove_task', task_id: state.ids.get(id) })
  for (const name of removedMembers) edits.push({ action: 'remove_member', member_name: name })
  return edits.length ? { tool: 'edit_plan', args: { operations: edits }, updatedMembers, updates, removedTasks, removedMembers } : null
}

/** 将成功写入的公开工具回执计入当前版本。
 * @param state 会话状态。
 * @param operation 已授权操作。
 * @param result 确认成功的工具结果。
 */
export function recordWrite(state, operation, result) {
  state.statusReady = false
  switch (operation.tool) {
    case 'create':
      if (result.phase !== 'staged' || typeof result.team_id !== 'string' || !result.team_id.trim()) return false
      state.teamId = result.team_id
      return true
    case 'add_member':
      if (result.member_name !== operation.member.name) return false
      state.members.set(operation.member.name, operation.member)
      return true
    case 'create_task':
      if (typeof result.task_id !== 'string' || !result.task_id.trim() || [...state.ids.values()].includes(result.task_id)) return false
      state.ids.set(operation.localId, result.task_id)
      state.tasks.set(operation.localId, { realId: result.task_id, args: operation.args })
      return true
    case 'edit_plan':
      if (result.status !== 'staged' || result.team_id !== state.teamId) return false
      for (const member of operation.updatedMembers) state.members.set(member.name, member)
      for (const { localId, ...task } of operation.updates) state.tasks.set(localId, task)
      for (const id of operation.removedTasks) { state.ids.delete(id); state.tasks.delete(id) }
      for (const name of operation.removedMembers) state.members.delete(name)
      return true
    case 'amend_task':
      if (result.task_id !== operation.args.task_id || result.status !== 'pending') return false
      state.tasks.get(operation.localId).args = operation.expected
      return true
    default:
      return false
  }
}
