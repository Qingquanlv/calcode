import { t } from '../../shared/i18n'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { buildTagSharedWorktreeNames, sanitizeWorktreeSlug } from '../../shared/calendar-events'
import { normalizePathForCompare } from '../../shared/platform'
import type {
  GitBranchListResult,
  ProjectRemoteInfo,
  RepositoryProvider,
  SubtaskPrCiStatus,
  SubtaskPrState
} from '../../shared/types'
import { buildCliEnv, buildSpawnInvocation, resolveExecutable } from './cli-runtime'
import type { GhExecFn } from './github-trigger-source'
import { redactSecrets } from './secret-redaction'

const DEFAULT_WORKTREES_ROOT = join(homedir(), '.calcode', 'worktrees')

function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 15_000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const gitConfigArgs =
      process.platform === 'win32'
        ? ['-c', 'core.quotepath=false', '-c', 'core.longpaths=true']
        : ['-c', 'core.quotepath=false']
    const gitBin = process.platform === 'win32' ? resolveExecutable('git') ?? 'git' : 'git'
    const invocation = buildSpawnInvocation(gitBin, [...gitConfigArgs, '-C', cwd, ...args])
    execFile(
      invocation.command,
      invocation.args,
      {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        env: buildCliEnv({ GIT_TERMINAL_PROMPT: '0' })
      },
      (err, stdout, stderr) => {
        resolvePromise({
          ok: !err,
          stdout: (stdout ?? '').toString(),
          stderr: (stderr ?? '').toString()
        })
      }
    )
  })
}

/** Checks whether a local directory is inside a Git working tree. */
export async function isGitRepository(dirPath: string): Promise<boolean> {
  if (!dirPath || !existsSync(dirPath)) return false
  const res = await runGit(dirPath, ['rev-parse', '--is-inside-work-tree'], 4_000)
  return res.ok && res.stdout.trim() === 'true'
}

/** Parses standard GitHub/GitLab SSH or HTTPS remote URLs into a provider + repository descriptor. */
export function parseGitRemoteUrl(rawUrl: string): ProjectRemoteInfo | null {
  const remoteUrl = rawUrl.trim()
  if (!remoteUrl) return null

  let hostRaw = ''
  let pathRaw = ''

  const scpMatch = /^(?:[^@\s/]+@)?([A-Za-z0-9.-]+):([^/\s].*)$/.exec(remoteUrl)
  if (scpMatch && !remoteUrl.includes('://')) {
    hostRaw = scpMatch[1]
    pathRaw = scpMatch[2]
  } else {
    try {
      const parsed = new URL(remoteUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:' && parsed.protocol !== 'git:') {
        return null
      }
      hostRaw = parsed.host
      pathRaw = parsed.pathname.replace(/^\/+/, '')
    } catch {
      return null
    }
  }

  const hostLower = hostRaw.toLowerCase()
  const cleanPath = pathRaw.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
  const segments = cleanPath.split('/').filter(Boolean)
  if (segments.length < 2) return null

  if (hostLower === 'github.com' || hostLower.endsWith('.github.com')) {
    if (segments.length !== 2) return null
    return {
      provider: 'github',
      repo: `${segments[0]}/${segments[1]}`,
      remoteUrl
    }
  }

  if (hostLower.includes('gitlab')) {
    return {
      provider: 'gitlab',
      host: hostLower,
      repo: segments.join('/'),
      remoteUrl
    }
  }

  return null
}

/** Reads `git remote get-url origin` for a local Git directory and parses GitHub/GitLab metadata. */
export async function resolveProjectRemoteSource(dirPath: string): Promise<ProjectRemoteInfo | null> {
  if (!dirPath || !existsSync(dirPath)) return null
  const res = await runGit(dirPath, ['remote', 'get-url', 'origin'], 4_000)
  if (!res.ok) return null
  return parseGitRemoteUrl(res.stdout)
}

/** Lists local and remote Git branches and identifies the recommended default base branch. */
export async function listGitBranches(repoPath: string): Promise<GitBranchListResult> {
  const isGitRepo = await isGitRepository(repoPath)
  if (!isGitRepo) {
    return { isGitRepo: false, defaultBranch: null, branches: [] }
  }

  const [headRes, originHeadRes, localRes, remoteRes] = await Promise.all([
    runGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 4_000),
    runGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], 4_000),
    runGit(repoPath, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads'], 6_000),
    runGit(repoPath, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/remotes'], 6_000)
  ])

  const currentHead = headRes.ok ? headRes.stdout.trim() : ''
  const originHeadRaw = originHeadRes.ok ? originHeadRes.stdout.trim() : ''
  const originDefault = originHeadRaw.startsWith('origin/')
    ? originHeadRaw.slice('origin/'.length)
    : originHeadRaw

  const localBranches = localRes.ok
    ? localRes.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    : []

  const remoteBranches = remoteRes.ok
    ? remoteRes.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && !s.endsWith('/HEAD') && s !== 'origin')
    : []

  const localSet = new Set(localBranches)
  const defaultBranch =
    (originDefault && localSet.has(originDefault) ? originDefault : null) ||
    (currentHead && localSet.has(currentHead) ? currentHead : null) ||
    (localSet.has('main') ? 'main' : null) ||
    (localSet.has('master') ? 'master' : null) ||
    localBranches[0] ||
    remoteBranches[0] ||
    null

  const ordered: string[] = []
  const seen = new Set<string>()
  const push = (branch: string | null | undefined) => {
    if (!branch || seen.has(branch)) return
    seen.add(branch)
    ordered.push(branch)
  }

  push(defaultBranch)
  push(currentHead)
  for (const b of localBranches) push(b)
  for (const b of remoteBranches) push(b)

  return {
    isGitRepo: true,
    defaultBranch,
    branches: ordered
  }
}

