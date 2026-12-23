import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { currentScripts, scanWorkspace } from '../src/scan.js'
import { validatePlan, taskArguments } from '../src/plan.js'
import { argumentIssues, matches, matchesArguments, nextWrite, recordWrite } from '../src/session.js'
import { checkTarget, managementNext, operations } from '../src/management.js'

const log = { debug() {}, warn() {} }
const signal = new AbortController().signal
const draft = () => ({
  name: 'feature', description: '实现并审查', difficulty: '中', rationale: '独立审查',
  members: [{ name: 'dev', role: '实现' }, { name: 'reviewer', role: '审查' }],
  tasks: [
    { id: 'b', subject: '审查实现', kind: 'review', assignee: 'reviewer', dependencies: ['a'],
      objective: '确认行为', acceptance: ['通过回归测试'], evidence: ['src'], reviewedTaskId: 'a' },
    { id: 'a', subject: '实现功能', kind: 'implementation', assignee: 'dev', dependencies: [],
      objective: '实现指定行为', acceptance: ['行为正确'], evidence: ['src'], inScope: ['src/new.js'],
      verifyScriptIds: ['package.json#test'] }
  ]
})

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'team-forge-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'src'))
  await mkdir(join(dir, 'node_modules'))
  await writeFile(join(dir, 'src', 'old.js'), 'export const value = 1\n')
  await writeFile(join(dir, 'node_modules', 'hidden.js'), 'ignored')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
  return { dir, scan: await scanWorkspace(dir, signal, log) }
}

test('扫描只提取命令与依据，并检测脚本来源变化', async t => {
  const { dir, scan } = await fixture(t)
  assert.equal(scan.profile.scripts[0].command, 'npm run test')
  assert(scan.evidence.has('src/old.js'))
  assert(!scan.evidence.has('node_modules/hidden.js'))
  assert(await currentScripts(scan, ['package.json'], log))
  await writeFile(join(dir, 'package.json'), '{}')
  assert.equal(await currentScripts(scan, ['package.json'], log), false)
})

test('允许最小团队，按真实脚本验证并阻止无成员方案', async t => {
  const { scan } = await fixture(t)
  const plan = draft()
  plan.members.pop()
  plan.tasks.shift()
  plan.difficulty = '低'
  assert.equal(validatePlan(scan, plan, '需求', 6).valid, true)
  assert.equal(validatePlan(scan, { ...plan, members: [] }, '需求', 6).valid, false)
  plan.tasks[0].verifyScriptIds = ['伪造命令']
  assert.equal(validatePlan(scan, plan, '需求', 6).valid, false)
})

test('阻止自审、循环依赖和越界路径', async t => {
  const { scan } = await fixture(t)
  for (const change of [
    p => p.tasks[0].assignee = 'dev',
    p => p.tasks[1].dependencies = ['b'],
    p => p.tasks[1].inScope = ['../elsewhere']
  ]) {
    const plan = draft()
    change(plan)
    assert.equal(validatePlan(scan, plan, '需求', 6).valid, false)
  }
})

test('创建任务仅允许省略空依赖，保留其他参数与真实依赖的严格校验', () => {
  const args = { subject: '梳理需求', kind: 'work', assignee: 'dev', description: '验收标准\n- 输出清单' }
  const expected = { ...args, dependencies: [] }
  assert(matchesArguments('create_task', args, expected))
  assert(matchesArguments('create_task', expected, expected))
  for (const change of [{ dependencies: null }, { dependencies: ['other'] }, { description: '变更' }, { resume: true }]) {
    assert(!matchesArguments('create_task', { ...args, ...change }, expected))
  }
  const dependent = { ...args, dependencies: ['task-001'] }
  assert(!matchesArguments('create_task', args, dependent))
  assert(matchesArguments('create_task', dependent, dependent))
  assert(!matchesArguments('edit_plan', args, expected))
})

test('参数提示区分多余、缺少、内容和格式差异，不回显字段值', () => {
  const expected = { description: '原文\n验收标准', dependencies: ['real-id'], assignee: 'dev' }
  const actual = { description: '错误原文', evidence: ['私有路径'], assignee: 'dev' }
  const message = argumentIssues('create_task', actual, expected).join('。')
  assert.match(message, /多余字段：evidence/)
  assert.match(message, /缺少字段：dependencies/)
  assert.match(message, /值不一致：description/)
  assert.doesNotMatch(message, /错误原文|私有路径|real-id/)
  const formatted = { ...expected, description: ' 原文\r\n验收标准 ' }
  assert.match(argumentIssues('create_task', formatted, expected).join('。'), /首尾空白和换行/)
  assert(!matchesArguments('create_task', formatted, expected))
  assert(!matchesArguments('delete', null, {}))
  assert(!matchesArguments('approve', { confirmation: '确认启动 ' }, { confirmation: '确认启动' }))
})

