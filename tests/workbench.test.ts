import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { defaultProjectId, type HarnessSnapshot, type ModelChoice, type ModelProfile, type Stage, type Task } from '../src/shared.ts';
import type { AgentService } from '../src/server/agents.ts';
import { createApp } from '../src/server/app.ts';
import { git, Vault } from '../src/server/system.ts';

const fixtures = resolve('.test-data');
const headers = { 'x-workbench-request': '1' };

async function fixture() {
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(join(fixtures, 'case-'));
  const repo = join(root, '样例仓库');
  await mkdir(repo);
  await git(repo, ['init', '-b', 'main']);
  await writeFile(join(repo, 'README.md'), '# Sample\n');
  await git(repo, ['add', 'README.md']);
  await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Initial']);
  return { root, repo, data: join(root, 'data') };
}

async function waitFor(workflow: Awaited<ReturnType<typeof createApp>>['workflow'], id: string, status: Task['status'], timeout = 20_000,
  answer?: (detail: ReturnType<typeof workflow.detail>) => void) {
  const time = Date.now() + timeout;
  while (Date.now() < time) {
    const detail = workflow.detail(id);
    if (detail.task.status === status) return detail;
    if (answer && detail.task.status === 'permission') { answer(detail); await delay(200); continue; }
    if (['failed', 'permission'].includes(detail.task.status) && status !== 'permission') {
      assert.fail(detail.task.error ?? JSON.stringify(detail.approvals));
    }
    await delay(200);
  }
  assert.fail(`等待 ${status} 超时：${JSON.stringify(workflow.task(id))}`);
}

const directions = [
  { plan: 'antigravity', implement: 'codex', review: 'antigravity' },
  { plan: 'codex', implement: 'antigravity', review: 'codex' },
] as const;

test('协作入口可从默认项目直接发布，并将已确认方案和提交传到独立会话', async () => {
  await mkdir(fixtures, { recursive: true });
  const data = await mkdtemp(join(fixtures, 'conversation-'));
  const { app, store, workflow } = await createApp({ data, agentOverride: {
    catalog: async () => [],
    run: async (profile, credential, cwd, stage, prompt, hooks) => {
      hooks.session(`session-${profile.agent}-${stage}`);
      hooks.submitted?.();
      assert.match(prompt, /生成协作文档/);
      assert.match(prompt, /包含唯一标记/);
      if (stage === 'plan') {
        assert.equal(credential?.id, 'chatgpt');
        return '写入文档。';
      }
      assert.match(prompt, /人工确认版本/);
      if (stage === 'implement') {
        assert.equal(credential?.id, 'google');
        await writeFile(join(cwd, '协作.md'), '唯一标记');
        return '文档已更新。';
      }
      assert.equal(credential?.id, 'chatgpt');
      assert.match(prompt, new RegExp((await git(cwd, ['rev-parse', 'HEAD'])).trim()));
      assert.equal(await readFile(join(cwd, '协作.md'), 'utf8'), '唯一标记');
      return JSON.stringify({ verdict: 'pass', summary: '已验证文件和标记。', findings: [] });
    },
  } });
  try {
    assert.equal(store.list('projects').length, 1);
    assert.equal(store.list('models').length, 0);
    const created = await app.inject({ method: 'POST', url: `/api/projects/${defaultProjectId}/tasks`, headers, payload: {
      title: '协作', description: '生成协作文档', criteria: '包含唯一标记', context: '',
      priority: 'normal', tags: [], overrides: {}, preferredImplementation: 'antigravity',
    } });
    assert.equal(created.statusCode, 200, created.body);
    const taskId = created.json().id;
    const response = await app.inject({ method: 'POST', url: `/api/tasks/${taskId}/publish`, headers });
    assert.equal(response.statusCode, 200, response.body);
    const pending = await waitFor(workflow, taskId, 'plan-approval');
    assert.equal(pending.runs.length, 1);
    workflow.approve(taskId, '人工确认版本', 1);
    const ready = await waitFor(workflow, taskId, 'acceptance');
    const [planning, implementation, review] = ready.runs;
    assert.equal(implementation.handoff?.from?.runId, planning.id);
    assert.equal(implementation.handoff?.approvedPlan?.version, 2);
    assert.equal(review.handoff?.from?.runId, implementation.id);
    assert.equal(review.handoff?.checkedOutCommit, ready.task.commit);
    assert.equal(review.handoff?.codeCommit, ready.task.reviews[0].commit);
    assert.ok(ready.runs.every(run => run.handoff?.submittedAt));
    assert.equal(new Set(ready.runs.map(run => run.sessionId)).size, 3);
    assert.equal(workflow.accept(taskId, ready.task.reviews[0].id).status, 'completed');
  } finally { await app.close(); }
});