/** Converts arbitrary project/task text into a safe ASCII slug for folder and branch names. */
function sanitizeSlug(raw: string, fallback: string, maxLen = 32): string {
  return sanitizeWorktreeSlug(raw, fallback, maxLen)
}

function formatCompactStamp(now: number): string {
  const d = new Date(now)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
}

export interface CreateWorktreeInput {
  repoPath: string
  projectName?: string
  taskTitle: string
  baseBranch: string
  workerId?: string | null
  worktreesRoot?: string
  now?: number
  previous?: CreateWorktreeResult
  /** When set, derives a deterministic tag-shared worktree/branch (`tag-<slug>-<tagIdShort>`) and reuses it if present. */
  sharedTag?: {
    tagId: string
    tagName?: string | null
  }
  onPlanned?: (plan: CreateWorktreeResult) => void
}

export interface CreateWorktreeResult {
  worktreePath: string
  branchName: string
}

function safeRealpath(targetPath: string): string {
  const resolved = resolve(targetPath)
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(resolved) : realpathSync(resolved)
  } catch {
    return resolved
  }
}

async function verifyWorktree(repoPath: string, plan: CreateWorktreeResult): Promise<void> {
  const { worktreePath, branchName } = plan
  const commonDir = ['rev-parse', '--path-format=absolute', '--git-common-dir']
  const [repo, checkout, head, registered] = await Promise.all([
    runGit(repoPath, commonDir),
    runGit(worktreePath, commonDir),
    runGit(worktreePath, ['symbolic-ref', 'HEAD']),
    runGit(repoPath, ['worktree', 'list', '--porcelain', '-z'])
  ])
  const path = normalizePathForCompare(safeRealpath(worktreePath))
  const branch = `refs/heads/${branchName}`
  const matches = registered.stdout.split('\0\0').some((record) => {
    const fields = record.split('\0')
    const wtField = fields.find((f) => f.startsWith('worktree '))
    if (!wtField) return false
    const registeredPath = normalizePathForCompare(safeRealpath(wtField.slice('worktree '.length)))
    return registeredPath === path && fields.includes(`branch ${branch}`)
  })
  if (
    !repo.ok || !checkout.ok || !head.ok || !registered.ok || !matches ||
    normalizePathForCompare(safeRealpath(repo.stdout.trim())) !==
      normalizePathForCompare(safeRealpath(checkout.stdout.trim())) ||
    head.stdout.trim() !== branch
  ) {
    throw new Error(t('原 Worktree 的仓库、路径或分支不匹配，请先检查已有工作目录'))
  }
}

const repoGitLocks = new Map<string, Promise<void>>()

function repoLockKey(repoPath: string): string {
  return normalizePathForCompare(safeRealpath(repoPath))
}

/**
 * Serializes mutating git operations (fetch / worktree add / worktree remove / branch delete)
 * targeting the same parent repository so parallel subtasks on one repo never collide on `.git` locks.
 */
async function withRepoGitLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const key = repoLockKey(repoPath)
  const prev = repoGitLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolveLock) => {
    release = resolveLock
  })
  const tail = prev.then(() => next)
  repoGitLocks.set(key, tail)
  try {
    await prev
    return await fn()
  } finally {
    release()
    if (repoGitLocks.get(key) === tail) {
      repoGitLocks.delete(key)
    }
  }
}

/**
 * Creates an isolated Git worktree checked out on a fresh branch based on `baseBranch`,
 * stored centrally under `~/.calcode/worktrees/<project>/<branch>`.
 */
