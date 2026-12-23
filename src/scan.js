import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

// 扫描资源预算与默认排除项。
const git = promisify(execFile)
const excluded = /^(?:\..*|node_modules|dist|build|bin|obj|target|vendor|coverage|venv|__pycache__)$|(?:^|[.-])(?:secrets?|credentials?|id_rsa)(?:[.-]|$)|\.(?:pem|key|pfx|p12)$/i
const code = /\.(?:[cm]?[jt]sx?|py|cs|java|kt|go|rs|rb|php|vue|svelte|sql|sh|ps1|cpp|c|h|swift)$/i
const safeToken = /^[\w][\w.-]*$/
const limits = { files: 3000, entries: 12000, fileBytes: 128 * 1024, bytes: 3 * 1024 * 1024, ms: 5000 }

/** 判断路径是否为普通工作区相对路径。
 * @param value 待检查路径。
 */
export function safePath(value) {
  return typeof value === 'string' && value.length <= 512 && value === value.trim() && !value.startsWith('~') && !/[\x00-\x1f\\:]/.test(value) &&
    value.replace(/\/$/, '').split('/').every(part => part && !/[. ]$/.test(part))
}

/** 在读取前拒绝指向工作区外部或经链接跳转的文件。
 * @param root 规范化工作区根目录。
 * @param relative 文件的工作区相对路径。
 */
async function regularFile(root, relative) {
  const file = path.resolve(root, relative)
  const actual = await realpath(file)
  if (path.relative(file, actual) !== '') return null
  const stat = await lstat(file)
  return stat.isFile() && stat.size <= limits.fileBytes ? { file, stat } : null
}

/** 枚举非 Git 工作区中的普通文件。
 * @param root 工作区根目录。
 * @param stop 检测超时与取消。
 * @param truncated 写入覆盖限制的集合。
 */
async function walk(root, stop, truncated) {
  const dirs = ['']
  const files = []
  let entries = 0
  while (dirs.length && !stop()) {
    const dir = dirs.shift()
    for (const item of await readdir(path.join(root, dir), { withFileTypes: true })) {
      if (++entries > limits.entries || files.length >= limits.files || stop()) {
        truncated.add('遍历上限')
        return files
      }
      if (excluded.test(item.name)) continue
      const name = dir ? dir + '/' + item.name : item.name
      if (item.isDirectory()) dirs.push(name)
      else if (item.isFile()) files.push(name)
    }
  }
  return files
}

/** 扫描工作区并保留可供校验的原始证据。
 * @param workspace 当前会话的工作区。
 * @param signal 调用取消信号。
 * @param log 宿主日志。
 */