test('按依赖换真实 ID，核对草案回执及后续修改', async t => {
  const { scan } = await fixture(t)
  const plan = validatePlan(scan, draft(), '需求', 6)
  assert(plan.valid)
  assert.deepEqual(plan.normalizedDraft.parallelism, { initial: 1, peakEstimate: 1 })
  const state = { plan, statusReady: true, ids: new Map(), tasks: new Map(), members: new Map() }
  const apply = (tool, response) => {
    const next = nextWrite(state)
    assert.equal(next.tool, tool)
    assert(recordWrite(state, next, response))
    state.statusReady = true
  }
  apply('create', { phase: 'staged', team_id: 'feature' })
  apply('add_member', { member_name: 'dev' })
  apply('add_member', { member_name: 'reviewer' })
  apply('create_task', { task_id: 'task-001' })
  const review = taskArguments(plan.normalizedDraft.tasks[1], state.ids)
  assert.deepEqual(review.dependencies, ['task-001'])
  assert.equal(review.reviewedTaskId, 'task-001')
  apply('create_task', { task_id: 'task-002' })
  assert.equal(nextWrite(state), null)
  const snapshot = {
    team_id: 'feature', phase: 'staged', members: plan.normalizedDraft.members,
    tasks: [...state.tasks.values()].map(({ realId, args }) => ({ id: realId, status: 'pending', ...args }))
  }
  assert(matches(state, snapshot))
  assert(!matches(state, { ...snapshot, phase: 'running' }))
  const changed = draft()
  changed.tasks[0].subject = '检查回归'
  state.plan = validatePlan(scan, changed, '需求', 6)
  assert.equal(nextWrite(state).tool, 'edit_plan')
})

test('高难度需求保留完整质量链，各实现独立审查并汇合到集成', async t => {
  const { scan } = await fixture(t)
  const plan = draft()
  const [review, implementation] = plan.tasks
  plan.difficulty = '高'
  plan.members.push({ name: 'dev2', role: '独立模块实现' }, { name: 'validator', role: '验证和集成' })
  const gate = (id, kind, assignee, dependencies) => ({
    id, subject: id, kind, assignee, dependencies, objective: '完成 ' + id,
    acceptance: ['交付物满足需求'], evidence: ['src']
  })
  plan.tasks = [
    gate('integration', 'integration', 'validator', ['b', 'review2']),
    { ...review, dependencies: ['a', 'verify'] },
    { ...review, id: 'review2', reviewedTaskId: 'impl2', dependencies: ['impl2', 'verify'] },
    gate('verify', 'verification', 'validator', ['a', 'impl2']),
    { ...implementation, dependencies: ['req'] },
    { ...implementation, id: 'impl2', assignee: 'dev2', inScope: ['src/another.js'], dependencies: ['req'] },
    gate('req', 'requirements', 'reviewer', [])
  ]
  const result = validatePlan(scan, plan, '需求', 6)
  assert(result.valid, JSON.stringify(result.errors))
  assert.deepEqual(result.normalizedDraft.parallelism, { initial: 1, peakEstimate: 2 })
  const ids = new Map()
  for (const [i, task] of result.normalizedDraft.tasks.entries()) {
    const args = taskArguments(task, ids)
    if (task.kind === 'integration') assert.deepEqual(args.dependencies, [ids.get('b'), ids.get('review2')])
    ids.set(task.id, 'actual-' + i)
  }
  plan.tasks[0].dependencies.pop()
  assert(!validatePlan(scan, plan, '需求', 6).valid)
})

test('归档只允许队长确认同一团队，拦截身份、阶段和数量变化', () => {
  const snapshot = { viewer: 'captain', team_id: 'a', team_name: 'A', phase: 'staged', members: [], tasks: [] }
  for (const change of [{ viewer: 'dev' }, { team_id: 'b' }, { team_name: 'B' }, { phase: 'running' }, { members: [{}] }, { tasks: [{}] }]) {
    const op = {}
    checkTarget(op, snapshot)
    assert.equal(managementNext(op).status, 'awaiting_confirmation')
    op.confirmed = true
    checkTarget(op, { ...snapshot, ...change })
    assert.equal(managementNext(op).status, 'blocked')
  }
})