export async function createGitWorktree(input: CreateWorktreeInput): Promise<CreateWorktreeResult> {
  const { repoPath, taskTitle, baseBranch, previous, sharedTag } = input
  if (!repoPath || !existsSync(repoPath)) {
    throw new Error(t('项目目录不存在，请核对项目路径'))
  }
  if (!(await isGitRepository(repoPath))) {
    throw new Error(t('项目目录不是 Git 仓库，无法创建 Worktree'))
  }
  const cleanBase = baseBranch.trim()
  if (!cleanBase || cleanBase.startsWith('-')) {
    throw new Error(t('创建 Worktree 必须指定源分支'))
  }

  return withRepoGitLock(repoPath, async () => {
    // Respect worktrees recorded before the CalCode rename, without allowing
    // persisted paths to select an arbitrary directory or branch.
    const legacy = previous?.branchName.startsWith('asg/')
    const defaultRoot = legacy ? join(homedir(), '.ai-session-gantt', 'worktrees') : DEFAULT_WORKTREES_ROOT
    const root = resolve(input.worktreesRoot ?? defaultRoot)
    const effectiveProjectName = input.projectName || basename(repoPath)
    const projectSlug = sanitizeSlug(effectiveProjectName, 'project', 40)
    const projectWorktreeDir = join(root, projectSlug)
    const taskSlug = sanitizeSlug(taskTitle, 'task', 28)
    const sharedNames =
      !previous && sharedTag?.tagId?.trim()
        ? buildTagSharedWorktreeNames({
            tagId: sharedTag.tagId,
            tagName: sharedTag.tagName,
            projectName: effectiveProjectName
          })
        : null
    const branchLeaf = previous
      ? basename(previous.worktreePath)
      : sharedNames
        ? sharedNames.branchLeaf
        : `${taskSlug}-${formatCompactStamp(input.now ?? Date.now())}-${randomBytes(2).toString('hex')}`
    const branchName = sharedNames ? sharedNames.branchName : `${legacy ? 'asg' : 'calcode'}/${branchLeaf}`
    const worktreePath = join(projectWorktreeDir, branchLeaf)
    if (previous && (
      normalizePathForCompare(worktreePath) !== normalizePathForCompare(previous.worktreePath) ||
      branchName !== previous.branchName ||
      !/^[a-z0-9][a-z0-9._-]*$/.test(branchLeaf)
    )) {
      throw new Error(t('原 Worktree 路径或分支不符合项目配置，请先检查'))
    }
    const parents = [root, projectWorktreeDir]
    if (!input.worktreesRoot) parents.unshift(dirname(root))
    for (const parent of parents) {
      if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(t('Worktree 目录不能是符号链接'))
      }
    }
    const isReusableTarget = Boolean(previous || sharedTag?.tagId?.trim())
    const existing = lstatSync(worktreePath, { throwIfNoEntry: false })
    if (existing) {
      if (
        !isReusableTarget || !existing.isDirectory() ||
        !lstatSync(join(worktreePath, '.git'), { throwIfNoEntry: false })?.isFile()
      ) {
        throw new Error(t('Worktree 路径已占用，请先检查已有工作目录'))
      }
      const plan: CreateWorktreeResult = { worktreePath, branchName }
      await verifyWorktree(repoPath, plan)
      if (!previous) input.onPlanned?.(plan)
      return plan
    }

    mkdirSync(projectWorktreeDir, { recursive: true })
    if (isReusableTarget) {
      // Check existing local branch & registered worktrees without ever force-pruning.
      const [refs, trees] = await Promise.all([
        runGit(repoPath, ['branch', '--list', branchName]),
        runGit(repoPath, ['worktree', 'list', '--porcelain', '-z'])
      ])
      if (!refs.ok || !trees.ok) {
        throw new Error(t('原 Worktree 的分支或路径仍在使用，请先检查 Git 工作树'))
      }
      const targetRealPath = normalizePathForCompare(join(safeRealpath(projectWorktreeDir), branchLeaf))
      const records = trees.stdout.split('\0\0')
      const registeredAtPath = records.some((record) => {
        const wtField = record.split('\0').find((entry) => entry.startsWith('worktree '))
        return Boolean(
          wtField &&
            normalizePathForCompare(safeRealpath(wtField.slice('worktree '.length))) === targetRealPath
        )
      })
      const branchRef = `refs/heads/${branchName}`
      const branchRegisteredElsewhere = records.some((record) =>
        record.split('\0').includes(`branch ${branchRef}`)
      )
      const branchExistsLocally = Boolean(refs.stdout.trim())

      if (!sharedTag?.tagId?.trim()) {
        // Isolated previous checkout: never remount or create over existing branch/registration.
        if (branchExistsLocally || registeredAtPath) {
          throw new Error(t('原 Worktree 的分支或路径仍在使用，请先检查 Git 工作树'))
        }
      } else {
        if (registeredAtPath || branchRegisteredElsewhere) {
          throw new Error(t('标签共用 Worktree 的分支或路径已在其他位置使用，请先检查 Git 工作树'))
        }
        if (branchExistsLocally) {
          // Directory was removed previously while branch commits remain: remount the branch cleanly.
          input.onPlanned?.({ worktreePath, branchName })
          const mountRes = await runGit(
            repoPath,
            ['worktree', 'add', '--', worktreePath, branchName],
            30_000
          )
          if (!mountRes.ok) {
            throw new Error(t('创建 Git Worktree 失败，请核对源分支、目录和仓库权限'))
          }
          return { worktreePath, branchName }
        }
      }
    }
    input.onPlanned?.({ worktreePath, branchName })
    // Best-effort fetch so newly pushed remote commits (e.g. CI failures on origin/main) are present.
    let startPoint = cleanBase
    const bareBase = cleanBase.replace(/^origin\//, '')
    const fetchRes = await runGit(repoPath, ['fetch', '--quiet', 'origin', bareBase], 12_000)
    if (fetchRes.ok) {
      const remoteRef = `origin/${bareBase}`
      const checkRemote = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', remoteRef], 4_000)
      if (checkRemote.ok) startPoint = remoteRef
    }
    const addRes = await runGit(
      repoPath,
      ['worktree', 'add', '-b', branchName, '--', worktreePath, startPoint],
      30_000
    )
    if (!addRes.ok) {
      if (!previous) {
        // Best-effort non-force cleanup if git created the branch ref before failing checkout.
        const trees = await runGit(repoPath, ['worktree', 'list', '--porcelain', '-z'], 5_000)
        const registered = trees.ok && trees.stdout.split('\0').includes(`branch refs/heads/${branchName}`)
        if (!registered) {
          await runGit(repoPath, ['branch', '-d', '--', branchName], 5_000)
        }
      }
      throw new Error(t('创建 Git Worktree 失败，请核对源分支、目录和仓库权限'))
    }

    return { worktreePath, branchName }
  })
}

const gitCommitCountCache = new Map<string, { fetchedAt: number; count: number }>()
const GIT_COMMIT_CACHE_TTL_MS = 5 * 60_000
const GIT_COMMIT_CACHE_MAX = 500

