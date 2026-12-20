import { createHash } from 'node:crypto'
import { safePath } from './scan.js'

// 公开协议允许的质量种类和可选成员字段。
const kinds = new Set(['work', 'requirements', 'implementation', 'verification', 'review', 'integration'])
const memberOptions = ['provider', 'model', 'reasoning_effort', 'executionPrompt', 'tool_policy']
const levels = ['极低', '低', '中', '较高', '高', '极高']
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const nonempty = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 4000
const list = value => Array.isArray(value) && value.length <= 60 && value.every(nonempty)

/** 按稳定顺序序列化对象，保留数组的次序。
 * @param input 可序列化的值。
 */
export function canonical(input) {
  if (Array.isArray(input)) return '[' + input.map(canonical).join(',') + ']'
  if (input && typeof input === 'object') return '{' + Object.keys(input).sort().map(key => JSON.stringify(key) + ':' + canonical(input[key])).join(',') + '}'
  return JSON.stringify(input)
}

/** 从任务图得到依赖在前的顺序，检测环路。
 * @param tasks 已校验引用的任务列表。
 */
function sortTasks(tasks) {
  const sorted = []
  const remaining = new Map(tasks.map(task => [task.id, task]))
  while (remaining.size) {
    const ready = [...remaining.values()].filter(task => task.dependencies.every(id => !remaining.has(id)))
    if (!ready.length) return null
    for (const task of ready) { sorted.push(task); remaining.delete(task.id) }
  }
  return sorted
}

/** 按依赖层估算互不争用成员和写入范围的任务数。
 * @param tasks 已拓扑排序的任务。
 */
function parallelism(tasks) {
  const layers = new Map()
  const depth = new Map()
  for (const task of tasks) {
    const level = Math.max(0, ...task.dependencies.map(id => depth.get(id) + 1))
    depth.set(task.id, level)
    if (!layers.has(level)) layers.set(level, [])
    layers.get(level).push(task)
  }
  const overlap = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
  const widths = [...layers.values()].map(layer => {
    const owners = new Set()
    const paths = []
    let count = 0
    for (const task of layer) {
      const scope = (task.inScope ?? []).map(value => value.replace(/\/$/, ''))
      if (!task.assignee || owners.has(task.assignee) || scope.some(a => paths.some(b => overlap(a, b)))) continue
      owners.add(task.assignee)
      paths.push(...scope)
      count++
    }
    return count
  })
  return { initial: widths[0] ?? 0, peakEstimate: Math.max(0, ...widths) }
}

/** 校验内部草稿并将脚本引用解析为提交命令。
 * @param scan 同一会话的真实扫描记录。
 * @param input 模型生成的草稿。
 * @param goal 用户本轮目标与修改文本。
 * @param maxMembers 配置的建议人数上限。
 */
