import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { credentialNames, defaultProjectId, defaultTemplates, type Credential, type ModelProfile, type Project } from '../shared.ts';
import { LocalAgents, probeMcp, type AgentService } from './agents.ts';
import { harnessItem, profileInput } from './harness.ts';
import { installedTool } from './tool-path.ts';
import { Store } from './store.ts';
import { branches, clone, git, message, Problem, projectFolder, Vault } from './system.ts';
import { Workflow, workspaceDefaults } from './workflow.ts';

const id = z.uuid();
const text = (length: number) => z.string().trim().max(length);
const required = (length: number) => text(length).min(1);
const assignments = z.object({ plan: id.optional(), implement: id.optional(), review: id.optional() });
const agentName = z.enum(['codex', 'antigravity']);
const keyKind = z.enum(['openai-key', 'gemini-key', 'gateway-key']);
const keyValue = required(4096).refine(value => !/\s/.test(value), 'API Key 不能包含空白。');
const modelForm = z.object({
  name: required(120), agent: agentName, credentialId: z.string().nullable(),
  model: text(240), effort: text(80).nullable(), baseUrl: text(1000).nullable(), timeout: z.number().int().min(15).max(7200),
});
const draftForm = z.object({ title: text(180), description: text(24_000), criteria: text(24_000), context: text(24_000),
  priority: z.enum(['normal', 'high', 'low']), tags: z.array(required(40)).max(12), overrides: assignments,
  baseRef: required(512).nullable().optional(), harnessId: id.nullable().optional(), preferredImplementation: agentName.optional() });
const projectForm = z.object({
  name: required(120), description: text(16_000), baseRef: text(512), buildCommand: text(1000), testCommand: text(1000),
  verifyOnBridge: z.boolean().optional(),
  defaults: assignments, templates: z.array(z.object({ name: required(80), description: text(8000), criteria: text(8000) })).max(20),
  harnessId: id.nullable().optional(),
});