test('聊天补充随阶段交接，独立测试失败阻止评审并允许返工后的提交复验', async () => {
  const { data, repo } = await fixture();
  let implementations = 0;
  let reviews = 0;
  const { app, workflow } = await createApp({ data, agentOverride: {
    catalog: async () => [],
    run: async (_profile, _credential, cwd, stage, prompt) => {
      if (stage === 'plan') return '添加独立测试。';
      assert.match(prompt, /保留既有兼容性/);
      if (stage === 'implement') {
        implementations += 1;
        if (implementations === 2) assert.match(prompt, /退出码 7/);
        await writeFile(join(cwd, 'phase-check.cjs'), implementations === 1
          ? "console.log('实际测试失败'); process.exit(7);"
          : "console.log(require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());");
        return '已写入测试文件。';
      }
      reviews += 1;
      const head = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
      assert.ok(prompt.includes(`"output":"${head}`));
      return JSON.stringify({ verdict: 'pass', summary: '独立验证通过。', findings: [] });
    },
  } });
  try {
    const imported = await app.inject({ method: 'POST', url: '/api/projects', headers, payload: { mode: 'import', root: repo, name: '独立验证' } });
    assert.equal(imported.statusCode, 200, imported.body);
    const project = imported.json();
    const configured = await app.inject({ method: 'PUT', url: `/api/projects/${project.id}`, headers,
      payload: { ...project, testCommand: 'node phase-check.cjs', verifyOnBridge: true } });
    assert.equal(configured.statusCode, 200, configured.body);
    const task = workflow.draft(project.id, { title: '验证', description: '准备交接', criteria: '运行真实测试',
      context: '', priority: 'normal', tags: [], overrides: {}, preferredImplementation: 'codex' });
    await workflow.publish(task.id);
    await waitFor(workflow, task.id, 'plan-approval');
    const sent = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/messages`, headers, payload: { text: '保留既有兼容性' } });
    assert.equal(sent.statusCode, 200, sent.body);
    workflow.approve(task.id, '添加独立测试。', 1);
    const first = await waitFor(workflow, task.id, 'failed');
    assert.equal(first.messages[0].text, '保留既有兼容性');
    assert.equal(first.runs.at(-1)?.verifiedCommit, first.task.commit);
    assert.equal(first.runs.at(-1)?.evidence[0].exitCode, 7);
    assert.equal(reviews, 0);
    workflow.retry(task.id);
    const retried = await waitFor(workflow, task.id, 'failed');
    assert.equal(retried.runs.at(-1)?.verifiedCommit, first.task.commit);
    assert.equal(implementations, 1);
    assert.equal(reviews, 0);
    workflow.fixVerification(task.id);
    const ready = await waitFor(workflow, task.id, 'acceptance');
    assert.equal(reviews, 1);
    assert.notEqual(ready.task.commit, first.task.commit);
    assert.equal(ready.runs.at(-2)?.verifiedCommit, ready.task.commit);
    assert.equal(ready.runs.at(-1)?.handoff?.verification?.output?.trim(), ready.task.commit);
    assert.equal((await git(repo, ['status', '--porcelain'])).trim(), '');
  } finally { await app.close(); }
});

test('普通目录和未提交仓库可添加并完成任务，原目录可应用补丁', async () => {
  await mkdir(fixtures, { recursive: true });
  const source = await mkdtemp(join(fixtures, 'folder-source-'));
  const emptyGit = join(source, '未提交仓库');
  const ordinary = join(source, '普通目录');
  await mkdir(emptyGit);
  await mkdir(ordinary);
  await git(emptyGit, ['init', '-b', 'main']);
  // 数据目录位于其中一个项目下，验证不会被任务复制进去。
  const data = join(ordinary, 'workbench-data');
  const { app, workflow } = await createApp({ data, agentOverride: {
    catalog: async () => [],
    run: async (_profile, _credential, dir, stage) => {
      assert.equal(await readFile(join(dir, '说明.md'), 'utf8'), stage === 'review' ? '更新了说明。\n' : '原始内容。\n');
      for (const skip of ['ignored.txt', 'node_modules', 'workbench-data']) {
        await assert.rejects(stat(join(dir, skip)), { code: 'ENOENT' });
      }
      if (stage === 'plan') return '更新说明。';
      if (stage === 'implement') {
        await writeFile(join(dir, '说明.md'), '更新了说明。\n');
        return '已更新。';
      }
      return JSON.stringify({ verdict: 'pass', summary: '已核对。', findings: [] });
    },
  } });
  try {
    const request = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers });
    for (const [agent, credentialId] of [['codex', 'chatgpt'], ['antigravity', 'google']] as const) {
      const response = await request('POST', '/api/models', { name: agent, agent, credentialId, model: 'fixture',
        effort: null, timeout: 30, baseUrl: null });
      assert.equal(response.statusCode, 200, response.body);
    }
    for (const root of [ordinary, emptyGit]) {
      await writeFile(join(root, '.gitignore'), 'ignored.txt\n');
      await writeFile(join(root, 'ignored.txt'), '不纳入快照。');
      await writeFile(join(root, '说明.md'), '原始内容。\n');
      await mkdir(join(root, 'node_modules'));
      await writeFile(join(root, 'node_modules', 'fake.js'), '');
      if (root === emptyGit) await git(root, ['add', '--', '说明.md']);
      const imported = await request('POST', '/api/projects', { mode: 'import', root, name: '' });
      assert.equal(imported.statusCode, 200, imported.body);
      const project = imported.json();
      assert.equal(project.source, 'directory');
      assert.equal(project.baseRef, '');
      assert.deepEqual((await request('GET', `/api/projects/${project.id}/branches`)).json(), []);
      assert.equal((await request('POST', '/api/projects', { mode: 'import', root, name: '' })).statusCode, 409);
      const updated = await request('PUT', `/api/projects/${project.id}`, { ...project, description: '本地目录测试' });
      assert.equal(updated.statusCode, 200, updated.body);
      const task = workflow.draft(project.id, { title: '更新说明', description: '记录最新变化。',
        criteria: '更新了说明。', context: '', priority: 'normal', tags: [], overrides: {} });
      const published = await workflow.publish(task.id);
      assert.ok(published.snapshotRepo);
      assert.ok(published.baseline);
      const plan = await waitFor(workflow, task.id, 'plan-approval');
      workflow.approve(task.id, plan.task.plans[0].text, 1);
      const result = await waitFor(workflow, task.id, 'acceptance');
      workflow.accept(task.id, result.task.reviews[0].id);
      assert.match((await workflow.diff(task.id)).patch, /\+更新了说明/);
      assert.equal(await readFile(join(root, '说明.md'), 'utf8'), '原始内容。\n');
      const patch = await request('GET', `/api/tasks/${task.id}/patch`);
      assert.equal(patch.statusCode, 200, patch.body);
      const patchFile = join(source, root === ordinary ? 'folder.patch' : 'unborn.patch');
      await writeFile(patchFile, patch.body);
      await git(root, ['apply', '--check', patchFile]);
      if (root === ordinary) await assert.rejects(stat(join(root, '.git')), { code: 'ENOENT' });
      else {
        await assert.rejects(git(root, ['rev-parse', '--verify', 'HEAD']));
        assert.match(await git(root, ['status', '--short', '--', '说明.md']), /^A {2}/);
      }
    }
  } finally { await app.close(); }
});

test('Git 双向接力、人工审批、返工和任务隔离', async () => {
  const { repo, data } = await fixture();
  let implementations = 0;
  let reviews = 0;
  const agents: AgentService = {
    catalog: async () => [],
    run: async (_model, _credential, cwd, stage, prompt, hooks) => {
      hooks.session(`test-${stage}`);
      if (stage === 'plan') {
        assert.match(prompt, /验收标准/);
        return '将结果记录在 README。';
      }
      if (stage === 'implement') {
        assert.match(prompt, /已批准方案/);
        implementations++;
        if (implementations === 1) {
          assert.equal(await hooks.permission({ title: '检查命令', detail: 'git status', allow: true }), true);
        }
        await writeFile(join(cwd, 'README.md'), `# Sample\n实现 ${implementations}\n`);
        hooks.evidence({ command: 'git status', status: 'completed', exitCode: 0 });
        return '已更新 README。';
      }
      assert.equal(stage, 'review');
      reviews++;
      const candidate = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
      assert.match(prompt, new RegExp(candidate));
      assert.match(prompt, /git status/);
      assert.equal((await readFile(join(cwd, 'README.md'), 'utf8')).replace(/\r\n/g, '\n'), `# Sample\n实现 ${implementations}\n`);
      return JSON.stringify({ verdict: reviews === 1 ? 'changes' : 'pass', summary: '已核查。',
        findings: reviews === 1 ? [{ severity: 'low', location: 'README.md:2', impact: '需要补充说明。', evidence: '文件内容' }] : [] });
    },
  };
  const { app, store, workflow } = await createApp({ data, agentOverride: agents });
  try {
    const request = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers });
    const imported = await request('POST', '/api/projects', { mode: 'import', root: repo, name: '样例' });
    assert.equal(imported.statusCode, 200, imported.body);
    const project = imported.json();
    assert.equal((await request('POST', '/api/projects', { mode: 'import', root: repo, name: '重复' })).statusCode, 409);
    assert.equal((await request('POST', '/api/projects', { mode: 'clone', root: repo, name: '失败', remote: 'file:///fixture' })).statusCode, 422);
    assert.equal(store.list('projects').filter(item => item.id !== defaultProjectId).length, 1);
    assert.equal((await app.inject({ method: 'POST', url: '/api/projects', payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/api/state', headers: { host: 'example.com' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/api/state', headers: { origin: 'https://example.com' } })).statusCode, 403);
    const profiles: Record<string, ModelProfile> = {};
    for (const [agent, credentialId] of [['codex', 'chatgpt'], ['antigravity', 'google']] as const) {
      const saved = await request('POST', '/api/models', { name: agent, agent, credentialId, model: `fixture-${agent}`,
        effort: null, timeout: 60, baseUrl: null });
      assert.equal(saved.statusCode, 200, saved.body);
      profiles[agent] = saved.json();
    }
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    await writeFile(join(repo, 'README.md'), '# 原工作目录的未提交改动\n');
    for (const [index, direction] of directions.entries()) {
      const overrides = Object.fromEntries(Object.entries(direction).map(([stage, agent]) => [stage, profiles[agent].id]));
      const response = await request('POST', `/api/projects/${project.id}/tasks`, {
        title: `测试 ${index}`, description: '更新说明。', criteria: '有两行。', context: '', priority: 'normal', tags: [], overrides,
      });
      const id = response.json().id;
      const published = await Promise.all([request('POST', `/api/tasks/${id}/publish`), request('POST', `/api/tasks/${id}/publish`)]);
      assert.ok(published.every(item => item.statusCode === 200), published[0].body);
      const planning = await waitFor(workflow, id, 'plan-approval');
      assert.equal(planning.runs.length, 1);
      assert.equal(planning.task.baseline, base);
      assert.equal(implementations, index === 0 ? 0 : 2);
      const approvals = await Promise.all([request('POST', `/api/tasks/${id}/approve`, { plan: '这里是人工确认后的方案。', version: 1 }),
        request('POST', `/api/tasks/${id}/approve`, { plan: '同一个方案。', version: 1 })]);
      assert.ok(approvals.every(item => item.statusCode === 200));
      if (index === 0) {
        const waiting = await waitFor(workflow, id, 'permission');
        await request('POST', `/api/tasks/${id}/approvals/${waiting.approvals[0].id}`, { allow: true });
      }
      const acceptance = await waitFor(workflow, id, 'acceptance');
      assert.equal(acceptance.runs.length, 3);
      assert.equal(acceptance.runs[1].profile.agent, direction.implement);
      assert.equal(acceptance.runs[2].profile.agent, direction.review);
      const diff = await request('GET', `/api/tasks/${id}/diff`);
      assert.match(diff.json().patch, /\+实现/);
      const firstReview = acceptance.task.reviews[0];
      if (index === 0) {
        await request('POST', `/api/tasks/${id}/rework`, { reviewId: firstReview.id, findings: [firstReview.findings[0].id], notes: '' });
        const afterRework = await waitFor(workflow, id, 'acceptance');
        assert.equal(afterRework.runs.length, 5);
        assert.equal(afterRework.task.reviews.length, 2);
        assert.notEqual(afterRework.task.commit, firstReview.commit);
        assert.equal(afterRework.runs[3].handoff?.from?.runId, acceptance.runs[2].id);
        assert.equal(afterRework.runs[3].handoff?.codeCommit, firstReview.commit);
        assert.equal(afterRework.runs[3].handoff?.rework[0]?.id, firstReview.findings[0].id);
        assert.equal(afterRework.runs[4].handoff?.codeCommit, afterRework.task.commit);
        assert.equal(acceptance.runs[2].handoff?.codeCommit, firstReview.commit);
        assert.equal((await request('POST', `/api/tasks/${id}/accept`, { reviewId: firstReview.id })).statusCode, 409);
      }
      const latest = workflow.task(id).reviews.at(-1)!;
      assert.equal((await request('POST', `/api/tasks/${id}/accept`, { reviewId: latest.id })).statusCode, 200);
      assert.equal(workflow.task(id).status, 'completed');
      assert.equal(await readFile(join(repo, 'README.md'), 'utf8'), '# 原工作目录的未提交改动\n');
    }
  } finally { await app.close(); }
});

