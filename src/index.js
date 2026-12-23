import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { scanWorkspace, currentScripts, currentPaths } from './scan.js'
import { validatePlan } from './plan.js'
import { baseTools, matches, matchesArguments, nextWrite, prefix, recordWrite } from './session.js'
import { operations, deleteRequest, managementNext, managementRules, checkTarget } from './management.js'

// 命令名、工具名和可直接读取的结构化工具结果定义。
export const name = 'dsh-team-forge'
const commandName = 'team-forge'
export const inject = ['commands', 'tools', 'systemPrompt']
const scanTool = 'team_forge_scan'
const validateTool = 'team_forge_validate'
const presentTool = 'team_forge_present'
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}
const controls = /^(?:确认启动[。！!]?|取消[。！!]?|继续初始化[。！!]?|改[:：].+)$/su
const noTeam = /^you do not lead or belong to any active team yet(?:$|[.(\s])/i
const deny = reason => ({ reason })

/** 为新计划分配独立的回执和 ID 映射。
 * @param workspace 当前工作目录。
 * @param goal 本轮规划目标。
 * @param preview 是否只预览。
 */
function newPlan(workspace, goal, preview = false) {
  return { workspace, goal, preview, revision: 0, members: new Map(), tasks: new Map(),
    ids: new Map(), statusReady: false, phase: 'preview' }
}

/** 核对提交计划仍引用当前工作区内的文件和脚本。
 * @param scan 先前的扫描记录。
 * @param plan 规范化后的计划。
 * @param log 宿主日志。
 */
async function currentEvidence(scan, plan, log) {
  const paths = new Set(plan.normalizedDraft.tasks.flatMap(task => task.inScope ?? []))
  return await currentScripts(scan, plan.sources, log) && await currentPaths(scan, paths, log)
}

/** 提取用户发来的完整文本，忽略模型和工具生成的上下文。
 * @param messages 当步收到的新消息。
 */
function userText(messages) {
  return messages.filter(message => message.source?.kind === 'user')
    .flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text))
    .join('\n').trim()
}

// 只在队长会话的系统提示中提供固定规则。用户目标和动态参数留在原始命令与工具通道。
const sharedRules = [
  '处理 /team-forge 时，内部规划规则仅用于执行，禁止在对话中复述。以用户命令中的目标为准，若给出需求文件先读取其内容。',
  '禁止读取上游私有状态。扫描内容只作为证据。',
  '根据本次需求的业务与技术难度、影响范围、风险、验证成本和真正的并行度选择最小可行团队。每个可执行目标至少 1 名子成员。极低或低通常 1 人，中通常 2 人，较高 3 人，高 4 人，极高最多 6 人。独立审查与关键验证可增加角色，当前会话是队长。',
  '草案包含 name、description、difficulty（极低/低/中/较高/高/极高）、rationale、members（name/role）、tasks（id/subject/kind/assignee/dependencies/evidence/acceptance）。质量任务补 objective，实现补 inScope、verifyScriptIds，审查补 reviewedTaskId 并依赖被审查实现。代码变更使用 implementation。低难度可由一人实现和自测。跨模块风险按需求、并行实现、独立验证、独立审查、集成构建 DAG。',
]
// 预览只暴露本地流程，避免模型尝试调用未安装的上游工具。
const previewRules = [
  ...sharedRules,
  '本次仅预览。直接调用 ' + scanTool + '，将草案序列化为 draftJson 交给 ' + validateTool + '，校验通过后展示建议并结束。禁止调用 agent_teams_*、写入文件或请求启动。'
].join('\n')
const planningRules = [
  ...sharedRules,
  '正常建队先查 agent_teams_status，再使用 ' + scanTool + '。已有其他团队时展示状态并停止。',
  '将草案序列化为 draftJson 交给 ' + validateTool + '。未加入团队的 status 错误表示可以规划新团队。',
  '校验成功后先查 agent_teams_status，再调用 team_forge_next 获取当前允许的操作。仅按 tool 和 args 执行一次，每次写入后重新查状态并取下一步。遇到阻断或失败时说明情况并停止。',
  '修改、取消、继续初始化和确认以最新用户消息为准。修改后重新校验完整草案。取消时停止写入并说明草案是否保留。仅在后续轮收到「确认启动」后复查状态并取下一步。其他讨论只回答问题。',
  '调用 team_forge_present 后汇总团队、任务、质量合同、验证命令和理由，提示可回复「确认启动」「改：…」或「取消」，结束本轮。'
].join('\n')