/** Both dashboard endpoints are inclusive. Git timestamps have whole-second precision. */
export async function countGitCommitsInRange(repoPath: string, startAt: number, endAt: number): Promise<number | null> {
  if (!repoPath || !existsSync(repoPath)) return null
  const since = Math.max(0, Math.ceil(startAt / 1000))
  const until = Math.floor(endAt / 1000)
  const cacheKey = `${repoPath}::${since}::${until}`
  const cached = gitCommitCountCache.get(cacheKey)
  if (cached && Date.now() - cached.fetchedAt < GIT_COMMIT_CACHE_TTL_MS) {
    return cached.count
  }
  if (!(await isGitRepository(repoPath))) {
    return null
  }
  if (until < since) return 0
  const res = await runGit(repoPath, [
    'rev-list', '--count', `--since=@${since} +0000`, `--until=@${until} +0000`, 'HEAD'
  ], 5_000)
  if (!res.ok) return null
  const count = Number.parseInt(res.stdout.trim(), 10)
  if (!Number.isFinite(count)) return null
  if (gitCommitCountCache.size >= GIT_COMMIT_CACHE_MAX) {
    const oldestKey = gitCommitCountCache.keys().next().value
    if (oldestKey !== undefined) gitCommitCountCache.delete(oldestKey)
  }
  gitCommitCountCache.set(cacheKey, { fetchedAt: Date.now(), count })
  return count
}

export interface WorktreeSummary {
  exists: boolean
  branch: string | null
  headSha: string | null
  dirtyFiles: number
  aheadCount: number
  behindCount: number
}

export function isNodeModulesPath(relPath: string): boolean {
  const clean = relPath.replace(/\\/g, '/').replace(/\/+$/, '')
  return clean === 'node_modules' || clean.endsWith('/node_modules')
}

export function buildShellCommandInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform,
  comspec?: string
): { file: string; args: string[] } {
  if (platform === 'win32') {
    return {
      file: comspec || process.env.COMSPEC || 'cmd.exe',
      args: ['/d', '/s', '/c', command]
    }
  }
  return {
    file: '/bin/sh',
    args: ['-lc', command]
  }
}

function isUntrackedNodeModulesSymlink(worktreePath: string, rawLine: string): boolean {
  if (!rawLine.startsWith('?? ')) return false
  let rel = rawLine.slice(3).trim()
  if (rel.startsWith('"') && rel.endsWith('"')) {
    rel = rel.slice(1, -1)
  }
  if (!isNodeModulesPath(rel)) return false
  try {
    return lstatSync(join(worktreePath, rel.replace(/\/+$/, ''))).isSymbolicLink()
  } catch {
    return false
  }
}

async function unstageNodeModulesSymlinks(worktreePath: string): Promise<void> {
  const diffRes = await runGit(worktreePath, ['diff', '--cached', '--raw', '-z'], 8_000)
  if (!diffRes.ok || !diffRes.stdout) return
  const parts = diffRes.stdout.split('\0')
  const pathsToUnstage: string[] = []
  for (let i = 0; i < parts.length; ) {
    const header = parts[i++]
    if (!header || !header.startsWith(':')) continue
    const tokens = header.slice(1).trim().split(/\s+/)
    const newMode = tokens[1]
    const status = tokens[4] ?? ''
    const firstPath = parts[i++] ?? ''
    const path = status.startsWith('R') || status.startsWith('C') ? (parts[i++] ?? '') : firstPath
    if (newMode === '120000' && isNodeModulesPath(path)) {
      pathsToUnstage.push(path)
    }
  }
  if (pathsToUnstage.length > 0) {
    await runGit(worktreePath, ['reset', '-q', 'HEAD', '--', ...pathsToUnstage], 8_000)
  }
}

/** Inspects a worktree directory with 0-token read-only git commands. */
export async function getWorktreeSummary(
  worktreePath: string,
  baseBranch?: string | null
): Promise<WorktreeSummary> {
  if (!worktreePath || !existsSync(worktreePath)) {
    return { exists: false, branch: null, headSha: null, dirtyFiles: 0, aheadCount: 0, behindCount: 0 }
  }
  const [branchRes, headRes, statusRes] = await Promise.all([
    runGit(worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 5_000),
    runGit(worktreePath, ['rev-parse', 'HEAD'], 5_000),
    runGit(worktreePath, ['status', '--porcelain'], 6_000)
  ])
  const branch = branchRes.ok ? branchRes.stdout.trim() || null : null
  const headSha = headRes.ok ? headRes.stdout.trim() || null : null
  const dirtyFiles = statusRes.ok
    ? statusRes.stdout
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0 && !isUntrackedNodeModulesSymlink(worktreePath, l))
        .length
    : 0

  let aheadCount = 0
  let behindCount = 0
  const cleanBase = baseBranch?.trim()
  if (cleanBase && !cleanBase.startsWith('-') && headSha) {
    let compareRef = cleanBase
    if (!cleanBase.includes('/')) {
      const remoteRef = `origin/${cleanBase}`
      const [localCheck, remoteCheck] = await Promise.all([
        runGit(worktreePath, ['rev-parse', '--verify', '--quiet', cleanBase], 4_000),
        runGit(worktreePath, ['rev-parse', '--verify', '--quiet', remoteRef], 4_000)
      ])
      if (remoteCheck.ok) {
        if (!localCheck.ok) {
          compareRef = remoteRef
        } else if (localCheck.stdout.trim() !== remoteCheck.stdout.trim()) {
          // createGitWorktree branches from origin/<base> when fetched; if local <base>
          // is a strict ancestor of origin/<base>, compare against origin/<base> so
          // already-merged upstream commits are never miscounted as worker commits.
          const isStaleLocal = await runGit(
            worktreePath,
            ['merge-base', '--is-ancestor', cleanBase, remoteRef],
            4_000
          )
          if (isStaleLocal.ok) compareRef = remoteRef
        }
      }
    }
    const revRes = await runGit(worktreePath, ['rev-list', '--left-right', '--count', `${compareRef}...HEAD`], 5_000)
    if (revRes.ok) {
      const parts = revRes.stdout.trim().split(/\s+/)
      behindCount = Number.parseInt(parts[0] ?? '0', 10) || 0
      aheadCount = Number.parseInt(parts[1] ?? '0', 10) || 0
    }
  }
  return { exists: true, branch, headSha, dirtyFiles, aheadCount, behindCount }
}