test('中断保留任务，重启后使用原任务快照重试', async () => {
  const { repo, data } = await fixture();
  const waiting: AgentService = { catalog: async () => [], run: async (_a, _b, _c, _d, _e, hooks) => {
    await delay(60_000, undefined, { signal: hooks.signal });
    return '未执行';
  } };
  const first = await createApp({ data, agentOverride: waiting });
  let taskId = '';
  try {
    const imported = await first.app.inject({ method: 'POST', url: '/api/projects', headers, payload: { mode: 'import', root: repo, name: '' } });
    const project = imported.json();
    const assignments: Record<string, string> = {};
    for (const [agent, credentialId] of [['codex', 'chatgpt'], ['antigravity', 'google']] as const) {
      const response = await first.app.inject({ method: 'POST', url: '/api/models', headers, payload: {
        name: agent, agent, credentialId, model: `fixture-${agent}`, effort: null, timeout: 60, baseUrl: null,
      } });
      assignments[agent] = response.json().id;
    }
    const task = first.workflow.draft(project.id, { title: '恢复用例', description: '修改项目说明', criteria: '目标明确',
      context: '', priority: 'normal', tags: [], overrides: { plan: assignments.antigravity, implement: assignments.codex, review: assignments.antigravity } });
    taskId = task.id;
    await first.workflow.publish(task.id);
    await waitFor(first.workflow, task.id, 'running');
  } finally { await first.app.close(); }
  const second = await createApp({ data, agentOverride: { catalog: async () => [], run: async () => '重新生成的方案。' } });
  try {
    assert.equal(second.workflow.task(taskId).status, 'interrupted');
    second.workflow.retry(taskId);
    const result = await waitFor(second.workflow, taskId, 'plan-approval');
    assert.deepEqual(result.runs.map(run => run.status), ['interrupted', 'completed']);
    assert.equal(result.runs[0].profile.id, result.runs[1].profile.id);
  } finally { await second.app.close(); }
});