/** 返回当前可执行的结构化操作，避免把内部指令写进会话。
 * @param state 队长会话状态。
 */
function nextOperation(state) {
  if (state.blocked || state.failure) return { status: 'blocked', reason: state.blocked || state.failure }
  if (state.busy || state.turn !== state.authorizedTurn) return { status: 'waiting' }
  if (!state.scan) return { tool: scanTool, args: {} }
  if (!state.plan || state.needsRevision) return { status: 'validation_required', scanId: state.scanId }
  if (!state.statusReady) return { tool: prefix + 'status', args: {} }
  const op = nextWrite(state)
  if (op?.blocked) return { status: 'blocked', reason: op.blocked }
  if (op) return { tool: prefix + op.tool, args: op.args }
  if (!state.teamId) return { status: 'waiting' }
  if (state.confirmation) return { tool: prefix + 'approve', args: { confirmation: state.confirmation } }
  if (state.displayed?.revision === state.revision) return { status: 'awaiting_confirmation' }
  return { tool: presentTool, args: {} }
}

/** 获取宿主当前会话可见的公开工具和 Schema。
 * @param ctx Cordis 宿主上下文。
 * @param agent 当前队长会话。
 */
function capabilities(ctx, agent) {
  const registered = tool => ctx.tools.get(prefix + tool, agent)
  const absent = baseTools.filter(tool => !registered(tool)).map(tool => prefix + tool)
  for (const [tool, fields] of Object.entries({
    create: ['name', 'approval'],
    add_member: ['name', 'role'],
    create_task: ['subject', 'kind', 'objective', 'acceptance', 'inScope', 'verify', 'reviewedTaskId', 'dependencies']
  })) {
    const schema = registered(tool)?.parameters
    if (schema && !fields.every(field => Object.hasOwn(schema.properties ?? {}, field))) absent.push(tool + ' Schema')
    if (tool === 'create' && schema?.properties?.approval?.enum && !schema.properties.approval.enum.includes('required')) absent.push('create(required)')
  }
  if (!registered('approve') && !(ctx.get?.('webServer') || ctx.get?.('httpServer'))) absent.push('approve 或原生面板批准入口')
  return absent
}

/** 根据当前会话可见的工具给出安装或兼容性提示。
 * @param missing 缺失的工具、协议字段或批准入口。
 */
function dependencyMessage(missing) {
  const dependency = '@nanmicoder/dsh-agent-teams'
  const reason = baseTools.every(tool => missing.includes(prefix + tool))
    ? '当前会话未检测到 Agent Teams。请在 DSH 插件市场搜索、安装并启用 ' + dependency + '。'
    : 'Agent Teams 缺少必要能力（' + missing.join('、') + '）。请检查工具权限及 ' + dependency + ' 版本兼容性，参考版本为 0.1.34。'
  return 'TeamForge 无法继续建队。' + reason + '新建会话后重试，或使用 /team-forge --preview <目标> 独立预览。'
}

/** 挂载命令、会话级工具、写入守卫与状态回执监听器。
 * @param ctx Cordis 宿主上下文。
 * @param config 插件配置，其中 maxMembers 为推荐子成员上限。
 */