export function validatePlan(scan, input, goal, maxMembers) {
  const errors = []
  const warnings = [...scan.profile.truncated]
  const issue = (object, field, reason, suggestion) => errors.push({ object, field, reason, suggestion })
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    issue('草案', 'draft', '需要 JSON 对象', '按工具示例提交草案')
    return { valid: false, errors, warnings }
  }
  const { name, description, difficulty, rationale, members, tasks } = input
  if (!identifier.test(name ?? '')) issue('团队', 'name', '团队名称无效', '使用字母、数字、连字符或下划线')
  if (!nonempty(description) || !levels.includes(difficulty) || !nonempty(rationale)) issue('团队', 'difficulty', '缺少目标、难度或分工理由', '结合本次需求范围及风险填写')
  if (!Array.isArray(members) || members.length < 1 || members.length > maxMembers) issue('团队', 'members', '成员数量超限', '配置 1 至 ' + maxMembers + ' 名子成员')
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 50) issue('团队', 'tasks', '任务数量无效', '配置 1 至 50 项任务')
  if (errors.length) return { valid: false, errors, warnings }
  const roster = new Map()
  for (const member of members) {
    const id = member?.name
    if (!identifier.test(id ?? '') || ['captain', 'lead', 'leader'].includes(id.toLowerCase()) || roster.has(id.toLowerCase()) || !nonempty(member.role)) {
      issue(id ?? '成员', 'name', '成员名称重复、无效、保留或角色缺失', '为每名子成员填写唯一名称和职责')
      continue
    }
    const normalized = { name: id, role: member.role.trim() }
    for (const key of memberOptions) {
      if (member[key] === undefined) continue
      if (!nonempty(member[key]) || !goal.includes(member[key])) issue(id, key, '未在用户要求中找到该覆盖值', '省略该项以继承原配置')
      else normalized[key] = member[key]
    }
    if (normalized.provider && !normalized.model) issue(id, 'model', '指定 provider 需要指定 model', '同时明确模型或省略 provider')
    roster.set(id.toLowerCase(), normalized)
  }
  const ids = new Map()
  const assigned = new Set()
  const sources = new Set()
  for (const task of tasks) {
    const id = task?.id
    if (!identifier.test(id ?? '') || ids.has(id) || !nonempty(task.subject) || !kinds.has(task.kind)) {
      issue(id ?? '任务', 'id', '任务 ID、标题或类型无效', '提供唯一 ID、非空标题和明确 kind')
      continue
    }
    const out = { id, subject: task.subject.trim(), kind: task.kind, dependencies: [] }
    ids.set(id, out)
    if (!list(task.dependencies) || new Set(task.dependencies).size !== task.dependencies.length) issue(id, 'dependencies', '依赖列表无效', '填写无重复的本地任务 ID')
    else out.dependencies = task.dependencies
    if (task.shared === true && !task.assignee) {
      if (task.kind === 'review') issue(id, 'assignee', '审查必须指定独立成员', '分配独立审查者')
    } else if (typeof task.assignee !== 'string' || roster.get(task.assignee.toLowerCase())?.name !== task.assignee) issue(id, 'assignee', '负责人无效', '填写已声明成员，或明确标为共享任务')
    else { out.assignee = task.assignee; assigned.add(task.assignee) }
    if (task.description !== undefined && nonempty(task.description)) out.description = task.description.trim()
    if (task.kind !== 'work') {
      if (!nonempty(task.objective) || !list(task.acceptance) || !task.acceptance.length) issue(id, 'acceptance', '质量任务合同缺失', '填写目标和可检查的验收项')
      else { out.objective = task.objective.trim(); out.acceptance = task.acceptance }
    } else {
      if (!list(task.acceptance) || !task.acceptance.length) issue(id, 'acceptance', '普通任务也需要基本验收项', '填写可观察的交付标准')
      else out.description = [out.description, '验收标准\n' + task.acceptance.map(item => '- ' + item).join('\n')].filter(Boolean).join('\n\n')
      if (task.codeChange === true || task.inScope?.length) issue(id, 'kind', '代码变更需要质量任务', '使用 implementation 并填写合同')
    }
    if (!list(task.evidence) || !task.evidence.length || task.evidence.some(file => file !== '.' && (!safePath(file) || !scan.evidence.has(file.replace(/\/$/, ''))))) issue(id, 'evidence', '缺少可追溯的范围依据', '引用扫描结果中的路径，空工作区可引用根目录')
    else out.evidence = task.evidence
    for (const field of ['inScope', 'outOfScope']) {
      if (task[field] === undefined) continue
      if (!list(task[field]) || task[field].some(value => !safePath(value))) issue(id, field, '范围路径无效', '使用工作区相对 POSIX 路径')
      else out[field] = task[field]
    }
    if (out.inScope?.some(value => {
      const file = value.replace(/\/$/, '')
      return !scan.evidence.has(file) && !out.evidence?.some(base => base === '.' ? !file.includes('/') : file.startsWith(base.replace(/\/$/, '') + '/'))
    })) issue(id, 'inScope', '新增路径缺少已扫描的父目录依据', '列出父目录证据并在目标中说明新增内容')
    const scriptIds = task.verifyScriptIds ?? []
    if (!list(scriptIds) || (task.kind === 'implementation' && (!out.inScope?.length || !scriptIds.length))) issue(id, 'verifyScriptIds', '实现任务需要范围与真实验证命令', '引用扫描返回的脚本 ID')
    else if (scriptIds.length) {
      out.verify = []
      for (const key of scriptIds) {
        const script = scan.profile.scripts.find(item => item.id === key)
        if (!script) issue(id, 'verifyScriptIds', '验证脚本不存在', '仅使用该工作区的脚本目录')
        else { out.verify.push(script.command); sources.add(script.source) }
      }
    }
    if (task.kind === 'review') out.reviewedTaskId = task.reviewedTaskId
  }
  for (const member of roster.values()) if (!assigned.has(member.name)) issue(member.name, 'assignee', '成员没有任务', '分配至少一项任务或移除成员')
  for (const task of ids.values()) {
    if (task.dependencies.some(id => id === task.id || !ids.has(id))) issue(task.id, 'dependencies', '存在自依赖或未知任务', '修正任务引用')
    if (task.kind === 'review') {
      const target = ids.get(task.reviewedTaskId)
      if (target?.kind !== 'implementation' || target.assignee === task.assignee || !task.dependencies.includes(target.id)) issue(task.id, 'reviewedTaskId', '审查必须依赖并指向另一成员的实现任务', '将实现任务加入依赖，指定独立审查者')
    }
  }
  const normalizedTasks = sortTasks([...ids.values()])
  if (!normalizedTasks) issue('草案', 'dependencies', '依赖图有环', '移除不必要的前置关系')
  if (normalizedTasks) {
    const ancestors = new Map()
    for (const task of normalizedTasks) {
      const parents = new Set(task.dependencies.flatMap(id => [id, ...(ancestors.get(id) ?? [])]))
      ancestors.set(task.id, parents)
      if (task.kind === 'integration' && normalizedTasks.some(review => review.kind === 'review' && !parents.has(review.id))) issue(task.id, 'dependencies', '集成缺少审查前置条件', '让集成依赖全部必要审查')
    }
  }
  if (errors.length) return { valid: false, errors, warnings }
  const normalizedDraft = { name, description, difficulty, rationale, parallelism: parallelism(normalizedTasks), members: [...roster.values()], tasks: normalizedTasks }
  return { valid: true, errors, warnings, normalizedDraft, sources: [...sources], planHash: createHash('sha256').update(canonical(normalizedDraft)).digest('hex') }
}

/** 生成单项公开任务调用参数。
 * @param task 已校验的任务。
 * @param map 本地任务 ID 到真实 ID 的映射。
 */
export function taskArguments(task, map) {
  const { id, evidence, dependencies, reviewedTaskId, ...args } = task
  for (const ref of [...dependencies, ...(reviewedTaskId ? [reviewedTaskId] : [])]) if (!map.has(ref)) throw new Error('缺少真实任务 ID：' + ref)
  return { ...args, dependencies: dependencies.map(ref => map.get(ref)), ...(reviewedTaskId ? { reviewedTaskId: map.get(reviewedTaskId) } : {}) }
}