test('两个项目的模型默认值、任务覆盖、基线和配置快照', async () => {
  const one = await fixture();
  const two = await fixture();
  const { app, workflow } = await createApp({ data: one.data,
    agentOverride: { catalog: async () => [], run: async () => '方案已就绪。' } });
  try {
    const request = (method: 'POST' | 'PUT', url: string, payload: object) => app.inject({ method, url, payload, headers });
    const profiles = [];
    for (const [name, agent, credentialId] of [
      ['代码默认', 'codex', 'chatgpt'], ['方案默认', 'antigravity', 'google'],
      ['项目专用方案', 'antigravity', 'google'], ['任务专用方案', 'antigravity', 'google'],
    ]) {
      const profile = await request('POST', '/api/models', { name, agent, credentialId, model: name, effort: null, timeout: 30, baseUrl: null });
      assert.equal(profile.statusCode, 200, profile.body);
      profiles.push(profile.json<ModelProfile>());
    }
    const [implement, defaultPlan, projectPlan, taskPlan] = profiles;
    await request('PUT', '/api/defaults', { plan: defaultPlan.id, implement: implement.id, review: defaultPlan.id });
    const first = (await request('POST', '/api/projects', { mode: 'import', root: one.repo, name: '一号项目' })).json();
    const second = (await request('POST', '/api/projects', { mode: 'import', root: two.repo, name: '二号项目' })).json();
    const update = await request('PUT', `/api/projects/${first.id}`, { ...first, defaults: { plan: projectPlan.id } });
    assert.equal(update.statusCode, 200, update.body);
    await git(two.repo, ['branch', 'release']);
    const draft = { title: '查看默认值', description: '验证模型来源。', criteria: '按预期生效。', context: '',
      priority: 'normal', tags: [], overrides: {} } as const;
    const a = (await request('POST', `/api/projects/${first.id}/tasks`, draft)).json();
    const b = (await request('POST', `/api/projects/${second.id}/tasks`, draft)).json();
    const c = (await request('POST', `/api/projects/${second.id}/tasks`, {
      ...draft, overrides: { plan: taskPlan.id }, baseRef: 'refs/heads/release',
    })).json();
    assert.equal((await workflow.publish(a.id)).snapshots.plan?.id, projectPlan.id);
    assert.equal((await workflow.publish(b.id)).snapshots.plan?.id, defaultPlan.id);
    const published = await workflow.publish(c.id);
    assert.equal(published.snapshots.plan?.id, taskPlan.id);
    assert.equal(published.baseRef, 'refs/heads/release');
    await request('PUT', `/api/models/${taskPlan.id}`, { ...taskPlan, model: '新模型版本' });
    await request('PUT', '/api/defaults', { plan: taskPlan.id, implement: implement.id, review: defaultPlan.id });
    assert.equal((await waitFor(workflow, c.id, 'plan-approval')).runs[0].profile.model, taskPlan.model);
    assert.equal(workflow.task(a.id).snapshots.plan?.id, projectPlan.id);
    assert.equal(workflow.task(b.id).snapshots.plan?.id, defaultPlan.id);
    assert.equal((await request('POST', `/api/projects/${first.id}/archive`, { archived: true })).statusCode, 200);
    assert.equal((await request('POST', `/api/projects/${first.id}/tasks`, draft)).statusCode, 409);
    assert.equal((await request('POST', `/api/projects/${first.id}/archive`, { archived: false })).statusCode, 200);
    assert.equal((await request('POST', `/api/projects/${first.id}/tasks`, draft)).statusCode, 200);
  } finally { await app.close(); }
});