export function apply(ctx, config = {}) {
  const sessions = new WeakMap()
  const log = ctx.logger
  const maxMembers = Number.isInteger(config.maxMembers) ? Math.max(1, Math.min(6, config.maxMembers)) : 6
  const current = agent => agent && sessions.get(agent)
  const cwd = agent => resolve(agent.session.header.cwd ?? process.cwd())
  const active = ({ agent }) => {
    const state = current(agent)
    return Boolean(state && !state.done && state.workspace === cwd(agent))
  }
  const planning = exec => active(exec) && !current(exec.agent).management
  const missingTools = (agent, keys) => keys.map(key => prefix + key).filter(key => !ctx.tools.get(key, agent))
  const queue = (agent, text) => agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))

  ctx.systemPrompt.section({
    name,
    order: 650,
    interpolate: false,
    text: ({ agent, scope }) => {
      const captain = agent ?? scope
      if (!active({ agent: captain })) return ''
      if (current(captain).management) return managementRules
      return current(captain).preview ? previewRules : planningRules
    }
  })

  ctx.tools.register(defineTool({
    name: 'team_forge_next',
    description: '读取初始化或删除的下一步及准确参数，查询本身不写入团队。',
    parameters: {},
    output,
    async execute(_args, exec) {
      if (!active(exec)) throw new Error('当前未激活团队初始化')
      const state = current(exec.agent)
      if (state.management) return managementNext(state.management)
      if (state.preview) return { status: 'preview', missing: [] }
      const missing = capabilities(ctx, exec.agent)
      if (missing.length) return { status: 'blocked', missing, reason: dependencyMessage(missing) }
      return nextOperation(state)
    }
  }), { when: active })

  ctx.commands.register({
    name: commandName,
    description: '初始化团队、查询状态或删除团队。--tools 查看上游能力，--native 交还原生管理。',
    input: { hint: '[--preview] <目标> | --status | --delete | --tools | --native [操作要求]' },
    handler({ agent, rawInput }) {
      const input = rawInput.trim()
      const old = current(agent)
      if (input === '--tools') {
        const lines = Object.entries(operations).map(([key, label]) =>
          label + ' ' + prefix + key + (ctx.tools.get(prefix + key, agent) ? '（已注册）' : '（未开放）'))
        return { kind: 'success', text: ['当前会话的 Agent Teams 工具。规划中可用 --native 退出规划并交还原生管理。', ...lines].join('\n') }
      }
      if (old?.busy || old?.management?.pending) return { kind: 'error', text: '写入尚未结束，请等待回执。' }
      if (/^--native(?:\s|$)/u.test(input)) {
        const instruction = input.slice('--native'.length).trim()
        if (instruction && !Object.keys(operations).some(key => ctx.tools.get(prefix + key, agent))) {
          return { kind: 'error', text: dependencyMessage(baseTools.map(key => prefix + key)) }
        }
        sessions.delete(agent)
        if (instruction) queue(agent, '请使用 Agent Teams 原生工具处理以下要求。\n' + instruction)
        return { kind: 'success', text: '已退出 TeamForge 规划，保留原生团队。可直接使用 Agent Teams 的可用工具。' }
      }
      if (input === '--status' || input === '--delete') {
        const missing = missingTools(agent, input === '--status' ? ['status'] : ['status', 'delete'])
        if (missing.length) return { kind: 'error', text: dependencyMessage(missing) }
        queue(agent, input === '--status' ? '仅调用 agent_teams_status 查询并展示当前团队状态。' : '/' + commandName + ' --delete')
        return { kind: 'success', text: '正在核对当前团队。' }
      }
      if (input.startsWith('--') && !/^--preview(?:\s|$)/u.test(input)) return { kind: 'error', text: '未知选项，请使用 --tools、--native、--status、--delete 或 --preview。' }
      const preview = /^--preview(?:\s|$)/u.test(rawInput.trim())
      const goal = preview ? rawInput.trim().replace(/^--preview\s*/u, '').trim() : rawInput.trim()
      if (!goal) return { kind: 'error', text: '用法 /team-forge [--preview] <目标>' }
      if (old?.management && !old.management.error) return { kind: 'error', text: '请先完成删除或回复「取消删除」。' }
      if (old && !old.done && old.teamId && old.workspace === cwd(agent)) {
        return { kind: 'error', text: '当前会话已有初始化草案，请回复「改：…」「继续初始化」或「取消」。' }
      }
      if (!preview) {
        const missing = capabilities(ctx, agent)
        if (missing.length) return { kind: 'error', text: dependencyMessage(missing) }
      }
      const state = newPlan(cwd(agent), goal, preview)
      sessions.set(agent, state)
      queue(agent, '/' + commandName + ' ' + input)
      return { kind: 'success', text: preview ? '开始只读评估。' : '开始规划。会先保存原生待启动草案，批准前暂勿在面板启动。' }
    }
  })

  ctx.tools.register(defineTool({
    name: scanTool,
    description: '只读扫描当前工作区，返回方案依据和验证脚本目录',
    parameters: {},
    output,
    async execute(_args, exec) {
      const state = current(exec.agent)
      if (!planning(exec)) throw new Error('请先运行 /team-forge')
      if (state.authorizedTurn !== state.turn || (state.displayed && !state.editReason)) throw new Error('已经展示的草案需要用户明确要求修改')
      state.scan = await scanWorkspace(state.workspace, exec.signal, log)
      state.scanId = randomUUID()
      state.confirmation = undefined
      if (state.plan) { state.plan = undefined; state.displayed = undefined }
      return { scanId: state.scanId, profile: state.scan.profile }
    }
  }), { when: planning })

  ctx.tools.register(defineTool({
    name: validateTool,
    description: '校验内部质量计划。收到改动请求后提交完整修订版。',
    parameters: {
      scanId: { type: 'string', required: true },
      draftJson: { type: 'string', required: true }
    },
    output,
    async execute(args, exec) {
      const state = current(exec.agent)
      if (!state?.scan || args.scanId !== state.scanId || state.workspace !== cwd(exec.agent)) throw new Error('扫描已失效，请重新扫描')
      if (state.authorizedTurn !== state.turn) throw new Error('当前讨论不修改方案')
      if (state.displayed && !state.editReason) throw new Error('修改已展示版本需要用户明确提出修改')
      if (state.busy || state.done) throw new Error('当前阶段不能调整草案')
      if (args.draftJson.length > 100000) throw new Error('草案超过大小上限')
      const previous = state.plan
      let input
      try {
        input = JSON.parse(args.draftJson)
      } catch (error) {
        log.debug('草案 JSON 格式错误：%s', error.message)
        return { valid: false, errors: [{ field: 'draftJson', reason: '草案须为有效 JSON', suggestion: '修正语法后再次提交' }] }
      }
      const result = validatePlan(state.scan, input, state.goal + (state.editReason ?? ''), maxMembers)
      if (!result.valid) return result
      if (!await currentEvidence(state.scan, result, log)) {
        return { valid: false, errors: [{ field: 'evidence', reason: '验证脚本或工作区路径已改变', suggestion: '重新扫描并校验' }] }
      }
      if (state.teamId && (result.normalizedDraft.name !== state.teamName || result.normalizedDraft.description !== state.teamDescription)) {
        return { valid: false, errors: [{ object: '团队', field: 'name/description', reason: '原生草案名称与目标已保存', suggestion: '保持原值或经用户同意后在面板放弃并重建' }] }
      }
      if (previous?.planHash !== result.planHash) state.revision++
      state.plan = result
      state.displayed = undefined
      state.confirmation = undefined
      state.statusReady = false
      state.phase = 'validated'
      return { ...result, revision: state.revision }
    }
  }), { when: planning })

  ctx.tools.register(defineTool({
    name: presentTool,
    description: '展示已核对的完整原生草案，登记可以在之后轮次批准的版本',
    parameters: {},
    output,
    async execute(_args, exec) {
      const state = current(exec.agent)
      if (!state?.plan || !state.teamId || !state.statusReady || state.busy || state.failure ||
          state.blocked || state.needsRevision || state.authorizedTurn !== state.turn ||
          nextWrite(state)) throw new Error('草案尚未完整核对')
      if (!await currentEvidence(state.scan, state.plan, log)) throw new Error('工作区证据已变化，请重新扫描和校验')
      const canApprove = Boolean(ctx.tools.get(prefix + 'approve', exec.agent))
      return { revision: state.revision, phase: 'staged', draft: state.plan.normalizedDraft,
        note: canApprove ? '已保存，尚未启动。回复「确认启动」「改：…」或「取消」。' :
          '已保存，尚未启动。请在原生面板批准，也可回复「改：…」或「取消」。' }
    }
  }), { when: planning })

  ctx.on('agent/pre-step', async ({ agent, messages, turn, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    let state = current(agent)
    if (state?.turn === turn || state?.management?.pending || state?.busy) return decision
    const text = userText(messages)
    if (!state && (!deleteRequest.test(text) || !ctx.tools.get(prefix + 'status', agent))) return decision
    signal.throwIfAborted()
    if (state && state.workspace !== cwd(agent)) {
      sessions.delete(agent)
      return decision
    }
    const op = state?.management
    if (deleteRequest.test(text)) {
      const missing = missingTools(agent, ['status', 'delete'])
      const previous = op ? op.previous : state
      sessions.set(agent, { workspace: cwd(agent), turn, management: {
        previous, error: missing.length ? dependencyMessage(missing) : undefined
      } })
      return decision
    }
    if (op) {
      if (/^确认删除团队[。！!]?$/u.test(text)) {
        if (!op.presented || op.confirmed || op.error || turn <= state.turn) op.error = '删除确认已失效，请重新发起删除。'
        else op.confirmed = true
        op.checked = false
        state.turn = turn
        return decision
      }
      // 取消、其他话题或过期确认均撤销删除授权，恢复先前的规划。
      state = op.previous
      if (!state) { sessions.delete(agent); return decision }
      sessions.set(agent, state)
      if (/^取消(?:删除)?[。！!]?$/u.test(text)) {
        state.turn = turn
        state.statusReady = false
        return decision
      }
    }
    if (!state || state.done) return decision
    if (state.turn !== turn) {
      if (state.preview && state.turn !== undefined) { sessions.delete(agent); return decision }
      state.turn = turn
      state.confirmation = undefined
      state.statusReady = false
      if (state.authorizedTurn === undefined && text.startsWith('/' + commandName + ' ')) state.authorizedTurn = turn
      if (controls.test(text)) {
        if (text.startsWith('取消')) sessions.delete(agent)
        else if (text.startsWith('改')) {
          state.editReason = text
          state.authorizedTurn = turn
          state.displayed = undefined
          state.needsRevision = true
        } else if (text.startsWith('继续初始化') && !state.blocked) {
          state.retryRequested = Boolean(state.failure)
          state.authorizedTurn = turn
        } else if (text.startsWith('确认启动') && ctx.tools.get(prefix + 'approve', agent) &&
          state.displayed?.revision === state.revision && state.displayed.turn < turn && !state.failure && !state.blocked) {
          state.confirmation = text
          state.authorizedTurn = turn
        }
      }
    }
    return decision
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const state = current(exec.agent)
    if (planning(exec) && state.plan && !state.preview && exec.name.startsWith(prefix) && exec.name !== prefix + 'status' &&
        !await currentEvidence(state.scan, state.plan, log)) {
      state.statusReady = false
      state.displayed = undefined
      state.needsRevision = true
      return { kind: 'deny', reason: '工作区证据已变化，请重新扫描并校验计划。' }
    }
    return next()
  })

  ctx.tools.guard(exec => {
    const state = current(exec.agent)
    if (!state || !exec.name.startsWith(prefix) || exec.name === prefix + 'status' || state.done) return
    if (state.workspace !== cwd(exec.agent)) return deny('工作区已变化，请重新核对团队。')
    const op = state.management
    if (op) {
      if (exec.name !== prefix + 'delete' || managementNext(op).tool !== exec.name ||
          !matchesArguments('delete', exec.arguments, {})) return deny('请先核对当前团队，在后续轮次确认删除并复查状态。')
      op.pending = { token: exec.token }
      return
    }
    if (state.preview) return deny('当前仅支持预览。')
    const missing = capabilities(ctx, exec.agent)
    if (missing.length) return deny(dependencyMessage(missing))
    if (state.authorizedTurn !== state.turn) return deny('本轮讨论未授权初始化操作。')
    if (!state.plan || !state.statusReady || state.busy || state.failure || state.blocked || state.needsRevision) return deny('需要校验当前版本并核对上游状态，或处理未完成操作。')
    const tool = exec.name.slice(prefix.length)
    const operation = nextWrite(state)
    if (tool === 'approve') {
      if (operation || !state.confirmation || state.displayed?.revision !== state.revision ||
          !ctx.tools.get(exec.name, exec.agent) || !matchesArguments(tool, exec.arguments, { confirmation: state.confirmation })) return deny('需要用户在后续轮次明确批准刚展示的完整草案。')
      state.busy = { tool, token: exec.token }
      return
    }
    if (!operation || operation.blocked || tool !== operation.tool || !matchesArguments(tool, exec.arguments, operation.args)) return deny('调用与已校验的下一项操作不符。如需转交原生管理，请使用 /team-forge --native。')
    state.busy = { ...operation, token: exec.token }
  })

  ctx.on('tools/result', (exec, result) => {
    const state = current(exec.agent)
    if (!state) return
    const op = state.management
    if (op) {
      if (exec.name === prefix + 'status' && !op.pending) {
        if (result.isError) op.error = noTeam.test(result.error?.message ?? '') ? '当前没有可删除的团队。' : '无法核对团队状态，请重新发起删除。'
        else checkTarget(op, result.value)
      } else if (exec.name === 'team_forge_next' && !result.isError && result.value?.status === 'awaiting_confirmation' && op.checked) {
        op.presented = true
      } else if (exec.name === prefix + 'delete' && op.pending && op.pending.token === exec.token) {
        op.pending = undefined
        if (!result.isError && result.value?.deleted === true && result.value.team_name === op.target.name) {
          sessions.delete(exec.agent)
        } else {
          op.error = '删除失败或回执不符，请核对原生团队状态后重新发起。'
          log.warn('团队归档未确认：%s', result.error?.message ?? op.error)
        }
      }
      return
    }
    if (exec.name === validateTool && !result.isError && result.value?.valid) { state.needsRevision = false; return }
    if (exec.name === presentTool && !result.isError && result.value?.revision === state.revision) {
      state.displayed = { revision: state.revision, turn: state.turn }
      state.editReason = undefined
      return
    }
    if (exec.name === prefix + 'status' && !state.busy && !state.done) {
      if (!state.preview && !state.teamId && !result.isError && result.value?.team_id) {
        // 已有原生团队不属于本次初始化，立即交还上游管理。
        sessions.delete(exec.agent)
        return
      }
      observeStatus(state, result)
      return
    }
    if (state.busy?.token !== exec.token || !state.busy) return
    const operation = state.busy
    state.busy = undefined
    state.statusReady = false
    if (result.isError) {
      state.failure = result.error.message ?? '上游调用失败，需重新核对。'
      state.failedOperation = operation
      log.warn('初始化操作失败 %s：%s', operation.tool, state.failure)
      return
    }
    if (operation.tool === 'approve') {
      if (result.value?.status === 'running' && result.value?.team_id === state.teamId) {
        state.done = true
      } else state.failure = '启动回执与草案不符，请核对实际状态。'
      return
    }
    if (!recordWrite(state, operation, result.value ?? {})) {
      state.failure = '写入回执不完整，请核对实际状态。'
      state.failedOperation = operation
      return
    }
    if (operation.tool === 'create') {
      state.teamName = operation.args.name
      state.teamDescription = operation.args.description
    }
  })
}

