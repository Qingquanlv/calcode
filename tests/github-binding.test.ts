import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'

it('keeps the GitHub executable and settings on upgrade and saves an independent GitLab path', () => {
  const cache = new AppCacheDb(':memory:')
  try {
    cache.setSetting('settings_github_automation_v1', JSON.stringify({
      ghCliPath: '/bin/gh', dispatchPaused: true, rules: []
    }))
    expect(cache.getGithubAutomationConfig()).toMatchObject({
      ghCliPath: '/bin/gh', glabCliPath: 'glab', dispatchPaused: true, rules: []
    })
    cache.saveGithubAutomationConfig({ glabCliPath: ' /opt/bin/glab ' })
    expect(cache.saveGithubAutomationConfig({ pollIntervalSec: 45 })).toMatchObject({
      ghCliPath: '/bin/gh', glabCliPath: '/opt/bin/glab', dispatchPaused: true, rules: []
    })
    expect(cache.saveGithubAutomationConfig({ glabCliPath: '   ' }).glabCliPath).toBe('glab')
  } finally {
    cache.close()
  }
})

it('distinguishes GitHub, GitLab.com, and custom GitLab instances even with identical project paths', () => {
  const cache = new AppCacheDb(':memory:')
  try {
    const source = { repo: 'Team/App', provider: 'gitlab' as const }
    const github = cache.upsertGithubBinding({ repo: source.repo })
    const cloud = cache.upsertGithubBinding(source)
    const internal = cache.upsertGithubBinding({ ...source, host: 'Git.Example.test:8443' })
    const other = cache.upsertGithubBinding({ ...source, host: 'git.example.test:9443' })
    expect(github).toMatchObject({ provider: 'github', repo: source.repo })
    expect(cloud).toMatchObject({ provider: 'gitlab', host: 'gitlab.com', repo: source.repo })
    expect(internal).toMatchObject({ provider: 'gitlab', host: 'git.example.test:8443', repo: source.repo })
    expect(cache.upsertGithubBinding({ ...source, host: 'GITLAB.COM', repo: 'team/APP' }).id).toBe(cloud.id)
    expect(() => cache.upsertGithubBinding({ ...other, host: 'git.example.test:8443', repo: 'team/app' }))
      .toThrow(/已绑定/)
    expect(cache.getGithubBinding(other.id)).toEqual(other)
    expect(cache.listGithubBindings()).toHaveLength(4)
  } finally {
    cache.close()
  }
})

it('resets cursors when the provider or GitLab instance changes and preserves the original event source', () => {
  const cache = new AppCacheDb(':memory:')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const github = cache.upsertGithubBinding({ repo: 'Group/Project' })
    const poll = { lastPollAt: 2000, lastCiStateJson: '{"revision":1}', lastError: 'offline' }
    cache.updateGithubBindingPollState(github.id, poll)
    clock.mockReturnValue(3000)
    const gitlab = cache.upsertGithubBinding({ ...github, provider: 'gitlab' })
    expect(gitlab).toMatchObject({
      host: 'gitlab.com', baselineAt: 3000, lastPollAt: null, lastCiStateJson: null, lastError: null
    })
    const { event } = cache.insertGithubTriggerEventIfNew({
      ...gitlab, bindingId: gitlab.id, externalId: 'gitlab:gitlab.com/Group/Project:issue:4',
      threadId: 'gitlab:gitlab.com/Group/Project#4', kind: 'issue', title: 'Bug', body: '', url: '',
      senderLogin: 'alice', senderType: 'human', addressed: false, status: 'observing', eventAt: 3200
    })
    cache.updateGithubBindingPollState(gitlab.id, poll)
    clock.mockReturnValue(4000)
    const recased = cache.upsertGithubBinding({ ...gitlab, host: 'GITLAB.COM', repo: 'GROUP/project' })
    expect(recased).toMatchObject({ baselineAt: 3000, ...poll })
    const moved = cache.upsertGithubBinding({ ...recased, host: 'git.example.test' })
    expect(moved).toMatchObject({
      id: github.id, baselineAt: 4000, lastPollAt: null, lastCiStateJson: null, lastError: null
    })
    expect(cache.getGithubTriggerEvent(event.id)).toMatchObject({
      provider: 'gitlab', host: 'gitlab.com', repo: github.repo
    })
  } finally {
    clock.mockRestore()
    cache.close()
  }
})