test('SSE 根据上次事件序号恢复日志', async () => {
  const { data } = await fixture();
  const { app, store } = await createApp({ data });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    store.event('fixture-task', null, 'state', '初次连接收到的消息');
    const lastEvent = store.latestEvent();
    store.event('fixture-task', null, 'state', '断线后需要补发的消息');
    const response = await fetch(`${address}/api/events?after=0`, { headers: { 'Last-Event-ID': String(lastEvent) },
      signal: AbortSignal.timeout(5000) });
    const reader = response.body!.getReader();
    try {
      let body = '';
      while (!body.includes('断线后需要补发的消息')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        body += Buffer.from(chunk.value).toString('utf8');
      }
      assert.match(body, new RegExp(`id: ${lastEvent + 1}`));
      assert.match(body, /断线后需要补发的消息/);
      assert.doesNotMatch(body, /初次连接收到的消息/);
    } finally { await reader.cancel(); }
  } finally { await app.close(); }
});

test('工具配置按阶段应用，发布快照不随库内容编辑而变化', async () => {
  const { repo, data } = await fixture();
  const applied: Partial<Record<Stage, HarnessSnapshot>> = {};
  const { app, workflow } = await createApp({ data, agentOverride: {
    catalog: async () => [],
    run: async (_profile, _credential, dir, stage, _prompt, _hooks, harness) => {
      if (stage === 'probe') throw new Error('用例无需模型探测。');
      if (harness) applied[stage] = harness;
      if (stage === 'plan') return '按任务范围修改 README。';
      if (stage === 'implement') {
        await writeFile(join(dir, 'README.md'), '# Sample\n更新\n');
        return '已修改。';
      }
      return JSON.stringify({ verdict: 'pass', summary: '通过。', findings: [] });
    },
  } });
  try {
    const request = (method: 'POST' | 'PUT', url: string, payload: object) => app.inject({ method, url, payload, headers });
    const item = { name: '评审规范', description: '', enabled: true, agents: ['antigravity'], kind: 'skill', instructions: '以证据为准。' };
    const saved = await request('POST', '/api/harness/items', item);
    assert.equal(saved.statusCode, 200, saved.body);
    const skillId = saved.json().id;
    const profile = await request('POST', '/api/harness/profiles', { name: '项目协作工具', stages: { review: [skillId] } });
    assert.equal(profile.statusCode, 200, profile.body);
    const profileId = profile.json().id;
    await request('PUT', '/api/harness/default', { profileId });
    const project = (await request('POST', '/api/projects', { mode: 'import', root: repo, name: '配置验证' })).json();
    const ids: Record<string, string> = {};
    for (const [agent, credentialId] of [['codex', 'chatgpt'], ['antigravity', 'google']] as const) {
      ids[agent] = (await request('POST', '/api/models', { name: agent, agent, credentialId, model: 'fixture', effort: null, timeout: 60, baseUrl: null })).json().id;
    }
    const common = { title: '评审工具验证', description: '更新 README。', criteria: '内容正确。', priority: 'normal', tags: [], context: '', overrides: {} };
    const draft = (await request('POST', `/api/projects/${project.id}/tasks`, common)).json();
    const published = await workflow.publish(draft.id);
    assert.equal(published.harness?.review?.items[0].id, skillId);
    assert.equal(published.harness?.plan, undefined);
    const plan = await waitFor(workflow, draft.id, 'plan-approval');
    await request('PUT', `/api/harness/items/${skillId}`, { ...item, instructions: '新版正文。' });
    workflow.approve(draft.id, plan.task.plans[0].text, 1);
    await waitFor(workflow, draft.id, 'acceptance');
    const selected = applied.review?.items[0];
    assert.equal(selected?.kind === 'skill' && selected.instructions, '以证据为准。');
    assert.equal(applied.implement, undefined);
    const incompatible = (await request('POST', `/api/projects/${project.id}/tasks`, { ...common,
      overrides: { implement: ids.antigravity, review: ids.codex } })).json();
    await assert.rejects(workflow.publish(incompatible.id), /不适用于评审阶段的 Codex/);
    await request('PUT', `/api/tasks/${incompatible.id}`, { ...common, harnessId: null });
    assert.deepEqual((await workflow.publish(incompatible.id)).harness, {});
  } finally { await app.close(); }
});