const runtimeRoot = process.env.DSH_MODULE_ROOT
test('DSH 公开工具定义驱动命令、暂存与用户批准', { skip: !runtimeRoot }, async t => {
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/') && !context.parentURL?.includes('/node_modules/')) {
      return next(specifier, { ...context, parentURL: pathToFileURL(join(runtimeRoot, '..', 'package.json')).href })
    }
    return next(specifier, context)
  } })
  t.after(() => hook.deregister())
  const { apply } = await import('../src/index.js')
  const { dir } = await fixture(t)
  const tools = new Map(['status','create','add_member','create_task','approve'].map(key => ['agent_teams_' + key, {}]))
  const handlers = new Map()
  let guard, command, queued, section
  const ctx = {
    systemPrompt: { section(value) { section = value } },
    logger: log, commands: { register(value) { command = value } },
    tools: { register(tool) { tools.set(tool.name, tool) }, get(key) { return tools.get(key) }, guard(fn) { guard = fn } },
    on(event, listener) { handlers.set(event, listener) }
  }
  apply(ctx)
  assert.equal(command.name, 'team-forge')
  const agent = { session: { header: { cwd: dir, version: 4 } }, followup(message) { queued = message } }
  const step = (turn, messages = []) => handlers.get('agent/pre-step')({ agent, messages, turn, signal },
    async () => ({ kind: 'enter', messages }))
  const emit = (name, result, token) => handlers.get('tools/result')({ agent, name, token }, result)
  const execute = async (name, args) => {
    const value = await tools.get(name).execute(args, { agent, signal })
    emit(name, { isError: false, value })
    return value
  }
  const write = (tool, args, value) => {
    const name = 'agent_teams_' + tool
    const token = {}
    assert.equal(guard({ agent, name, arguments: args, token }), undefined)
    emit(name, { isError: false, value }, token)
  }
  assert.equal(section.text({ agent }), '')
  const upstream = new Map([...tools].filter(([key]) => key.startsWith('agent_teams_')))
  for (const key of upstream.keys()) tools.delete(key)
  const run = rawInput => command.handler({ agent, rawInput })
  const unavailable = run('需求')
  assert.equal(unavailable.kind, 'error')
  assert.match(unavailable.text, /@nanmicoder\/dsh-agent-teams/)
  assert.equal(queued, undefined)
  assert.equal(run('--preview 需求').kind, 'success')
  await step(0, [queued])
  assert.doesNotMatch(section.text({ agent }), /agent_teams_status/)
  const preview = await execute('team_forge_scan', {})
  assert((await execute('team_forge_validate', { scanId: preview.scanId, draftJson: JSON.stringify(draft()) })).valid)
  assert.equal((await execute('team_forge_next', {})).status, 'preview')
  assert(guard({ agent, name: 'agent_teams_create' }))
  await step(1)
  assert.equal(section.text({ agent }), '')
  assert.equal(guard({ agent, name: 'agent_teams_create' }), undefined)
  for (const [key, value] of upstream) tools.set(key, value)
  tools.delete('agent_teams_create_task')
  assert.match(run('需求').text, /agent_teams_create_task/)
  tools.set('agent_teams_create_task', { parameters: { properties: {} } })
  assert.match(run('需求').text, /Schema/)
  tools.set('agent_teams_create_task', {})
  assert.equal(command.handler({ agent, rawInput: ' 实现指定需求' }).kind, 'success')
  const initial = await step(1, [queued])
  assert.deepEqual(initial.messages, [queued])
  assert.equal(queued.content[0].text, '/team-forge 实现指定需求')
  const rules = section.text({ scope: agent })
  assert.match(rules, /team_forge_scan/)
  assert.match(rules, /禁止额外传 evidence/)
  assert.match(rules, /最多两次/)
  assert.doesNotMatch(rules, /实现指定需求|statusReady/)
  assert.equal(section.text({ agent: { ...agent } }), '')
  const { renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  assert.match(renderPrompt({ sections: [{ ...section, text: rules }], variables: {} }), /team_forge_next/)
  emit('agent_teams_status', { isError: true, error: { message: 'you do not lead or belong to any active team yet' } })
  assert.deepEqual((await step(1)).messages, [])
  const { scanId } = await execute('team_forge_scan', {})
  assert.deepEqual((await step(1)).messages, [])
  assert.equal(section.text({ agent }), rules)
  const one = draft()
  one.members.pop()
  one.tasks.shift()
  const plan = await execute('team_forge_validate', { scanId, draftJson: JSON.stringify(one) })
  assert(plan.valid)
  emit('agent_teams_status', { isError: true, error: { message: 'you do not lead or belong to any active team yet' } })
  assert.deepEqual((await step(1)).messages, [])
  const next = () => execute('team_forge_next', {})
  assert.deepEqual(await next(), { tool: 'agent_teams_create', args: { name: one.name, description: one.description, approval: 'required' } })
  assert(guard({ agent, name: 'agent_teams_create', arguments: { approval: 'automatic' } }))
  write('create', { name: one.name, description: one.description, approval: 'required' }, { team_id: one.name, phase: 'staged' })
  const snapshot = { team_id: one.name, phase: 'staged', members: [], tasks: [] }
  const status = () => emit('agent_teams_status', { isError: false, value: snapshot })
  status()
  write('add_member', one.members[0], { member_name: 'dev' })
  snapshot.members.push(one.members[0])
  status()
  const { tool, args } = await next()
  assert.equal(tool, 'agent_teams_create_task')
  const { dependencies, ...withoutDependencies } = args
  assert.deepEqual(dependencies, [])
  const exec = { agent, name: tool, arguments: withoutDependencies }
  assert.match(guard({ ...exec, arguments: { ...withoutDependencies, evidence: ['src'] } }).reason, /多余字段：evidence/)
  const corrected = await next()
  assert.equal(corrected.correction.remaining, 2)
  assert.deepEqual(corrected.args, args)
  assert(!Object.hasOwn(corrected.args, 'evidence'))
  assert.deepEqual(await handlers.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' })), { kind: 'allow' })
  write('create_task', withoutDependencies, { task_id: 'real-id' })
  snapshot.tasks.push({ ...args, id: 'real-id', status: 'pending' })
  status()
  assert.deepEqual(await next(), { tool: 'team_forge_present', args: {} })
  assert.deepEqual((await step(1)).messages, [])
  await execute('team_forge_present', {})
  assert(guard({ agent, name: 'agent_teams_approve', arguments: { confirmation: '确认启动' } }))
  const confirmation = { source: { kind: 'user' }, content: [{ type: 'text', text: '确认启动' }] }
  const afterApproval = await step(2, [confirmation])
  assert.deepEqual(afterApproval.messages, [confirmation])
  assert(guard({ agent, name: 'agent_teams_approve', arguments: { confirmation: '确认启动' } }))
  status()
  assert.deepEqual(await next(), { tool: 'agent_teams_approve', args: { confirmation: '确认启动' } })
  write('approve', { confirmation: '确认启动' }, { team_id: one.name, status: 'running' })
  assert.deepEqual((await step(2)).messages, [])
  assert.equal(section.text({ agent }), '')

  const say = (turn, text) => step(turn, [{ source: { kind: 'user' }, content: [{ type: 'text', text }] }])
  const deletion = { agent, name: 'agent_teams_delete', arguments: {}, token: {} }
  Object.assign(snapshot, { team_name: one.name, viewer: 'captain', phase: 'running' })
  assert.equal(run('--reset').kind, 'error')
  assert.equal(run('--delete').kind, 'error')
  for (const key of Object.keys(operations)) tools.set('agent_teams_' + key, {})
  const inventory = run('--tools').text
  assert.equal(Object.keys(operations).length, 14)
  const native = () => {
    for (const key of Object.keys(operations)) {
      const name = 'agent_teams_' + key
      assert(inventory.includes(name))
      assert.equal(guard({ agent, name, arguments: {} }), undefined, name)
    }
  }
  native()
  assert.equal(run('--status').kind, 'success')
  assert.match(queued.content[0].text, /agent_teams_status/)
  await step(3, [queued])
  status()
  native()
  assert.equal(run('新需求').kind, 'success')
  await step(4, [queued])
  status()
  native()
  run('新需求')
  await step(5, [queued])
  await say(6, '取消')
  native()
  run('新需求')
  await step(7, [queued])
  assert(guard(deletion))
  assert.equal(run('--native 给 dev 发送进度提醒').kind, 'success')
  assert.match(queued.content[0].text, /给 dev 发送进度提醒/)
  native()

  assert.equal(run('--delete').kind, 'success')
  await step(8, [queued])
  assert.equal((await next()).tool, 'agent_teams_status')
  status()
  assert.equal((await next()).confirm, '确认删除团队')
  assert(guard(deletion))
  await say(9, '取消删除')
  assert.equal(section.text({ agent }), '')
  await say(10, '删除团队')
  status()
  await next()
  await say(11, '确认删除团队')
  assert(guard(deletion))
  snapshot.team_id = 'different'
  status()
  assert.equal((await next()).status, 'blocked')
  assert(guard(deletion))
  snapshot.team_id = one.name
  await say(12, '删除团队')
  status()
  await next()
  await say(13, '确认删除团队')
  status()
  assert.deepEqual(await next(), { tool: 'agent_teams_delete', args: {} })
  assert(guard({ ...deletion, arguments: { force: true } }))
  assert.equal(guard(deletion), undefined)
  assert(guard(deletion))
  emit(deletion.name, { isError: true, error: { message: '归档失败' } }, deletion.token)
  assert.equal((await next()).status, 'blocked')
  assert(guard(deletion))

  // 模拟初始化期间脚本变化，删除不应依赖已过期的工作区证据。
  assert.equal(run('重新规划').kind, 'success')
  await step(14, [queued])
  const scan = await execute('team_forge_scan', {})
  assert((await execute('team_forge_validate', { scanId: scan.scanId, draftJson: JSON.stringify(one) })).valid)
  emit('agent_teams_status', { isError: true, error: { message: 'you do not lead or belong to any active team yet' } })
  write('create', (await next()).args, { team_id: one.name, phase: 'staged' })
  snapshot.phase = 'staged'
  await writeFile(join(dir, 'package.json'), '{}')
  const pre = name => handlers.get('tools/pre-execute')({ agent, name }, async () => ({ kind: 'allow' }))
  assert.equal((await pre('agent_teams_add_member')).kind, 'deny')
  assert.deepEqual(await next(), { tool: 'team_forge_scan', args: {} })
  await say(15, '删除团队')
  status()
  assert.equal((await next()).team.phase, 'staged')
  await say(16, '确认删除团队')
  status()
  assert.equal((await pre(deletion.name)).kind, 'allow')
  write('delete', {}, { deleted: true, team_name: one.name })
  native()
  assert.equal(section.text({ agent }), '')
  assert.equal(run('重新建队').kind, 'success')

  await t.test('连续误传内部字段后暂停，中断后核对状态续建，写入异常不重发', async () => {
    await step(17, [queued])
    const fresh = await execute('team_forge_scan', {})
    const work = { ...one, tasks: [{ id: 'a', subject: '检查文档', kind: 'work', assignee: 'dev',
      description: '检查“规范”', dependencies: [], evidence: ['src'], acceptance: ['列出问题'] }] }
    const valid = await execute('team_forge_validate', { scanId: fresh.scanId, draftJson: JSON.stringify(work) })
    assert(valid.valid)
    assert.match(valid.note, /agent_teams_status/)
    emit('agent_teams_status', { isError: true, error: { message: 'you do not lead or belong to any active team yet' } })
    write('create', (await next()).args, { team_id: one.name, phase: 'staged' })
    snapshot.tasks = []
    snapshot.members = []
    status()
    write('add_member', one.members[0], { member_name: 'dev' })
    snapshot.members.push(one.members[0])
    status()
    const task = await next()
    assert.match(task.args.description, /验收标准/)
    const call = { agent, name: task.tool, arguments: task.args, token: {} }
    const wrong = { ...call, arguments: { ...task.args, evidence: ['src'], description: '检查规范' } }
    for (const remaining of [2, 1]) {
      assert.match(guard(wrong).reason, /本次未执行.*evidence.*description/)
      const retry = await next()
      assert.equal(retry.correction.remaining, remaining)
      assert.deepEqual(retry.args, task.args)
      status()
    }
    assert.match(guard(wrong).reason, /停止重试/)
    assert.equal((await next()).reason, 'correction_limit')
    assert(guard(call))
    await say(18, '现在进度如何？')
    const waiting = await next()
    assert.equal(waiting.reason, 'turn_not_authorized')
    assert.equal(waiting.resumeCommand, '继续初始化')
    assert.deepEqual(waiting.progress, { membersCreated: 1, membersTotal: 1, tasksCreated: 0, tasksTotal: 1 })
    assert.match(guard(call).reason, /继续初始化/)
    await say(19, '继续初始化')
    assert.equal((await next()).tool, 'agent_teams_status')
    emit('agent_teams_status', { isError: true, error: { message: 'timeout' } })
    assert.equal((await next()).reason, 'status_unavailable')
    await say(20, '继续初始化')
    status()
    assert.deepEqual(await next(), task)
    assert.equal(guard(call), undefined)
    assert.equal((await next()).reason, 'write_in_progress')
    emit(call.name, { isError: true, error: { message: 'timeout' } }, call.token)
    assert.equal((await next()).status, 'blocked')
    assert(guard(call))
    await say(21, '继续初始化')
    assert.equal((await next()).tool, 'agent_teams_status')
    snapshot.tasks.push({ ...task.args, id: 'unknown', status: 'pending' })
    status()
    assert.equal((await next()).status, 'blocked')
    assert(guard(call))
  })
})