/** Safely removes an isolated CalCode worktree and optionally deletes its merged `calcode/*` branch. */
export async function removeGitWorktree(input: {
  repoPath: string
  worktreePath: string
  branchName?: string | null
  force?: boolean
  deleteBranch?: boolean
  forceDeleteBranch?: boolean
}): Promise<{ ok: boolean; branchDeleted: boolean; error?: string }> {
  const { repoPath, worktreePath, branchName, force = false, deleteBranch = true } = input
  if (!repoPath || !worktreePath) {
    return { ok: false, branchDeleted: false, error: t('缺少仓库路径或 Worktree 路径') }
  }
  const resolvedRepo = resolve(repoPath)
  const resolvedWt = resolve(worktreePath)
  if (normalizePathForCompare(resolvedRepo) === normalizePathForCompare(resolvedWt)) {
    return { ok: false, branchDeleted: false, error: t('不能清理主仓库根目录') }
  }
  return withRepoGitLock(resolvedRepo, async () => {
    if (existsSync(resolvedWt)) {
      // Older branches whose `.gitignore` only lists `node_modules/` treat a `prepare_command` symlink
      // (`node_modules -> ...`) as untracked, causing non-force `git worktree remove` to reject an otherwise
      // clean worktree. Safely remove an untracked `node_modules` symlink/junction before invoking git.
      const nmPath = join(resolvedWt, 'node_modules')
      try {
        if (lstatSync(nmPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
          const trackedRes = await runGit(resolvedWt, ['ls-files', '--error-unmatch', '--', 'node_modules'], 5_000)
          if (!trackedRes.ok) {
            try {
              unlinkSync(nmPath)
            } catch {
              // On Windows, NTFS directory junctions require rmSync/rmdir rather than unlinkSync.
              rmSync(nmPath, { recursive: true, force: true })
            }
          }
        }
      } catch {
        // Ignore best-effort symlink cleanup errors
      }
      const args = ['worktree', 'remove', ...(force ? ['--force'] : []), '--', resolvedWt]
      let rmRes = await runGit(resolvedRepo, args, 20_000)
      if (!rmRes.ok && process.platform === 'win32') {
        // Windows Explorer / antivirus / recently exited agent processes can briefly lock files.
        for (let attempt = 1; attempt <= 2 && !rmRes.ok; attempt += 1) {
          await new Promise((r) => setTimeout(r, 250 * attempt))
          rmRes = await runGit(resolvedRepo, args, 20_000)
        }
      }
      if (!rmRes.ok) {
        return { ok: false, branchDeleted: false, error: t('清理 Git Worktree 失败，请检查是否有未提交改动或文件占用') }
      }
    }
    await runGit(resolvedRepo, ['worktree', 'prune'], 10_000)

    let branchDeleted = false
    const cleanBranch = branchName?.trim()
    if (deleteBranch && cleanBranch && (cleanBranch.startsWith('calcode/') || cleanBranch.startsWith('asg/'))) {
      let delRes = await runGit(resolvedRepo, ['branch', force ? '-D' : '-d', '--', cleanBranch], 10_000)
      // Squash-merged or rebase-merged PRs do not share ancestry with local base, so `-d` fails even after merge.
      if (!delRes.ok && !force && input.forceDeleteBranch) {
        delRes = await runGit(resolvedRepo, ['branch', '-D', '--', cleanBranch], 10_000)
      }
      branchDeleted = delRes.ok
    }
    return { ok: true, branchDeleted }
  })
}

/** Fallback delivery operation: stages uncommitted edits (if any), commits, and pushes the branch to origin. */
export async function commitAndPushWorktree(input: {
  worktreePath: string
  branchName?: string | null
  message: string
}): Promise<{ ok: boolean; committed: boolean; pushed: boolean; branch: string | null; error?: string }> {
  const { worktreePath, message } = input
  if (!worktreePath || !existsSync(worktreePath)) {
    return { ok: false, committed: false, pushed: false, branch: null, error: t('Worktree 目录不存在') }
  }
  const summary = await getWorktreeSummary(worktreePath)
  const branch = input.branchName?.trim() || summary.branch
  if (!branch) {
    return { ok: false, committed: false, pushed: false, branch: null, error: t('无法确定当前 Git 分支') }
  }

  let committed = false
  if (summary.dirtyFiles > 0) {
    // Plain `git add -A` avoids Git's exit-1 error when negative pathspecs (`:!node_modules`)
    // match a path already ignored by `.gitignore`; `unstageNodeModulesSymlinks` removes any
    // symlinked `node_modules` that bypassed trailing-slash `.gitignore` rules.
    const addRes = await runGit(worktreePath, ['add', '-A'], 15_000)
    if (!addRes.ok) {
      return { ok: false, committed: false, pushed: false, branch, error: t('git add 执行失败') }
    }
    await unstageNodeModulesSymlinks(worktreePath)
    const stagedCheck = await runGit(worktreePath, ['diff', '--cached', '--quiet'], 8_000)
    if (!stagedCheck.ok) {
      const commitRes = await runGit(
        worktreePath,
        ['commit', '-m', message.trim() || 'chore: deliver task changes'],
        20_000
      )
      if (!commitRes.ok) {
        return {
          ok: false,
          committed: false,
          pushed: false,
          branch,
          error: t('git commit 执行失败，请检查工作区或 pre-commit 钩子')
        }
      }
      committed = true
    }
  }

  const pushRes = await runGit(worktreePath, ['push', '-u', 'origin', branch], 30_000)
  if (!pushRes.ok) {
    return { ok: false, committed, pushed: false, branch, error: t('git push 推送失败，请检查远端权限与网络') }
  }
  return { ok: true, committed, pushed: true, branch }
}

function isTransientRemoteCliError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /\b(?:EOF|ECONNRESET|ETIMEDOUT|EAI_AGAIN|502|503|504)\b|connection reset|TLS handshake|socket hang up|unexpected EOF/i.test(
    msg
  )
}