export async function createApp(options: { data: string; staticRoot?: string; agentOverride?: AgentService }) {
  const data = options.data;
  await mkdir(data, { recursive: true });
  const vault = new Vault(join(data, 'secrets'));
  const store = new Store(join(data, 'workbench.sqlite'));
  const agents = new LocalAgents(join(data, 'agents'), vault, agent => store.get('toolPaths', agent)?.path ?? '');
  await agents.prepare();
  const general = join(data, 'default-project');
  await mkdir(general, { recursive: true });
  if (!store.get('projects', defaultProjectId)) {
    store.put('projects', { id: defaultProjectId, name: '默认项目', root: general, gitDir: '', source: 'directory',
      baseRef: '', description: '', buildCommand: '', testCommand: '', defaults: {},
      templates: defaultTemplates, archived: false, createdAt: new Date().toISOString() });
  }
  const workflow = new Workflow(store, options.agentOverride ?? agents, join(data, 'worktrees'));
  for (const kind of ['chatgpt', 'google'] as const) {
    if (!store.get('credentials', kind)) {
      store.put('credentials', { id: kind, kind, enabled: true, revision: 1, name: credentialNames[kind] });
    }
  }

  const app = fastify({ logger: false, bodyLimit: 256_000, requestTimeout: 200_000 });
  const streams = new Set<() => void>();
  app.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host ?? '';
    if (!/^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(host)) throw new Problem(403, '工作台仅接受本机访问。');
    const origin = request.headers.origin;
    if ((origin && origin !== `http://${host}`) || request.headers['sec-fetch-site'] === 'cross-site') {
      throw new Problem(403, '不允许跨站请求。');
    }
    if (request.url.startsWith('/api/') && !['GET', 'HEAD'].includes(request.method)
      && request.headers['x-workbench-request'] !== '1') throw new Problem(403, '缺少工作台请求标识。');
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer')
      .header('X-Frame-Options', 'DENY');
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });
  app.setErrorHandler((error, _request, reply) => {
    const status = error instanceof Problem ? error.status : error instanceof z.ZodError ? 422
      : typeof (error as { statusCode?: unknown }).statusCode === 'number' ? (error as { statusCode: number }).statusCode : 500;
    const detail = error instanceof z.ZodError
      ? `请检查输入字段（${error.issues.map(issue => issue.path.join('.')).filter(Boolean).join('、') || '请求内容'}）。`
      : message(error);
    void reply.code(status).send({ error: detail });
  });
  app.addHook('preClose', async () => {
    for (const close of streams) close();
    await workflow.shutDown();
  });
  app.addHook('onClose', async () => store.close());

  app.get('/api/state', async () => ({
    projects: store.list('projects'), tasks: store.list('tasks'), credentials: store.list('credentials'),
    models: store.list('models'), defaults: workspaceDefaults(store), latestEvent: store.latestEvent(),
    harnessItems: store.list('harnessItems'), harnessProfiles: store.list('harnessProfiles'),
    harnessDefault: store.get('harnessDefaults', 'global')?.profileId ?? null,
  }));
  app.get('/api/tools', async () => Object.fromEntries(await Promise.all((['codex', 'antigravity'] as const)
    .map(async agent => [agent, await agents.status(agent)]))));
  app.put<{ Params: { agent: string } }>('/api/tools/:agent/path', async request => {
    const agent = agentName.parse(request.params.agent);
    const { path } = z.object({ path: text(2000) }).parse(request.body);
    if (path) await installedTool(agent, path);
    store.put('toolPaths', { id: agent, path });
    return agents.status(agent);
  });
  app.post<{ Params: { agent: string } }>('/api/tools/:agent/login', request => agents.login(agentName.parse(request.params.agent)));
  app.get<{ Params: { id: string } }>('/api/login/:id', request => agents.loginState(request.params.id));

  function checkHarness(profileId: string | null | undefined) {
    if (profileId && !store.get('harnessProfiles', profileId)) throw new Problem(422, '找不到所选工具配置。');
  }

  app.post('/api/harness/items', request => store.put('harnessItems', harnessItem(request.body)));
  app.put<{ Params: { id: string } }>('/api/harness/items/:id', request => {
    if (!store.get('harnessItems', request.params.id)) throw new Problem(404, '找不到该工具。');
    return store.put('harnessItems', harnessItem(request.body, request.params.id));
  });
  app.post('/api/harness/probe', async request => ({ tools: await probeMcp(harnessItem(request.body), join(data, 'agents')) }));
  function saveProfile(body: unknown, profileId: string = randomUUID()) {
    const profile = profileInput.parse(body);
    for (const ids of Object.values(profile.stages)) {
      for (const item of ids) if (!store.get('harnessItems', item)) throw new Problem(422, '配置包含不存在的工具。');
    }
    return store.put('harnessProfiles', { ...profile, id: profileId });
  }
  app.post('/api/harness/profiles', request => saveProfile(request.body));
  app.put<{ Params: { id: string } }>('/api/harness/profiles/:id', request => {
    if (!store.get('harnessProfiles', request.params.id)) throw new Problem(404, '找不到该工具配置。');
    return saveProfile(request.body, request.params.id);
  });
  app.put('/api/harness/default', request => {
    const { profileId } = z.object({ profileId: id.nullable() }).parse(request.body);
    checkHarness(profileId);
    return store.put('harnessDefaults', { id: 'global', profileId });
  });

  app.post('/api/credentials', async request => {
    const input = z.object({ name: required(120), kind: keyKind, secret: keyValue }).parse(request.body);
    const credential: Credential = { id: randomUUID(), kind: input.kind, name: input.name, revision: 1, enabled: true };
    await vault.write(credential.id, credential.revision, input.secret);
    return store.put('credentials', credential);
  });
  const updating = new Set<string>();
  app.patch<{ Params: { id: string } }>('/api/credentials/:id', async request => {
    const current = store.get('credentials', request.params.id);
    if (!current || !current.kind.endsWith('-key')) throw new Problem(404, '找不到可编辑的 API Key 凭证。');
    const input = z.object({ name: required(120).optional(), enabled: z.boolean().optional(), secret: keyValue.optional() }).parse(request.body);
    if (updating.has(current.id)) throw new Problem(409, '该凭证正在更新。');
    updating.add(current.id);
    try {
      const revision = input.secret ? current.revision + 1 : current.revision;
      if (input.secret) await vault.write(current.id, revision, input.secret);
      const item = store.put('credentials', { ...current, revision, name: input.name ?? current.name,
        enabled: input.enabled ?? current.enabled });
      if (input.secret) {
        for (const profile of store.list('models').filter(profile => profile.credentialId === item.id && profile.baseUrl)) {
          store.put('models', { ...profile, verifiedAt: null });
        }
      }
      return item;
    } finally { updating.delete(current.id); }
  });

  function modelInput(body: unknown, modelId = randomUUID() as string, requireModel = true): ModelProfile {
    const input = modelForm.parse(body);
    const credential = input.credentialId ? store.get('credentials', input.credentialId) : undefined;
    if (input.credentialId && !credential?.enabled) throw new Problem(422, '请选择已启用的凭证。');
    if (input.baseUrl) {
      if (input.agent !== 'codex' || (credential && credential.kind !== 'gateway-key')) {
        throw new Problem(422, '自定义地址仅可用于 Codex 自定义接口配置。');
      }
      const url = URL.canParse(input.baseUrl) ? new URL(input.baseUrl) : null;
      if (!url || url.username || url.password || url.search || url.hash || !(url.protocol === 'https:'
        || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
        throw new Problem(422, 'Base URL 需要使用 HTTPS，或本机 HTTP 地址，且不能包含凭证、查询参数或片段。');
      }
      input.baseUrl = url.href.replace(/\/$/, '');
    } else {
      input.baseUrl = null;
      const valid = input.agent === 'codex' ? ['chatgpt', 'openai-key'] : ['google', 'gemini-key'];
      if (!credential || !valid.includes(credential.kind)) throw new Problem(422, '请选择与该工具匹配的凭证。');
    }
    if (requireModel && !input.model) throw new Problem(422, '请选择或填写模型 ID。');
    return { ...input, id: modelId, verifiedAt: null };
  }

  app.post('/api/models/catalog', async request => {
    const model = modelInput(request.body, undefined, false);
    if (model.baseUrl) throw new Problem(422, '自定义接口需要手动填写模型 ID。');
    return agents.catalog(model, model.credentialId ? store.get('credentials', model.credentialId) : undefined);
  });
  const digest = (model: ModelProfile) => JSON.stringify([model.agent, model.credentialId, model.model, model.effort, model.baseUrl]);
  const validations = new Map<string, string>();
  app.post('/api/models/probe', async request => {
    const model = modelInput(request.body);
    const credential = model.credentialId ? store.get('credentials', model.credentialId) : undefined;
    await agents.probe(model, credential);
    if (validations.size > 50) validations.delete(validations.keys().next().value ?? '');
    const verifiedAt = new Date().toISOString();
    validations.set(JSON.stringify([digest(model), credential?.revision]), verifiedAt);
    return { verifiedAt };
  });
  app.post('/api/credentials/probe', async request => {
    const payload = z.object({ id: z.string(), model: modelForm }).parse(request.body);
    const model = modelInput(payload.model);
    if (model.credentialId !== payload.id) throw new Problem(422, '测试模型必须使用被测试的凭证。');
    await agents.probe(model, store.get('credentials', payload.id));
    return { verifiedAt: new Date().toISOString() };
  });
  function saveModel(body: unknown, modelId?: string): ModelProfile {
    const existing = modelId ? store.get('models', modelId) : undefined;
    if (modelId && !existing) throw new Problem(404, '找不到该模型配置。');
    const input = modelInput(body, modelId);
    const credential = input.credentialId ? store.get('credentials', input.credentialId) : undefined;
    input.verifiedAt = validations.get(JSON.stringify([digest(input), credential?.revision]))
      ?? (existing && digest(existing) === digest(input) ? existing.verifiedAt : null);
    if (input.baseUrl && !input.verifiedAt) throw new Problem(422, '保存自定义接口前，请先测试连接。');
    return store.put('models', input, input.agent);
  }
  app.post('/api/models', request => saveModel(request.body));
  app.put<{ Params: { id: string } }>('/api/models/:id', request => saveModel(request.body, request.params.id));
  function checkAssignments(value: z.infer<typeof assignments>) {
    for (const modelId of Object.values(value)) if (!store.get('models', modelId)) throw new Problem(422, '找不到指定的模型配置。');
    return value;
  }
  app.put('/api/defaults', request => store.put('defaults', { id: 'global', assignments: checkAssignments(assignments.parse(request.body)) }));

  app.post('/api/projects', async request => {
    const input = z.object({ mode: z.enum(['import', 'clone']), root: required(3000), name: text(120), remote: text(3000).optional() })
      .parse(request.body);
    if (input.mode === 'clone') {
      if (!input.remote) throw new Problem(422, '请输入远程 Git 地址。');
      await clone(data, input.remote, input.root);
    }
    const repo = await projectFolder(input.root);
    const refs = repo.gitDir ? await branches(repo.root) : [];
    const head = refs.length ? (await git(repo.root, ['symbolic-ref', '-q', 'HEAD']).catch(() => '')).trim() : '';
    const baseRef = refs.includes(head) ? head : refs[0] ?? '';
    const project: Project = { ...repo, id: randomUUID(), name: input.name || basename(repo.root), description: '',
      source: baseRef ? 'git' : 'directory', baseRef, buildCommand: '', testCommand: '', defaults: {}, templates: defaultTemplates,
      archived: false, createdAt: new Date().toISOString() };
    const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
    if (store.list('projects').some(item => key(item.root) === key(repo.root) || (repo.gitDir && key(item.gitDir) === key(repo.gitDir)))) {
      throw new Problem(409, '这个项目已登记。');
    }
    return store.put('projects', project);
  });
  app.put<{ Params: { id: string } }>('/api/projects/:id', async request => {
    const project = workflow.project(request.params.id);
    const input = projectForm.parse(request.body);
    if (input.verifyOnBridge && !input.testCommand) throw new Problem(422, '启用独立验证前请填写测试命令。');
    if (project.source === 'directory') input.baseRef = '';
    else if (!(await branches(project.root)).includes(input.baseRef)) throw new Problem(422, '所选基线分支已不存在。');
    checkAssignments(input.defaults);
    checkHarness(input.harnessId);
    return store.put('projects', { ...workflow.project(project.id), ...input, verifyOnBridge: input.verifyOnBridge === true, harnessId: input.harnessId });
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/archive', request => {
    const project = workflow.project(request.params.id);
    const { archived } = z.object({ archived: z.boolean() }).parse(request.body);
    if (project.id === defaultProjectId && archived) throw new Problem(422, '默认项目用于接收未选择项目的协作。');
    return store.put('projects', { ...project, archived });
  });
  app.get<{ Params: { id: string } }>('/api/projects/:id/branches', request => {
    const project = workflow.project(request.params.id);
    return project.source === 'directory' ? [] : branches(project.root);
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/fetch', async request => {
    const project = workflow.project(request.params.id);
    if (project.source === 'directory') throw new Problem(422, '本地文件夹使用目录快照，没有可刷新的基线分支。');
    await git(project.root, ['fetch', '--all'], { timeout: 120_000 });
    return branches(project.root);
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/tasks', request => {
    const value = draftForm.parse(request.body);
    checkAssignments(value.overrides);
    checkHarness(value.harnessId);
    return workflow.draft(request.params.id, value);
  });
  app.put<{ Params: { id: string } }>('/api/tasks/:id', request => {
    const task = workflow.task(request.params.id);
    const value = draftForm.parse(request.body);
    checkAssignments(value.overrides);
    checkHarness(value.harnessId);
    return workflow.draft(task.projectId, value, task.id);
  });
  app.get<{ Params: { id: string } }>('/api/tasks/:id', request => workflow.detail(request.params.id));
  app.get<{ Params: { id: string } }>('/api/tasks/:id/diff', request => workflow.diff(request.params.id));
  app.get<{ Params: { id: string } }>('/api/tasks/:id/patch', async (request, reply) => {
    const patch = await workflow.patch(request.params.id);
    return reply.type('application/octet-stream').header('Content-Disposition', 'attachment; filename="workbench-changes.patch"').send(patch);
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/publish', request => workflow.publish(request.params.id));
  app.post<{ Params: { id: string } }>('/api/tasks/:id/messages', request => {
    const { text } = z.object({ text: required(8000) }).parse(request.body);
    return workflow.addMessage(request.params.id, text);
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/fix-verification', request => workflow.fixVerification(request.params.id));
  app.post<{ Params: { id: string } }>('/api/tasks/:id/approve', request => {
    const { plan, version } = z.object({ plan: required(64_000), version: z.number().int().positive() }).parse(request.body);
    return workflow.approve(request.params.id, plan, version);
  });
  app.post<{ Params: { id: string; approval: string } }>('/api/tasks/:id/approvals/:approval', (request, reply) => {
    const { allow } = z.object({ allow: z.boolean() }).parse(request.body);
    workflow.decide(request.params.id, request.params.approval, allow);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/cancel', request => workflow.cancel(request.params.id));
  app.post<{ Params: { id: string } }>('/api/tasks/:id/retry', request => {
    const { overrides } = z.object({ overrides: assignments.default({}) }).parse(request.body ?? {});
    return workflow.retry(request.params.id, overrides);
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/rework', request => {
    const { reviewId, findings, notes } = z.object({ reviewId: id, findings: z.array(id).max(100), notes: text(12_000) }).parse(request.body);
    return workflow.rework(request.params.id, reviewId, findings, notes);
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/accept', request => {
    const { reviewId } = z.object({ reviewId: id }).parse(request.body);
    return workflow.accept(request.params.id, reviewId);
  });
  app.get<{ Querystring: { after?: string } }>('/api/events', (request, reply) => {
    let cursor = Number(request.headers['last-event-id'] ?? request.query.after ?? store.latestEvent());
    if (!Number.isSafeInteger(cursor) || cursor < 0) cursor = store.latestEvent();
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    response.write(': 已连接\n\n');
    const send = () => {
      if (response.destroyed || response.writableNeedDrain) return;
      for (const event of store.events(cursor)) {
        cursor = event.id;
        if (!response.write(`id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`)) break;
      }
    };
    const timer = setInterval(send, 450);
    const heartbeat = setInterval(() => { if (!response.writableNeedDrain) response.write(': 保持连接\n\n'); }, 15_000);
    const close = () => { clearInterval(timer); clearInterval(heartbeat); streams.delete(close); response.end(); };
    streams.add(close);
    response.on('close', close);
    send();
  });
  if (options.staticRoot) {
    await app.register(fastifyStatic, { root: options.staticRoot, index: ['index.html'] });
  }
  return { app, store, workflow };
}
