import { createHash } from 'node:crypto'
import { safePath } from './scan.js'

// 公开协议允许的质量种类和可选成员字段。
const kinds = new Set(['work', 'requirements', 'implementation', 'verification', 'review', 'integration'])
const memberOptions = ['provider', 'model', 'reasoning_effort', 'executionPrompt', 'tool_policy']
const levels = ['极低', '低', '中', '较高', '高', '极高']
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)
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

// 计划命令只允许固定入口和普通相对路径，不解析 shell 表达式。
export const verifyHint = '已有命令优先用 verifyScriptIds 填 profile.scripts 的 id。没有适用脚本时省略该字段，改用 verify 字符串数组填写实现后可运行的命令，如 ["dotnet build","dotnet test"] 或 ["pnpm --dir frontend run build"]。不要提前执行。'
const plannedCommands = new Set(['go test ./...', 'cargo test', 'cargo check', 'mvn test', 'mvn verify', 'make test', 'make check', 'node --test', 'python -m unittest discover', 'swift test', 'gradle test'])
const packageOptions = new Map([['npm', '--prefix'], ['pnpm', '--dir'], ['yarn', '--cwd']])

/** 从受支持的验证命令中提取需复核的工作区路径，非法命令返回 null。
 * @param command 规范化的单条命令。
 */
function commandPaths(command) {
  if (plannedCommands.has(command)) return []
  const parts = command.split(' ')
  const runner = parts.shift()
  const target = value => safePath(value) && value.split('/').every(part => /^[\w][\w.-]*$/.test(part))
  if (packageOptions.has(runner)) {
    const paths = []
    if (parts[0] === packageOptions.get(runner) && target(parts[1])) {
      parts.shift()
      paths.push(parts.shift())
    }
    if (parts[0] === 'run') parts.shift()
    else if (runner === 'npm' && parts[0] !== 'test') return null
    return parts.length === 1 && /^(?:build|test|lint|typecheck|check|verify)(?::[\w][\w.-]*)*$/.test(parts[0]) ? paths : null
  }
  if (runner === 'dotnet' && ['build', 'test'].includes(parts[0])) parts.shift()
  else if (runner === 'python' && parts[0] === '-m' && parts[1] === 'pytest') parts.splice(0, 2)
  else if (runner !== 'pytest') return null
  return parts.length <= 1 && parts.every(target) ? parts : null
}

/** 合并真实脚本和待实现命令，保留脚本来源供写入前复查。
 * @param task 原始任务。
 * @param out 规范化任务。
 * @param context 本次校验的扫描、来源、路径、警告和错误收集器。
 */
function verification(task, out, { scan, sources, paths, warnings, issue }) {
  const commands = new Set()
  const planned = []
  const { verifyScriptIds: ids = [], verify = [] } = task
  const misplaced = []
  if (!list(ids)) issue(out.id, 'verifyScriptIds', '需要脚本 ID 数组', verifyHint)
  else for (const key of ids) {
    const script = scan.profile.scripts.find(item => item.id === key.trim())
    if (script) { commands.add(script.command); sources.add(script.source) }
    else if (list(verify) && !verify.length && commandPaths(key.trim())) misplaced.push(key)
    else issue(out.id, 'verifyScriptIds', '验证脚本不存在，请将命令文本放入 verify', verifyHint)
  }
  if (misplaced.length) warnings.push(out.id + ' 的 verifyScriptIds 中含命令文本，已按 verify 校验。')
  if (!list(verify)) issue(out.id, 'verify', '需要非空命令组成的字符串数组', verifyHint)
  else for (const raw of [...misplaced, ...verify]) {
    const command = raw.trim().replace(/ +/g, ' ')
    const script = scan.profile.scripts.find(item => item.command === command)
    if (script) sources.add(script.source)
    else {
      const targets = commandPaths(command)
      if (!targets || targets.some(protectedPath)) {
        issue(out.id, 'verify', '暂不支持此命令或路径，请拆分为单条命令，禁止拼接 shell 指令', verifyHint)
        continue
      }
      for (const target of targets) paths.add(target)
      if (!commands.has(command)) planned.push(command)
    }
    commands.add(command)
  }
  if (planned.length) warnings.push(out.id + ' 的计划验证命令尚未执行，需在实现后核实并运行：' + planned.join('、'))
  if (commands.size) out.verify = [...commands]
  else if (out.kind === 'implementation' && list(ids) && list(verify) && !ids.length && !verify.length) {
    issue(out.id, 'verify', '实现任务缺少验证命令', verifyHint)
  }
}

/** 排除上游不允许更改的状态和敏感路径。
 * @param value 工作区相对路径。
 */
function protectedPath(value) {
  return /^(?:\.git|\.dsh|\.agent-teams)(?:\/|$)|(?:^|\/)(?:secrets(?:\/|$)|\.env(?:[./]|$)|id_rsa)/i.test(value)
}