async function runReadOnlyCliWithRetry(
  run: GhExecFn,
  bin: string,
  args: string[],
  maxRetries = 2
): Promise<{ stdout: string; stderr: string }> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await run(bin, args)
    } catch (err) {
      lastErr = err
      if (attempt < maxRetries && isTransientRemoteCliError(err)) {
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)))
        continue
      }
      throw err
    }
  }
  throw lastErr
}

function defaultCliExec(file: string, args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const invocation = buildSpawnInvocation(file, args)
    execFile(
      invocation.command,
      invocation.args,
      {
        cwd: cwd && existsSync(cwd) ? cwd : undefined,
        timeout: 20_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        env: buildCliEnv({ GH_PROMPT_DISABLED: '1', GLAB_NO_PROMPT: '1' })
      },
      (err, stdout, stderr) => {
        if (err) {
          rejectPromise(err)
          return
        }
        resolvePromise({
          stdout: (stdout ?? '').toString(),
          stderr: (stderr ?? '').toString()
        })
      }
    )
  })
}

export interface RemotePrFact {
  found: boolean
  number: number | null
  url: string | null
  state: SubtaskPrState | null
  headSha: string | null
  ciStatus: SubtaskPrCiStatus | null
  failedChecks: string[]
}

function rollUpGithubCi(rollup: unknown): { ciStatus: SubtaskPrCiStatus | null; failedChecks: string[] } {
  if (!Array.isArray(rollup) || rollup.length === 0) {
    return { ciStatus: null, failedChecks: [] }
  }
  const failedChecks: string[] = []
  let hasPending = false
  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const name = String(rec.name ?? rec.context ?? 'check')
    const conclusion = String(rec.conclusion ?? '').toUpperCase()
    const status = String(rec.status ?? '').toUpperCase()
    const state = String(rec.state ?? '').toUpperCase()
    if (
      conclusion === 'FAILURE' ||
      conclusion === 'TIMED_OUT' ||
      conclusion === 'CANCELLED' ||
      conclusion === 'ACTION_REQUIRED' ||
      state === 'FAILURE' ||
      state === 'ERROR'
    ) {
      failedChecks.push(name)
    } else if (
      status === 'QUEUED' ||
      status === 'IN_PROGRESS' ||
      status === 'PENDING' ||
      state === 'PENDING'
    ) {
      hasPending = true
    }
  }
  if (failedChecks.length > 0) return { ciStatus: 'failing', failedChecks }
  if (hasPending) return { ciStatus: 'pending', failedChecks: [] }
  return { ciStatus: 'passing', failedChecks: [] }
}