it('retains the latest poll on case-only edits but starts a clean baseline when switching repositories', () => {
  const cache = new AppCacheDb(':memory:')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const original = cache.upsertGithubBinding({ repo: 'Org/Alpha', pollIntervalSec: 90 })
    const progress = {
      lastPollAt: 2000,
      lastCiStateJson: JSON.stringify({ branch: 'main', failures: ['lint'], revision: 1 }),
      lastError: 'Previous poll failed'
    }
    clock.mockReturnValue(2000)
    cache.updateGithubBindingPollState(original.id, progress)
    const { event } = cache.insertGithubTriggerEventIfNew({
      bindingId: original.id, repo: original.repo, externalId: 'Org/Alpha:issue:4', threadId: 'Org/Alpha#4',
      kind: 'issue', title: 'Existing request', body: '', url: '', labels: [],
      senderLogin: 'alice', senderType: 'human', addressed: false, status: 'observing', eventAt: 1500
    })

    // A stale editor can send the entire binding from before the last poll.
    clock.mockReturnValue(3000)
    const recased = cache.upsertGithubBinding({ ...original, repo: 'org/ALPHA' })
    expect(recased).toMatchObject({ id: original.id, baselineAt: 1000, ...progress })

    clock.mockReturnValue(4000)
    const moved = cache.upsertGithubBinding({ ...recased, repo: 'Org/Beta' })
    expect(moved).toMatchObject({
      id: original.id, repo: 'Org/Beta', createdAt: 1000, baselineAt: 4000, pollIntervalSec: 90,
      lastPollAt: null, lastCiStateJson: null, lastError: null
    })
    expect(cache.getGithubTriggerEvent(event.id)).toEqual(event)
  } finally {
    clock.mockRestore()
    cache.close()
  }
})

it('allows multiple independent named workflows on the same repository and updates project info across linked flows', () => {
  const cache = new AppCacheDb(':memory:')
  try {
    const proj = cache.upsertProjectByPath('/tmp/workspace/calcode', 'calcode')
    const issueFlow = cache.upsertGithubBinding({
      name: 'Issue 自动修复并提 PR',
      allowDuplicateRepo: true,
      provider: 'github',
      repo: 'acme/calcode',
      projectId: proj.id,
      listenIssues: true,
      listenPrs: false,
      listenComments: false,
      listenCi: false,
      deliveryMode: 'create_pr',
      preRunPrompt: 'Fix issue and add tests'
    })
    const prFlow = cache.upsertGithubBinding({
      name: 'PR 自动 Review 并合并',
      allowDuplicateRepo: true,
      provider: 'github',
      repo: 'acme/calcode',
      projectId: proj.id,
      listenIssues: false,
      listenPrs: true,
      listenComments: false,
      listenCi: false,
      deliveryMode: 'local_only',
      preRunPrompt: 'Review diff and squash merge if clean'
    })

    expect(issueFlow.id).not.toBe(prFlow.id)
    expect(cache.listGithubBindings()).toHaveLength(2)
    expect(issueFlow).toMatchObject({
      name: 'Issue 自动修复并提 PR',
      listenIssues: true,
      listenPrs: false,
      deliveryMode: 'create_pr'
    })
    expect(prFlow).toMatchObject({
      name: 'PR 自动 Review 并合并',
      listenIssues: false,
      listenPrs: true,
      deliveryMode: 'local_only'
    })

    // Editing one sibling workflow preserves the other workflow on the same repo
    const updatedPr = cache.upsertGithubBinding({
      ...prFlow,
      allowDuplicateRepo: true,
      preRunPrompt: 'Updated review instructions'
    })
    expect(updatedPr.id).toBe(prFlow.id)
    expect(updatedPr.preRunPrompt).toBe('Updated review instructions')
    expect(cache.getGithubBinding(issueFlow.id)?.preRunPrompt).toBe('Fix issue and add tests')

    // Updating project name & path propagates to linked workflows
    const expectedRenamedPath = resolve('/tmp/workspace/calcode-main')
    const renamed = cache.updateProjectWorkflow(proj.id, {
      name: 'calcode-main',
      rootPath: '/tmp/workspace/calcode-main'
    })
    expect(renamed).toMatchObject({ name: 'calcode-main', rootPath: expectedRenamedPath })
    expect(cache.getGithubBinding(issueFlow.id)).toMatchObject({
      projectName: 'calcode-main',
      projectPath: expectedRenamedPath
    })
    expect(cache.getGithubBinding(prFlow.id)).toMatchObject({
      projectName: 'calcode-main',
      projectPath: expectedRenamedPath
    })
  } finally {
    cache.close()
  }
})