/** 按上游目录以斜线结尾的规则判断范围覆盖关系。
 * @param scope 文件或目录范围。
 * @param file 目标路径。
 */
function covers(scope, file) {
  return scope === file || (scope.endsWith('/') && (file === scope.slice(0, -1) || file.startsWith(scope)))
}

/** 按本地小时为当前插件实例分配团队名，同一份草案复用首次分配的名称。
 * @param registry 当前小时已分配的工作区和团队标识集合。
 * @param state 初始化会话，保存基础名和完整名称。
 * @param base 已校验的草案名称。
 * @param now 本机当前时间。
 */
export function teamName(registry, state, base, now = new Date()) {
  const saved = state.naming
  if (saved && (base === saved.base || base === saved.full)) return saved.full
  if (state.teamId) return base
  const pad = value => String(value).padStart(2, '0')
  const hour = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours())
  if (registry.hour !== hour) {
    registry.hour = hour
    registry.used = new Set()
  }
  // 保留完整时间和序号，避免上游截断超过 48 字符的团队标识。
  const stem = base.replace(/-\d{8}-\d{2}(?:-\d{2,})?$/, '')
  for (let n = 1; ; n++) {
    const suffix = '-' + hour + (n === 1 ? '' : '-' + pad(n))
    const full = stem.slice(0, 48 - suffix.length).replace(/[-_]+$/, '') + suffix
    const key = state.workspace + '\0' + full.toLowerCase().replace(/[-_]+/g, '-')
    if (registry.used.has(key)) continue
    if (!state.preview) registry.used.add(key)
    state.naming = { base, full }
    return full
  }
}

/** 校验内部草稿并将脚本引用解析为提交命令。
 * @param scan 同一会话的真实扫描记录。
 * @param input 模型生成的草稿。
 * @param goal 用户本轮目标与修改文本。
 * @param maxMembers 配置的建议人数上限。
 * @param resolveName 校验通过后生成最终名称的函数，省略时保留输入名称。
 */