test('MCP 探测通过 STDIO 和 HTTP 读取工具列表', async () => {
  const { root, data } = await fixture();
  const script = join(root, 'fixture.cjs');
  const answer = `function answer(method) {
    if (method === "initialize") return {protocolVersion:"2025-03-26", capabilities:{tools:{}}, serverInfo:{name:"fixture",version:"1"}};
    if (method === "tools/list") return {tools:[{name:"relay_fixture_tool",inputSchema:{type:"object"}}]};
    throw new Error("Unexpected request");
  }`;
  await writeFile(script, `${answer}
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const message=JSON.parse(line);
      if (message.id) console.log(JSON.stringify({jsonrpc:"2.0",id:message.id,result:answer(message.method)}));
    });`);
  const { app } = await createApp({ data });
  const calls: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const part of request) chunks.push(part);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(payload.method);
    if (!payload.id) { response.writeHead(202).end(); return; }
    if (payload.method === 'tools/list') {
      assert.equal(request.headers['mcp-session-id'], 'relay-fixture');
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { tools: [{ name: 'relay_fixture_tool' }] } })}\n\n`);
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'relay-fixture' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { protocolVersion: '2025-03-26' } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = { name: '测试工具', description: '', enabled: true, agents: ['codex', 'antigravity'] };
    for (const payload of [{ ...base, kind: 'stdio', command: process.execPath, args: [script], envNames: [] },
      { ...base, kind: 'http', url: `http://127.0.0.1:${address.port}/mcp`, tokenEnv: '' }]) {
      const outcome = await app.inject({ method: 'POST', url: '/api/harness/probe', headers, payload });
      assert.equal(outcome.statusCode, 200, outcome.body);
      assert.deepEqual(outcome.json().tools, ['relay_fixture_tool']);
    }
    assert.deepEqual(calls, ['initialize', 'notifications/initialized', 'tools/list']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await app.close();
  }
});