/** 将权威状态返回应用到会话，绝不根据模型转述恢复 ID。
 * @param state 当前初始化状态。
 * @param result 上游状态工具结果。
 */
export function observeStatus(state, result) {
  state.statusReady = false
  if (result.isError) {
    if (!state.teamId && noTeam.test(result.error.message ?? '')) {
      if (state.retryRequested) { state.failure = undefined; state.retryRequested = false }
      state.statusReady = !state.failure && !state.blocked
    } else if (state.teamId && noTeam.test(result.error.message ?? '')) {
      state.blocked = '原生草案已不可见，可能已放弃。停止写入，请核对面板。'
      state.displayed = undefined
    }
    return
  }
  const snapshot = result.value ?? {}
  if (state.teamId && snapshot.team_id === state.teamId && snapshot.phase === 'running') {
    state.done = true
    const pending = nextWrite({ ...state, statusReady: true, blocked: undefined })
    state.failure = pending ? '原生面板已提前启动，初始化停止，草案未完整写入。' : undefined
    return
  }
  if (!state.teamId || !matches(state, snapshot)) {
    state.blocked = '已有团队或原生草案与本地回执不一致，请核实原生面板。'
    state.displayed = undefined
    return
  }
  if (state.retryRequested) { state.failure = undefined; state.retryRequested = false }
  state.statusReady = !state.failure && !state.blocked
}