export function validatePlan(scan, input, goal, maxMembers, resolveName = value => value) {
  const errors = []
  const warnings = [...scan.profile.truncated]
  const issue = (object, field, reason, suggestion) => errors.push({ object, field, reason, suggestion })
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    issue('草案', 'draft', '需要 JSON 对象', '按工具示例提交草案')
    return { valid: false, errors, warnings }
  }
  const { name, description, difficulty, rationale, members, tasks } = input
  if (!identifier(name)) issue('团队', 'name', '团队名称无效', '使用字母、数字、连字符或下划线')
  if (!nonempty(description)) issue('团队', 'description', '缺少团队目标', '填写本次需求范围')
  if (!levels.includes(difficulty)) issue('团队', 'difficulty', '难度无效', '选择 ' + levels.join('、'))
  if (!nonempty(rationale)) issue('团队', 'rationale', '缺少分工理由', '说明并行度和风险')
  if (!Array.isArray(members) || members.length < 1 || members.length > maxMembers) issue('团队', 'members', '成员数量超限', '配置 1 至 ' + maxMembers + ' 名子成员')
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 50) issue('团队', 'tasks', '任务数量无效', '配置 1 至 50 项任务')
  if (errors.length) return { valid: false, errors, warnings }
  const roster = new Map()
  for (const member of members) {
    const id = member?.name
    if (!identifier(id) || ['captain', 'lead', 'leader'].includes(id.toLowerCase()) || roster.has(id.toLowerCase()) || !nonempty(member.role)) {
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
  const paths = new Set()
  for (const task of tasks) {
    const id = task?.id
    if (!identifier(id) || ids.has(id)) {
      issue(typeof id === 'string' ? id : '任务', 'id', '任务 ID 无效或重复', '使用唯一的字符串，如 api-1')
      continue
    }
    if (!nonempty(task.subject)) issue(id, 'subject', '缺少标题', '填写简短任务标题')
    if (!kinds.has(task.kind)) issue(id, 'kind', '任务类型无效', '选择 ' + [...kinds].join('、'))
    if (!nonempty(task.subject) || !kinds.has(task.kind)) continue
    const out = { id, subject: task.subject.trim(), kind: task.kind, dependencies: [] }
    ids.set(id, out)
    const dependencies = task.dependencies === undefined ? [] : task.dependencies
    if (!list(dependencies) || new Set(dependencies).size !== dependencies.length) issue(id, 'dependencies', '依赖列表无效', '填写无重复的本地任务 ID')
    else out.dependencies = dependencies
    if (task.shared === true && !task.assignee) {
      if (task.kind === 'review') issue(id, 'assignee', '审查必须指定独立成员', '分配独立审查者')
    } else if (typeof task.assignee !== 'string' || roster.get(task.assignee.toLowerCase())?.name !== task.assignee) issue(id, 'assignee', '负责人无效', '填写已声明成员，或明确标为共享任务')
    else { out.assignee = task.assignee; assigned.add(task.assignee) }
    if (task.description !== undefined && nonempty(task.description)) out.description = task.description.trim()
    if (task.kind !== 'work') {
      if (!nonempty(task.objective)) issue(id, 'objective', '缺少任务目标', '填写可交付的目标')
      else out.objective = task.objective.trim()
      if (!list(task.acceptance) || !task.acceptance.length) issue(id, 'acceptance', '缺少验收项', '填写可检查的验收项数组')
      else out.acceptance = task.acceptance
    } else {
      if (!list(task.acceptance) || !task.acceptance.length) issue(id, 'acceptance', '普通任务也需要基本验收项', '填写可观察的交付标准')
      else out.description = [out.description, '验收标准\n' + task.acceptance.map(item => '- ' + item).join('\n')].filter(Boolean).join('\n\n')
      if (task.codeChange === true || task.inScope?.length) issue(id, 'kind', '代码变更需要质量任务', '使用 implementation 并填写合同')
    }
    if (!list(task.evidence) || !task.evidence.length || task.evidence.some(file => file !== '.' && (!safePath(file) || !scan.evidence.has(file.replace(/\/$/, ''))))) issue(id, 'evidence', '缺少可追溯的范围依据', '引用扫描结果中的路径，空工作区可引用根目录')
    else out.evidence = task.evidence.map(value => value.replace(/\/$/, ''))
    for (const field of ['inScope', 'outOfScope']) {
      if (task[field] === undefined) continue
      if (!list(task[field])) { issue(id, field, '范围需要路径数组', '文件写完整路径，目录以 / 结尾'); continue }
      const values = task[field].map(value => value.replace(/\/\*\*(?:\/\*)?$/, '/'))
      if (values.some(value => !safePath(value) || /[*?]/.test(value) || (field === 'inScope' && protectedPath(value)))) {
        issue(id, field, '范围路径无效或受保护', '使用工作区相对路径，目录用 src/，不要使用通配符、上级目录或团队状态目录')
      } else out[field] = [...new Set(values.map(value => scan.directories?.has(value) ? value + '/' : value))]
    }
    if (out.inScope?.some(value => {
      const file = value.replace(/\/$/, '')
      if (scan.evidence.has(file)) return value.endsWith('/') && scan.directories && !scan.directories.has(file)
      const root = file.split('/')[0]
      if (!scan.evidence.has(root)) return false
      return !out.evidence?.some(base => (base === '.' || file.startsWith(base + '/')) &&
        (!scan.directories || scan.directories.has(base === '.' ? root : base)))
    })) issue(id, 'inScope', '新增路径缺少父目录依据或把文件当成目录', '引用已有父目录或 "."，新模块可引用需求文档')
    if (task.kind === 'implementation' && !task.inScope?.length) issue(id, 'inScope', '实现任务缺少写入范围', '填写文件或目录，如 ["src/backend/"]')
    if (out.inScope?.some(file => out.outOfScope?.some(scope => covers(scope, file)))) issue(id, 'outOfScope', '写入范围被排除', '移除与 inScope 冲突的排除项')
    verification(task, out, { scan, sources, paths, warnings, issue })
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
    const implementations = []
    const requirements = normalizedTasks.filter(task => task.kind === 'requirements')
    for (const task of normalizedTasks) {
      const parents = new Set(task.dependencies.flatMap(id => [id, ...(ancestors.get(id) ?? [])]))
      ancestors.set(task.id, parents)
      if (task.kind === 'implementation') {
        if (requirements.length && !requirements.some(req => parents.has(req.id))) {
          issue(task.id, 'dependencies', '实现任务缺少需求前置条件', '直接或间接依赖需求任务 ' + requirements.map(req => req.id).join('、'))
        }
        for (const other of implementations) {
          if (task.dependencies.includes(other.id)) continue
          const overlap = task.inScope?.find(a => other.inScope?.some(b => covers(a, b) || covers(b, a)))
          if (overlap) issue(task.id, 'inScope', '与 ' + other.id + ' 写入范围重叠：' + overlap, '拆分路径或在 dependencies 中直接加入 ' + other.id)
        }
        implementations.push(task)
      }
      if (task.kind === 'integration' && normalizedTasks.some(review => review.kind === 'review' && !parents.has(review.id))) issue(task.id, 'dependencies', '集成缺少审查前置条件', '让集成依赖全部必要审查')
    }
  }
  if (errors.length) return { valid: false, errors, warnings }
  const normalizedDraft = { name: resolveName(name), description: description.trim(), difficulty, rationale, parallelism: parallelism(normalizedTasks), members: [...roster.values()], tasks: normalizedTasks }
  return { valid: true, errors, warnings, normalizedDraft, verificationPaths: [...paths], sources: [...sources], planHash: createHash('sha256').update(canonical(normalizedDraft)).digest('hex') }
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