test('Windows DPAPI 加解密及 API 响应隐藏密钥', { skip: process.platform !== 'win32' }, async () => {
  const { data } = await fixture();
  const { app } = await createApp({ data });
  try {
    const secret = 'test-key-only-0123456789';
    const response = await app.inject({ method: 'POST', url: '/api/credentials', headers, payload: { name: '测试密钥', kind: 'openai-key', secret } });
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(!response.body.includes(secret));
    const item = response.json();
    const encrypted = await readFile(join(data, 'secrets', `${item.id}-1.bin`));
    assert.ok(!encrypted.includes(Buffer.from(secret)));
    assert.equal(await new Vault(join(data, 'secrets')).read(item.id, 1), secret);
    assert.ok(!(await app.inject({ url: '/api/state' })).body.includes(secret));
  } finally { await app.close(); }
});

test('Codex 自定义 Responses 接口使用每份配置的独立密钥', {
  skip: process.platform !== 'win32' || process.env.WORKBENCH_TEST_GATEWAY !== '1', timeout: 90_000,
}, async () => {
  const { data } = await fixture();
  const { app } = await createApp({ data });
  const requests: { model: string; key: string }[] = [];
  // 使用真正的 Codex 客户端和本机测试接口，避免使用计费凭证。
  const gateway = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/responses') { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ model: body.model, key: request.headers.authorization ?? '' });
    const text = 'WORKBENCH_OK';
    const output = { type: 'message', id: 'msg_test', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }] };
    const completed = { id: 'resp_test', model: body.model, object: 'response', status: 'completed', output: [output],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    for (const event of [
      { type: 'response.created', response: { ...completed, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...output, content: [] } },
      { type: 'response.output_text.delta', item_id: output.id, output_index: 0, content_index: 0, delta: text },
      { type: 'response.output_item.done', output_index: 0, item: output },
      { type: 'response.completed', response: completed },
    ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const address = gateway.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const request = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers });
    for (const name of ['fixture-key-one', 'fixture-key-two']) {
      const added = await request('/api/credentials', { kind: 'gateway-key', name, secret: name });
      assert.equal(added.statusCode, 200, added.body);
      const profile = { name, model: 'workbench-fixture-model', agent: 'codex', credentialId: added.json().id, baseUrl, effort: null, timeout: 25 };
      assert.equal((await request('/api/models', profile)).statusCode, 422);
      const probe = await request('/api/models/probe', profile);
      assert.equal(probe.statusCode, 200, probe.body);
      assert.equal((await request('/api/models', profile)).statusCode, 200);
    }
    assert.deepEqual(requests.map(item => item.key), ['Bearer fixture-key-one', 'Bearer fixture-key-two']);
    assert.ok(requests.every(item => item.model === 'workbench-fixture-model'));
  } finally {
    gateway.closeAllConnections();
    await new Promise<void>((resolve, reject) => gateway.close(error => error ? reject(error) : resolve()));
    await app.close();
  }
});