/** 0-Token read-only inspection of remote PR/MR state and CI checks by branch or PR number. */
export async function inspectRemotePrByBranch(input: {
  provider: RepositoryProvider
  host?: string
  repo: string
  branchName?: string | null
  prNumber?: number | null
  ghCliPath?: string
  glabCliPath?: string
  execFn?: GhExecFn
}): Promise<RemotePrFact> {
  const empty: RemotePrFact = {
    found: false,
    number: null,
    url: null,
    state: null,
    headSha: null,
    ciStatus: null,
    failedChecks: []
  }

  if (input.provider === 'gitlab') {
    const bin = input.execFn
      ? (input.glabCliPath ?? '').trim() || 'glab'
      : resolveExecutable((input.glabCliPath ?? '').trim() || 'glab')
    if (!bin) return empty
    const run = input.execFn ?? ((f, a) => defaultCliExec(f, a))
    const host = (input.host ?? 'gitlab.com').trim() || 'gitlab.com'
    const [hostname] = host.split(':')
    const project = `projects/${encodeURIComponent(input.repo.trim())}`
    try {
      let mr: Record<string, unknown> | undefined
      if (input.prNumber) {
        const res = await runReadOnlyCliWithRetry(run, bin, ['api', '--hostname', hostname, '--method', 'GET', `${project}/merge_requests/${input.prNumber}`])
        mr = JSON.parse(res.stdout) as Record<string, unknown>
      } else if (input.branchName) {
        const res = await runReadOnlyCliWithRetry(run, bin, [
          'api',
          '--hostname',
          hostname,
          '--method',
          'GET',
          `${project}/merge_requests?source_branch=${encodeURIComponent(input.branchName)}&state=all&per_page=1`
        ])
        const list = JSON.parse(res.stdout) as Array<Record<string, unknown>>
        mr = Array.isArray(list) ? list[0] : undefined
      }
      if (!mr || typeof mr.iid !== 'number') return empty
      if (
        input.branchName &&
        typeof mr.source_branch === 'string' &&
        mr.source_branch.trim() &&
        mr.source_branch.trim() !== input.branchName.trim()
      ) {
        return empty
      }
      const rawState = String(mr.state ?? '').toLowerCase()
      const state: SubtaskPrState =
        rawState === 'merged' ? 'merged' : rawState === 'closed' ? 'closed' : 'open'
      const headPipeline = mr.head_pipeline as Record<string, unknown> | undefined
      const pipeStatus = String(headPipeline?.status ?? '').toLowerCase()
      const ciStatus: SubtaskPrCiStatus | null =
        pipeStatus === 'failed'
          ? 'failing'
          : pipeStatus === 'success'
            ? 'passing'
            : pipeStatus
              ? 'pending'
              : null
      const failedChecks = ciStatus === 'failing' ? [`pipeline #${headPipeline?.id ?? ''}`.trim()] : []
      return {
        found: true,
        number: mr.iid,
        url: typeof mr.web_url === 'string' ? mr.web_url : null,
        state,
        headSha: typeof mr.sha === 'string' ? mr.sha : typeof headPipeline?.sha === 'string' ? headPipeline.sha : null,
        ciStatus,
        failedChecks
      }
    } catch {
      return empty
    }
  }

  // GitHub via `gh`
  const bin = input.execFn
    ? (input.ghCliPath ?? '').trim() || 'gh'
    : resolveExecutable((input.ghCliPath ?? '').trim() || 'gh')
  if (!bin) return empty
  const run = input.execFn ?? ((f, a) => defaultCliExec(f, a))
  const fields = 'number,url,state,mergedAt,headRefName,headRefOid,statusCheckRollup'
  try {
    let pr: Record<string, unknown> | undefined
    if (input.prNumber) {
      const res = await runReadOnlyCliWithRetry(run, bin, ['pr', 'view', String(input.prNumber), '--repo', input.repo, '--json', fields])
      pr = JSON.parse(res.stdout) as Record<string, unknown>
    } else if (input.branchName) {
      const res = await runReadOnlyCliWithRetry(run, bin, [
        'pr',
        'list',
        '--repo',
        input.repo,
        '--head',
        input.branchName,
        '--state',
        'all',
        '--limit',
        '1',
        '--json',
        fields
      ])
      const list = JSON.parse(res.stdout) as Array<Record<string, unknown>>
      pr = Array.isArray(list) ? list[0] : undefined
    }
    if (!pr || typeof pr.number !== 'number') return empty
    if (
      input.branchName &&
      typeof pr.headRefName === 'string' &&
      pr.headRefName.trim() &&
      pr.headRefName.trim() !== input.branchName.trim()
    ) {
      return empty
    }
    const rawState = String(pr.state ?? '').toUpperCase()
    const state: SubtaskPrState =
      rawState === 'MERGED' || Boolean(pr.mergedAt)
        ? 'merged'
        : rawState === 'CLOSED'
          ? 'closed'
          : 'open'
    const { ciStatus, failedChecks } = rollUpGithubCi(pr.statusCheckRollup)
    return {
      found: true,
      number: pr.number,
      url: typeof pr.url === 'string' ? pr.url : null,
      state,
      headSha: typeof pr.headRefOid === 'string' ? pr.headRefOid : null,
      ciStatus,
      failedChecks
    }
  } catch {
    return empty
  }
}

function collectCliErrorOutput(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err ?? '')
  const rec = err as { stderr?: unknown; stdout?: unknown; message?: unknown }
  const parts: string[] = []
  if (typeof rec.stderr === 'string' && rec.stderr.trim()) parts.push(rec.stderr.trim())
  else if (Buffer.isBuffer(rec.stderr) && rec.stderr.length > 0) parts.push(rec.stderr.toString('utf8').trim())
  if (typeof rec.stdout === 'string' && rec.stdout.trim()) parts.push(rec.stdout.trim())
  else if (Buffer.isBuffer(rec.stdout) && rec.stdout.length > 0) parts.push(rec.stdout.toString('utf8').trim())
  if (typeof rec.message === 'string' && rec.message.trim()) parts.push(rec.message.trim())
  return parts.join('\n')
}

function formatRemoteCliError(err: unknown, fallback: string): string {
  if (!err || typeof err !== 'object') return fallback
  const rec = err as { stderr?: unknown; message?: unknown }
  const stderrText =
    typeof rec.stderr === 'string'
      ? rec.stderr.trim()
      : Buffer.isBuffer(rec.stderr)
        ? rec.stderr.toString('utf8').trim()
        : ''
  if (stderrText) return redactSecrets(stderrText)
  const rawMsg = typeof rec.message === 'string' ? rec.message.trim() : ''
  if (!rawMsg) return fallback
  // Node execFile prefixes errors with `Command failed: <full cli command with --body ...>\n<stderr>`.
  const stripped = rawMsg.replace(/^Command failed:[^\n]*(?:\n|$)/, '').trim()
  return redactSecrets(stripped || rawMsg)
}