export async function scanWorkspace(workspace, signal, log) {
  const root = await realpath(workspace)
  const deadline = Date.now() + limits.ms
  const truncated = new Set()
  const stop = () => {
    signal?.throwIfAborted()
    if (Date.now() < deadline) return false
    truncated.add('扫描超时')
    return true
  }
  let listed
  try {
    const { stdout } = await git('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'], {
      signal, timeout: 1500, maxBuffer: 2 * 1024 * 1024, windowsHide: true
    })
    listed = stdout.split('\0')
  } catch (error) {
    log.debug('Git 文件清单不可用，改用目录遍历：%s', error.message)
    signal?.throwIfAborted()
    truncated.add('使用默认目录忽略规则')
    listed = await walk(root, stop, truncated)
  }
  const files = [...new Set(listed)].filter(file => safePath(file) && !file.split('/').some(part => excluded.test(part)))
  const profile = { fileCount: files.length, scanned: 0, loc: 0, languages: Object.create(null), modules: Object.create(null), workspace: [], imports: [], scripts: [], tests: Object.create(null), evidence: [], truncated: [] }
  const evidence = new Set()
  const directories = new Set()
  const stamps = new Map()
  const imports = new Set()
  let bytes = 0
  let examined = 0
  files.sort((a, b) => Number(!/(^|\/)package\.json$/.test(a)) - Number(!/(^|\/)package\.json$/.test(b)) || a.localeCompare(b))
  for (const file of files) {
    if (stop()) break
    if (examined++ >= limits.files) { truncated.add('文件数上限'); break }
    try {
      const checked = await regularFile(root, file)
      if (!checked) continue
      evidence.add(file)
      const segments = file.split('/')
      for (let i = 1; i < segments.length; i++) {
        const parent = segments.slice(0, i).join('/')
        directories.add(parent)
        evidence.add(parent)
      }
      const module = segments.length > 1 ? segments[0] : '.'
      profile.modules[module] = (profile.modules[module] ?? 0) + 1
      profile.scanned++
      if (/(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\./i.test(file)) profile.tests[module] = (profile.tests[module] ?? 0) + 1
      if (!code.test(file) && !/(?:^|\/)(?:package\.json|pnpm-workspace\.yaml|pom\.xml|pyproject\.toml|Cargo\.toml|go\.mod|Makefile|[^/]+\.(?:slnx?|csproj|fsproj|vbproj))$/.test(file)) continue
      if (bytes + checked.stat.size > limits.bytes) { truncated.add('读取字节上限'); continue }
      bytes += checked.stat.size
      const source = await readFile(checked.file, 'utf8')
      if (source.includes('\0')) continue
      if (code.test(file)) {
        const ext = path.extname(file)
        profile.languages[ext] = (profile.languages[ext] ?? 0) + 1
        profile.loc += source ? source.split(/\r?\n/).length - Number(source.endsWith('\n')) : 0
        for (const match of source.matchAll(/(?:from\s*|require\(\s*|import\s*\(?\s*)['"](\.\.?\/[^'"\r\n]+)['"]/g)) {
          const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1])).split('/')[0]
          if (target !== module && target !== '..' && imports.size < 80) imports.add(module + ' → ' + target)
        }
      } else {
        stamps.set(file, source)
        if (profile.workspace.length < 60) profile.workspace.push(file)
        if (path.posix.basename(file) !== 'package.json') {
          const recipes = { Makefile: ['make', /^(?:test|check):/m], 'Cargo.toml': ['cargo', /^\[package\]/m], 'go.mod': ['go', /^module\s/m],
            'pom.xml': ['mvn', /<project\b/], 'pyproject.toml': ['python', /^\[tool\.pytest(?:\.[^\]]+)?\]/m] }
          const filename = path.posix.basename(file)
          const recipe = Object.hasOwn(recipes, filename) ? recipes[filename] : null
          const cwd = path.posix.dirname(file)
          if (/\.(?:slnx?|csproj|fsproj|vbproj)$/.test(filename) && file.split('/').every(part => safeToken.test(part))) {
            for (const script of ['build', 'test']) {
              if (profile.scripts.length >= 120) { truncated.add('脚本摘要上限'); break }
              profile.scripts.push({ id: file + '#' + script, cwd, runner: 'dotnet', script, source: file, command: 'dotnet ' + script + ' ' + file })
            }
          }
          if (recipe?.[1].test(source) && (cwd === '.' || cwd.split('/').every(part => safeToken.test(part))) && profile.scripts.length < 120) {
            const runner = recipe[0]
            const atRoot = cwd === '.'
            const commands = {
              make: 'make ' + (atRoot ? '' : '-C ' + cwd + ' ') + (/^test:/m.test(source) ? 'test' : 'check'),
              cargo: 'cargo test --manifest-path ' + file,
              go: 'go ' + (atRoot ? '' : '-C ' + cwd + ' ') + 'test ./...',
              mvn: 'mvn -f ' + file + ' test',
              python: 'python -m pytest -c ' + file + ' ' + cwd
            }
            profile.scripts.push({ id: file + '#test', cwd, runner, script: 'test', source: file, command: commands[runner] })
          }
          continue
        }
        const pkg = JSON.parse(source)
        const cwd = path.posix.dirname(file)
        const manager = /^(npm|pnpm|yarn)(?:@|$)/.exec(pkg.packageManager ?? '')?.[1]
        const runner = manager ?? (files.includes('pnpm-lock.yaml') || files.includes('pnpm-workspace.yaml') ? 'pnpm' : files.includes('yarn.lock') ? 'yarn' : 'npm')
        for (const [script, body] of Object.entries(pkg.scripts ?? {})) {
          if (!script.split(':').every(part => safeToken.test(part)) || typeof body !== 'string' || !body.trim() || !/^(?:test|lint|typecheck|check|build|verify)(?::|$)/.test(script)) continue
          if (profile.scripts.length >= 120) { truncated.add('脚本摘要上限'); break }
          if (cwd !== '.' && !cwd.split('/').every(part => safeToken.test(part))) continue
          const prefix = cwd === '.' ? runner : runner === 'npm' ? 'npm --prefix ' + cwd : runner === 'pnpm' ? 'pnpm --dir ' + cwd : 'yarn --cwd ' + cwd
          profile.scripts.push({ id: file + '#' + script, cwd, runner, script, source: file, command: prefix + ' run ' + script })
        }
      }
    } catch (error) {
      log.debug('跳过无法读取或解析的文件 %s：%s', file, error.message)
    }
  }
  profile.modules = Object.fromEntries(Object.entries(profile.modules).sort((a,b) => b[1]-a[1]).slice(0,60))
  profile.imports = [...imports]
  profile.evidence = [...evidence].slice(0,180)
  profile.truncated = [...truncated]
  return { root, profile, evidence, directories, stamps }
}

/** 比对校验时引用的验证脚本来源。
 * @param scan 先前的扫描记录。
 * @param sources 方案使用的脚本来源清单。
 * @param log 宿主日志。
 */
export async function currentScripts(scan, sources, log) {
  for (const source of sources) {
    try {
      const checked = await regularFile(scan.root, source)
      if (!checked || await readFile(checked.file, 'utf8') !== scan.stamps.get(source)) return false
    } catch (error) {
      log.warn('核对脚本来源失败 %s：%s', source, error.message)
      return false
    }
  }
  return true
}

/** 返回首个不可用的任务路径，防止通过链接跨出扫描范围。
 * @param scan 先前扫描的工作区。
 * @param paths 要写入的工作区相对路径。
 * @param log 宿主日志。
 */
export async function invalidPath(scan, paths, log) {
  for (const relative of paths) {
    if (!safePath(relative)) return relative
    let file = scan.root
    const parts = relative.replace(/\/$/, '').split('/')
    for (const [index, segment] of parts.entries()) {
      file = path.join(file, segment)
      try {
        const stat = await lstat(file)
        if ((index < parts.length - 1 || relative.endsWith('/')) && !stat.isDirectory()) return relative
        if (stat.isSymbolicLink() || path.relative(file, await realpath(file)) !== '') return relative
      } catch (error) {
        if (error.code === 'ENOENT') break
        if (error.code === 'ENOTDIR') return relative
        log.warn('核对任务路径失败 %s：%s', relative, error.message)
        return relative
      }
    }
  }
  return undefined
}
