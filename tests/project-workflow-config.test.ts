import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  parseGitRemoteUrl,
  resolveProjectRemoteSource
} from '../src/main/services/project-git-service'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('project workflow schema and git remote parsing', () => {
  it('defaults manual and external listener configs to local_only and persists preRunPrompt + deliveryMode independently', () => {
    const db = new AppCacheDb(':memory:')
    const proj = db.upsertProjectByPath('/tmp/demo-calcode-proj')
    expect(proj.deliveryMode).toBe('local_only')
    expect(proj.preRunPrompt ?? null).toBeNull()

    const updated = db.updateProjectWorkflow(proj.id, {
      preRunPrompt: '  Follow AGENTS.md strictly.  ',
      deliveryMode: 'create_pr'
    })
    expect(updated).not.toBeNull()
    expect(updated?.preRunPrompt).toBe('Follow AGENTS.md strictly.')
    expect(updated?.deliveryMode).toBe('create_pr')

    // External listener stores its own preRunPrompt & deliveryMode without polluting manual config
    const binding = db.upsertGithubBinding({
      repo: 'acme/demo',
      projectId: proj.id,
      projectName: proj.name,
      projectPath: proj.rootPath,
      preRunPrompt: '  GitHub listener prompt  ',
      deliveryMode: 'push'
    })
    expect(binding.preRunPrompt).toBe('GitHub listener prompt')
    expect(binding.deliveryMode).toBe('push')
    expect(db.getProjectById(proj.id)?.deliveryMode).toBe('create_pr')
    expect(db.getProjectById(proj.id)?.preRunPrompt).toBe('Follow AGENTS.md strictly.')

    // Clearing fields back to empty trims to null
    const cleared = db.updateProjectWorkflow(proj.id, {
      preRunPrompt: '',
      deliveryMode: 'local_only'
    })
    expect(cleared?.preRunPrompt).toBeNull()
    expect(cleared?.deliveryMode).toBe('local_only')
    // External listener keeps its own config unchanged
    expect(db.getGithubBinding(binding.id)?.deliveryMode).toBe('push')
    expect(db.getGithubBinding(binding.id)?.preRunPrompt).toBe('GitHub listener prompt')

    db.close()
  })

  it('deletes a project cleanly and clears project_id on linked bindings', () => {
    const db = new AppCacheDb(':memory:')
    const proj = db.upsertProjectByPath('/tmp/demo-delete-proj')
    const binding = db.upsertGithubBinding({
      repo: 'acme/demo',
      projectId: proj.id,
      projectName: proj.name,
      projectPath: proj.rootPath,
      enabled: true,
      trustMode: 'observe'
    })
    expect(binding.projectId).toBe(proj.id)

    expect(db.deleteProject(proj.id)).toBe(true)
    expect(db.getProjectById(proj.id)).toBeNull()
    expect(db.deleteProject(proj.id)).toBe(false)

    const updatedBinding = db.listGithubBindings().find((b) => b.id === binding.id)
    expect(updatedBinding?.projectId).toBeNull()
    db.close()
  })

  it('lists primary and merged external trigger events linked to a subtask in chronological order', () => {
    const db = new AppCacheDb(':memory:')
    const binding = db.upsertGithubBinding({
      repo: 'acme/demo',
      enabled: true,
      trustMode: 'auto'
    })
    const primary = db.insertGithubTriggerEventIfNew({
      bindingId: binding.id,
      provider: 'github',
      repo: 'acme/demo',
      externalId: 'acme/demo:issue:42',
      threadId: 'acme/demo#42',
      kind: 'issue',
      senderLogin: 'alice',
      senderType: 'human',
      addressed: true,
      title: 'Login crashes on empty token',
      body: 'Stack trace:\nTypeError: Cannot read token',
      url: 'https://github.com/acme/demo/issues/42',
      labels: ['bug'],
      status: 'scheduled',
      eventAt: 1_000
    })
    db.updateGithubTriggerEvent(primary.event.id, {
      calendarEventIds: ['ev-42']
    })
    const merged = db.insertGithubTriggerEventIfNew({
      bindingId: binding.id,
      provider: 'github',
      repo: 'acme/demo',
      externalId: 'acme/demo:comment:99',
      threadId: 'acme/demo#42',
      kind: 'comment',
      senderLogin: 'bob',
      senderType: 'human',
      addressed: false,
      title: 'Login crashes on empty token',
      body: 'Also reproduces on macOS 15.',
      url: 'https://github.com/acme/demo/issues/42#issuecomment-99',
      labels: [],
      status: 'merged',
      eventAt: 2_000
    })
    db.updateGithubTriggerEvent(merged.event.id, { mergedIntoEventId: primary.event.id })

    const events = db.listTriggerEventsForSubtask('ev-42')
    expect(events.map((e) => e.id)).toEqual([primary.event.id, merged.event.id])
    expect(events[0]?.body).toContain('TypeError: Cannot read token')
    expect(events[1]?.body).toContain('Also reproduces on macOS 15.')

    db.close()
  })

  it('parses GitHub and GitLab SSH and HTTPS remote URLs', () => {
    expect(parseGitRemoteUrl('git@github.com:acme/calcode.git')).toEqual({
      provider: 'github',
      repo: 'acme/calcode',
      remoteUrl: 'git@github.com:acme/calcode.git'
    })
    expect(parseGitRemoteUrl('https://github.com/acme/calcode.git')).toEqual({
      provider: 'github',
      repo: 'acme/calcode',
      remoteUrl: 'https://github.com/acme/calcode.git'
    })
    expect(parseGitRemoteUrl('ssh://git@github.com/acme/calcode')).toEqual({
      provider: 'github',
      repo: 'acme/calcode',
      remoteUrl: 'ssh://git@github.com/acme/calcode'
    })
    expect(parseGitRemoteUrl('git@gitlab.com:group/sub/project.git')).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      repo: 'group/sub/project',
      remoteUrl: 'git@gitlab.com:group/sub/project.git'
    })
    expect(parseGitRemoteUrl('https://gitlab.example.com:8443/team/app.git')).toEqual({
      provider: 'gitlab',
      host: 'gitlab.example.com:8443',
      repo: 'team/app',
      remoteUrl: 'https://gitlab.example.com:8443/team/app.git'
    })
    expect(parseGitRemoteUrl('not-a-remote')).toBeNull()
  })

  it('resolves origin remote info from a local git repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-remote-'))
    tempDirs.push(dir)
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widget.git'], {
      cwd: dir,
      stdio: 'ignore'
    })

    const remote = await resolveProjectRemoteSource(dir)
    expect(remote).toEqual({
      provider: 'github',
      repo: 'acme/widget',
      remoteUrl: 'https://github.com/acme/widget.git'
    })
  })
})