function isExistingPrCliError(output: string): boolean {
  return /already exists/i.test(output)
}

/** Fallback delivery operation: creates a remote PR (GitHub) or MR (GitLab) for a pushed worktree branch. */
export async function createRemotePr(input: {
  provider: RepositoryProvider
  host?: string
  repo: string
  cwd: string
  branchName: string
  baseBranch: string
  title: string
  body: string
  ghCliPath?: string
  glabCliPath?: string
  execFn?: GhExecFn
}): Promise<{ ok: boolean; number: number | null; url: string | null; existed?: boolean; error?: string }> {
  const run = input.execFn ?? ((f, a) => defaultCliExec(f, a, input.cwd))
  if (input.provider === 'gitlab') {
    const bin = input.execFn
      ? (input.glabCliPath ?? '').trim() || 'glab'
      : resolveExecutable((input.glabCliPath ?? '').trim() || 'glab')
    if (!bin) {
      return {
        ok: false,
        number: null,
        url: null,
        error:
          process.platform === 'win32'
            ? t('未检测到 glab，请先安装 GitLab CLI（winget install GLab.GLab）')
            : t('未检测到 glab，请先安装 GitLab CLI（brew install glab）')
      }
    }
    try {
      const glabArgs = [
        'mr',
        'create',
        ...(input.repo.trim() ? ['--repo', input.repo.trim()] : []),
        '--source-branch',
        input.branchName,
        '--target-branch',
        input.baseBranch,
        '--title',
        input.title,
        '--description',
        input.body,
        '--yes'
      ]
      const hostClean = input.host?.trim()
      const res = input.execFn
        ? await input.execFn(bin, glabArgs)
        : await new Promise<{ stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
            const invocation = buildSpawnInvocation(bin, glabArgs)
            execFile(
              invocation.command,
              invocation.args,
              {
                cwd: input.cwd && existsSync(input.cwd) ? input.cwd : undefined,
                timeout: 20_000,
                maxBuffer: 2 * 1024 * 1024,
                windowsHide: true,
                windowsVerbatimArguments: invocation.windowsVerbatimArguments,
                env: buildCliEnv({
                  GLAB_NO_PROMPT: '1',
                  ...(hostClean ? { GITLAB_HOST: hostClean } : {})
                })
              },
              (err, stdout, stderr) => {
                if (err) return rejectPromise(err)
                resolvePromise({ stdout: (stdout ?? '').toString(), stderr: (stderr ?? '').toString() })
              }
            )
          })
      const urlMatch = /https?:\/\/\S+\/merge_requests\/(\d+)/.exec(res.stdout)
      return {
        ok: true,
        number: urlMatch ? Number(urlMatch[1]) : null,
        url: urlMatch ? urlMatch[0] : null
      }
    } catch (err) {
      const combined = collectCliErrorOutput(err)
      if (isExistingPrCliError(combined)) {
        const urlMatch = /https?:\/\/\S+\/merge_requests\/(\d+)/.exec(combined)
        if (urlMatch) {
          return { ok: true, number: Number(urlMatch[1]), url: urlMatch[0], existed: true }
        }
        const existing = await inspectRemotePrByBranch({
          provider: 'gitlab',
          host: input.host,
          repo: input.repo,
          branchName: input.branchName,
          glabCliPath: input.glabCliPath,
          execFn: input.execFn
        })
        if (existing.found && existing.number) {
          return { ok: true, number: existing.number, url: existing.url, existed: true }
        }
      }
      return {
        ok: false,
        number: null,
        url: null,
        error: formatRemoteCliError(err, t('创建 GitLab MR 失败'))
      }
    }
  }

  const bin = input.execFn
    ? (input.ghCliPath ?? '').trim() || 'gh'
    : resolveExecutable((input.ghCliPath ?? '').trim() || 'gh')
  if (!bin) return { ok: false, number: null, url: null, error: t('未检测到本机 gh CLI') }
  try {
    const res = await run(bin, [
      'pr',
      'create',
      '--repo',
      input.repo,
      '--head',
      input.branchName,
      '--base',
      input.baseBranch,
      '--title',
      input.title,
      '--body',
      input.body
    ])
    const urlMatch = /https?:\/\/\S+\/pull\/(\d+)/.exec(res.stdout)
    return {
      ok: true,
      number: urlMatch ? Number(urlMatch[1]) : null,
      url: urlMatch ? urlMatch[0] : null
    }
  } catch (err) {
    const combined = collectCliErrorOutput(err)
    if (isExistingPrCliError(combined)) {
      const urlMatch = /https?:\/\/\S+\/pull\/(\d+)/.exec(combined)
      if (urlMatch) {
        return { ok: true, number: Number(urlMatch[1]), url: urlMatch[0], existed: true }
      }
      const existing = await inspectRemotePrByBranch({
        provider: 'github',
        host: input.host,
        repo: input.repo,
        branchName: input.branchName,
        ghCliPath: input.ghCliPath,
        execFn: input.execFn
      })
      if (existing.found && existing.number) {
        return { ok: true, number: existing.number, url: existing.url, existed: true }
      }
    }
    return {
      ok: false,
      number: null,
      url: null,
      error: formatRemoteCliError(err, t('创建 GitHub PR 失败'))
    }
  }
}