test('真实订阅账号完成双向接力', { skip: process.env.WORKBENCH_TEST_LIVE !== '1', timeout: 420_000 }, async () => {
  const { repo, data } = await fixture();
  const { app, workflow } = await createApp({ data });
  try {
    const request = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers });
    const imported = await request('/api/projects', { mode: 'import', root: repo, name: '代理联调' });
    assert.equal(imported.statusCode, 200, imported.body);
    const ids: Record<string, string> = {};
    for (const [agent, credentialId] of [['codex', 'chatgpt'], ['antigravity', 'google']] as const) {
      const profile = { name: agent, agent, credentialId, model: '', effort: null, timeout: 150, baseUrl: null };
      const models = await request('/api/models/catalog', profile);
      assert.equal(models.statusCode, 200, models.body);
      const list = models.json<ModelChoice[]>();
      const model = list.find(item => item.default) ?? list[0];
      const saved = await request('/api/models', { ...profile, model: model.id });
      assert.equal(saved.statusCode, 200, saved.body);
      ids[agent] = saved.json().id;
    }
    for (const [index, direction] of directions.entries()) {
      if (process.env.WORKBENCH_TEST_DIRECTION && String(index) !== process.env.WORKBENCH_TEST_DIRECTION) continue;
      const unique = `Relay-check-${index}`;
      const task = workflow.draft(imported.json().id, { title: `README 追加 ${unique}`,
        description: `在 README.md 末尾增加一行 ${unique}。使用文件工具直接编辑，保持其余内容。终端只需检查 git status --short、git diff -- README.md 或读取 README.md，不需要安装依赖或运行测试。`,
        criteria: `README.md 保留第一行 # Sample，并有单独一行 ${unique}。仅修改此文件。`, context: '', priority: 'normal', tags: [],
        overrides: { plan: ids[direction.plan], implement: ids[direction.implement], review: ids[direction.review] } });
      await workflow.publish(task.id);
      const waiting = await waitFor(workflow, task.id, 'plan-approval', 150_000);
      workflow.approve(task.id, waiting.task.plans.at(-1)!.text, 1);
      const acceptance = await waitFor(workflow, task.id, 'acceptance', 210_000, detail => {
        for (const approval of detail.approvals) {
          const payload = JSON.parse(approval.detail);
          const input = payload.input;
          const command = input?.CommandLine ?? input?.command;
          // 联调只批准示例仓库中可明确识别的只读命令。
          const safeParts = typeof command === 'string' && command.split(/[;\r\n]+/).map(value => value.trim()).filter(Boolean)
            .every(part => /^(?:git (?:--no-optional-locks )?(?:status --short|rev-parse HEAD|diff(?: --check| -- README\.md)?|ls-files --eol -- README\.md)|(?:Format-Hex|Get-Content) (?:-LiteralPath |-Path )?['"]?README\.md['"]?|Write-Output ['"]---[a-z]+---['"]|\[System\.BitConverter\]::ToString\(\[System\.IO\.File\]::ReadAllBytes\(['"]README\.md['"]\)\))$/i.test(part));
          workflow.decide(task.id, approval.id, approval.allow && Boolean(safeParts));
        }
      });
      assert.ok(acceptance.task.reviews[0].summary);
      const readme = await readFile(join(acceptance.task.worktree!, 'README.md'), 'utf8');
      assert.match(readme, new RegExp(unique));
      assert.equal(workflow.accept(task.id, acceptance.task.reviews[0].id).status, 'completed');
      console.log(`${direction.implement} 实现 → ${direction.review} 评审完成：${acceptance.task.commit}`);
    }
  } finally { await app.close(); }
});
