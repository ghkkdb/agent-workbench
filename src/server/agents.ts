import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Agent, Credential, Evidence, HarnessItem, HarnessSnapshot, ModelChoice, ModelProfile, Stage, ToolStatus } from '../shared.ts';
import { cleanEnvironment, message, Problem, processResult, scrub, terminate, Vault } from './system.ts';
import { installedTool } from './tool-path.ts';
import { mcpEnv, mcpName, skillContext } from './harness.ts';

// 两种协议的可选字段随版本变化，仅在适配器边界使用动态对象。
type Wire = Record<string, any>;
type Permission = { title: string; detail: string; allow: boolean };
type LoginState = { state: 'pending' | 'connected' | 'failed'; url?: string; error?: string };
type RunMode = Stage | 'probe';

export interface AgentHooks {
  signal: AbortSignal;
  message: (text: string) => void;
  submitted?: () => void;
  evidence: (item: Evidence) => void;
  permission: (request: Permission) => Promise<boolean>;
  session: (id: string) => void;
}

export interface AgentService {
  catalog(model: ModelProfile, credential: Credential | undefined): Promise<ModelChoice[]>;
  run(model: ModelProfile, credential: Credential | undefined, cwd: string, stage: RunMode,
    prompt: string, hooks: AgentHooks, harness?: HarnessSnapshot): Promise<string>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

class Rpc {
  httpMcp = false;
  private child: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private pending = new Map<number, ReturnType<typeof deferred<Wire>>>();
  private closed = deferred<void>();
  private error?: Error;
  private diagnostics = '';
  private secret?: string;
  private acp: boolean;
  private handler?: (payload: Wire) => void;
  private cancellation?: () => Promise<void> | void;
  private stopping = false;

  constructor(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, acp: boolean, secret?: string) {
    this.secret = secret;
    this.acp = acp;
    this.child = spawn(file, args, { cwd, env, windowsHide: true });
    this.child.stdin.on('error', error => this.fail(error.message));
    this.child.stderr.setEncoding('utf8').on('data', (text: string) => {
      this.diagnostics = (this.diagnostics + text).slice(-5000);
    });
    this.child.on('error', error => this.fail(error.message));
    this.child.on('close', code => {
      this.fail(this.diagnostics.trim() || `工具进程已退出（${code ?? '已终止'}）。`);
      this.closed.resolve();
    });
    createInterface({ input: this.child.stdout }).on('line', line => this.receive(line));
  }

  private receive(line: string): void {
    let payload: Wire;
    try { payload = JSON.parse(line); } catch { return; }
    if (!payload || typeof payload !== 'object') return;
    if (!payload.method && payload.id !== undefined) {
      const request = this.pending.get(payload.id);
      if (payload.error) request?.reject(agentError(scrub(payload.error.message ?? '工具接口返回错误。', this.secret)));
      else request?.resolve(payload.result ?? {});
      return;
    }
    if (this.handler) this.handler(payload);
    else if (payload.id !== undefined) this.unsupported(payload.id);
  }

  private fail(text: string): void {
    if (this.error) return;
    this.error = agentError(scrub(text, this.secret));
    for (const pending of this.pending.values()) pending.reject(this.error);
  }

  private send(payload: Wire): void {
    if (!this.error && this.child.stdin.writable) {
      this.child.stdin.write(JSON.stringify(this.acp ? { jsonrpc: '2.0', ...payload } : payload) + '\n');
    }
  }

  onMessage(handler: (payload: Wire) => void): void { this.handler = handler; }
  onCancel(handler: () => Promise<void> | void): void { this.cancellation = handler; }
  notify(method: string, params: Wire): void { this.send({ method, params }); }
  answer(id: number, result: Wire): void { this.send({ id, result }); }
  unsupported(id: number): void { this.send({ id, error: { code: -32601, message: '工作台未提供此客户端能力。' } }); }

  async call(method: string, params: Wire = {}, timeout = 20_000): Promise<Wire> {
    if (this.error) throw this.error;
    const id = ++this.sequence;
    const request = deferred<Wire>();
    this.pending.set(id, request);
    const timer = setTimeout(() => request.reject(new Problem(504, `工具未及时响应（${method}）。`)), timeout);
    this.send({ id, method, params });
    try { return await request.promise; }
    finally { clearTimeout(timer); this.pending.delete(id); }
  }

  async until<T>(promise: Promise<T>): Promise<T> {
    return Promise.race([promise, this.closed.promise.then(() => {
      throw this.error ?? new Problem(502, '工具进程已退出。');
    })]);
  }

  async stop(cancel = false): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      if (cancel && this.cancellation) {
        try { await Promise.race([this.cancellation(), pause(1200)]); } catch { /* 随后终止进程。 */ }
      }
      this.child.stdin.end();
      if (!(await Promise.race([this.closed.promise.then(() => true), pause(700).then(() => false)]))) {
        terminate(this.child.pid);
      }
    }
    if (!(await Promise.race([this.closed.promise.then(() => true), pause(5000).then(() => false)]))) {
      throw new Problem(502, '无法确认工具进程已经退出。请先在任务管理器检查进程。');
    }
  }
}

function pause(ms: number): Promise<void> {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref(); });
}

function agentError(text: string): Problem {
  const detail = text.trim().slice(-1800);
  if (/quota|rate.limit|429|resource.exhausted|usage limit/i.test(detail)) return new Problem(429, `额度不足或请求受限。\n${detail}`);
  if (/invalid.*(api.?key|credential)|api.?key.*(invalid|expired|not valid)|API_KEY_INVALID/i.test(detail)) return new Problem(401, `API Key 无效或已过期。\n${detail}`);
  if (/401|unauthorized|authenticat|not logged|sign.in/i.test(detail)) return new Problem(401, `账号未登录或授权已失效。\n${detail}`);
  if (/model.{0,35}(not found|unavailable|unsupported|does not exist|no access)|invalid model/i.test(detail)) return new Problem(422, `模型不可用。\n${detail}`);
  return new Problem(502, detail || '工具未返回可用结果。');
}

function configOption(session: Wire, category: string): Wire | undefined {
  return session.configOptions?.find((option: Wire) => option.category === category || option.id === category);
}

function choices(option: Wire | undefined): Wire[] {
  return (option?.options ?? []).flatMap((entry: Wire) => entry.options ?? [entry]);
}

const mcpInitialization = { protocolVersion: '2025-03-26', capabilities: {},
  clientInfo: { name: 'relay-workbench', version: '0.2.0' } };

export async function probeMcp(item: HarnessItem, cwd: string): Promise<string[]> {
  if (item.kind === 'skill') throw new Problem(422, 'Skill 可直接预览正文。');
  const values = mcpEnv(item);
  try {
    if (item.kind === 'stdio') {
      const base = cleanEnvironment();
      const env = Object.fromEntries(Object.entries(base).filter(([key]) =>
        /^(Path|SystemRoot|SYSTEMDRIVE|WINDIR|ComSpec|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(key)));
      const rpc = new Rpc(item.command, item.args, cwd, { ...env, ...values }, true);
      try {
        await rpc.call('initialize', mcpInitialization, 10_000);
        rpc.notify('notifications/initialized', {});
        const result = await rpc.call('tools/list', {}, 10_000);
        return (result.tools ?? []).map((tool: Wire) => String(tool.name));
      } finally { await rpc.stop(); }
    }
    const signal = AbortSignal.timeout(12_000);
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (item.tokenEnv) headers.Authorization = `Bearer ${values[item.tokenEnv]}`;
    const post = async (method: string, params: Wire, id?: number) => {
      const response = await fetch(item.url, { method: 'POST', headers, signal, redirect: 'error',
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Problem(422, `MCP 服务返回 HTTP ${response.status}。`);
      }
      const session = response.headers.get('mcp-session-id');
      if (session) headers['mcp-session-id'] = session;
      if (id === undefined) { await response.body?.cancel(); return {}; }
      const payload = response.headers.get('content-type')?.includes('text/event-stream')
        ? await mcpSseReply(response, id) : await response.json() as Wire;
      if (payload.error) throw new Problem(422, 'MCP 服务拒绝了初始化或工具列表请求。');
      return payload.result ?? {};
    };
    const result = await post('initialize', mcpInitialization, 1);
    headers['mcp-protocol-version'] = result.protocolVersion ?? mcpInitialization.protocolVersion;
    await post('notifications/initialized', {});
    const list = await post('tools/list', {}, 2);
    return (list.tools ?? []).map((tool: Wire) => String(tool.name));
  } catch (error) {
    throw new Problem(422, Object.values(values).reduce((out, secret) => scrub(out, secret), message(error)));
  }
}

async function mcpSseReply(response: Response, id: number): Promise<Wire> {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (reader && text.length < 512_000) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      const frames = text.split(/\r?\n\r?\n/);
      text = frames.pop() ?? '';
      for (const frame of frames) {
        const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
        if (!data) continue;
        const payload = JSON.parse(data) as Wire;
        if (payload.id === id) return payload;
      }
    }
  } finally { await reader?.cancel(); }
  throw new Problem(422, 'MCP 响应中找不到对应的请求结果。');
}

const probeText = '连接诊断。不要调用工具。仅回复 WORKBENCH_OK。';

export class LocalAgents implements AgentService {
  private root: string;
  private vault: Vault;
  private logins = new Map<string, LoginState>();
  private activeLogin = new Map<Agent, string>();
  private pathOverride: (agent: Agent) => string;
  private installations = new Map<string, { until: number; value: Promise<{ path: string; version: string }> }>();

  constructor(root: string, vault: Vault, pathOverride: (agent: Agent) => string = () => '') {
    this.root = root;
    this.vault = vault;
    this.pathOverride = pathOverride;
  }

  async prepare(): Promise<void> {
    await mkdir(this.root, { recursive: true });
  }

  private installation(agent: Agent) {
    const override = this.pathOverride(agent);
    const key = `${agent}:${override}`;
    const cached = this.installations.get(key);
    if (cached && cached.until > Date.now()) return cached.value;
    const value = installedTool(agent, override).catch(error => {
      this.installations.delete(key);
      throw error;
    });
    this.installations.set(key, { until: Date.now() + 30_000, value });
    return value;
  }

  async status(agent: Agent): Promise<ToolStatus> {
    let rpc: Rpc | undefined;
    const state: ToolStatus = { path: null, version: null, override: this.pathOverride(agent), connected: false, account: null };
    try {
      Object.assign(state, await this.installation(agent));
      rpc = await this.open(agent, this.root);
      if (agent === 'codex') {
        const result = await rpc.call('account/read', { refreshToken: false });
        return { ...state, connected: result.account?.type === 'chatgpt', account: result.account?.type === 'chatgpt'
          ? result.account.email ?? 'ChatGPT' : null };
      }
      await rpc.call('session/new', { cwd: this.root, mcpServers: [] });
      return { ...state, connected: true, account: 'Google 登录' };
    } catch (error) {
      return { ...state, error: message(error) };
    } finally { await rpc?.stop().catch(() => {}); }
  }

  loginState(id: string): LoginState {
    const state = this.logins.get(id);
    if (!state) throw new Problem(404, '找不到登录请求。');
    return state;
  }

  async login(agent: Agent): Promise<{ id: string } & LoginState> {
    const existing = this.activeLogin.get(agent);
    if (existing) return { id: existing, ...this.loginState(existing) };
    const id = randomUUID();
    const state: LoginState = { state: 'pending' };
    this.logins.set(id, state);
    this.activeLogin.set(agent, id);
    if (this.logins.size > 30) {
      const oldest = [...this.logins].find(([, entry]) => entry.state !== 'pending');
      if (oldest) this.logins.delete(oldest[0]);
    }
    const launched = deferred<void>();
    void (async () => {
      let rpc: Rpc | undefined;
      try {
        rpc = await this.open(agent, this.root);
        if (agent === 'codex') {
          const completion = deferred<Wire>();
          rpc.onMessage(payload => {
            if (payload.method === 'account/login/completed') completion.resolve(payload.params);
            else if (payload.id !== undefined) rpc?.unsupported(payload.id);
          });
          const response = await rpc.call('account/login/start', { type: 'chatgpt', useHostedLoginSuccessPage: true });
          const url = new URL(response.authUrl);
          if (url.protocol !== 'https:') throw new Problem(502, 'Codex 返回了无法打开的授权地址。');
          state.url = url.href;
          launched.resolve();
          const result = await rpc.until(Promise.race([completion.promise, pause(300_000).then(() => {
            throw new Problem(408, '登录等待超时。');
          })]));
          if (!result.success) throw new Problem(401, result.error ?? 'Codex 登录未完成。');
        } else {
          launched.resolve();
          await rpc.call('authenticate', { methodId: 'oauth-personal' }, 300_000);
          await rpc.call('session/new', { cwd: this.root, mcpServers: [] });
        }
        state.state = 'connected';
      } catch (error) {
        state.state = 'failed';
        state.error = agent === 'antigravity'
          ? `${message(error)}\n也可以在终端运行 agy acp --login，再刷新登录状态。` : message(error);
        launched.resolve();
      } finally {
        delete state.url;
        await rpc?.stop().catch(() => {});
        this.activeLogin.delete(agent);
      }
    })();
    await launched.promise;
    return { id, ...state };
  }

  async catalog(model: ModelProfile, credential: Credential | undefined): Promise<ModelChoice[]> {
    const secret = await this.secret(credential);
    const rpc = await this.open(model.agent, this.root, model, credential, secret);
    try {
      if (model.agent === 'codex') {
        const output: ModelChoice[] = [];
        let cursor: string | null = null;
        do {
          const page = await rpc.call('model/list', { cursor, includeHidden: false, limit: 100 });
          output.push(...(page.data ?? []).map((item: Wire) => ({
            id: item.model, name: item.displayName ?? item.model, default: Boolean(item.isDefault),
            efforts: (item.supportedReasoningEfforts ?? []).map((effort: Wire) => ({
              id: effort.reasoningEffort, name: effort.reasoningEffort,
            })),
          })));
          cursor = page.nextCursor ?? null;
        } while (cursor && output.length < 500);
        return output;
      }
      const session = await rpc.call('session/new', { cwd: this.root, mcpServers: [] });
      const option = configOption(session, 'model');
      if (!option) return (session.models?.availableModels ?? []).map((entry: Wire) => ({
        id: entry.modelId, name: entry.name ?? entry.modelId, default: session.models.currentModelId === entry.modelId, efforts: [],
      }));
      const result: ModelChoice[] = choices(option).map(entry => ({
        id: entry.value, name: entry.name ?? entry.value, default: option.currentValue === entry.value, efforts: [],
      }));
      const requested = result.find(entry => entry.id === model.model) ?? result.find(entry => entry.default);
      if (requested) {
        const configured = requested.default ? session : await rpc.call('session/set_config_option', {
          sessionId: session.sessionId, configId: option.id, value: requested.id,
        });
        requested.efforts = choices(configOption(configured, 'thought_level') ?? configOption(configured, 'effort'))
          .map(item => ({ id: item.value, name: item.name ?? item.value }));
      }
      return result;
    } finally { await rpc.stop(); }
  }

  async run(model: ModelProfile, credential: Credential | undefined, cwd: string, stage: RunMode,
    prompt: string, hooks: AgentHooks, harness?: HarnessSnapshot): Promise<string> {
    const secret = await this.secret(credential);
    hooks.signal.throwIfAborted();
    const items = harness?.items ?? [];
    const secrets = items.flatMap(item => Object.values(mcpEnv(item)));
    const redact = (value: string) => secrets.reduce((out, item) => scrub(out, item), scrub(value, secret));
    const rpc = await this.open(model.agent, cwd, model, credential, secret, items).catch(error => { throw agentError(redact(message(error))); });
    const context = skillContext(items);
    const input = context ? `${prompt}\n\n以下是用户为当前阶段启用的工作方法和工具。遵循当前阶段的权限。\n${context}` : prompt;
    const duration = model.timeout * 1000;
    const abort = () => { void rpc.stop(true).catch(() => {}); };
    hooks.signal.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abort(); }, duration);
    const safeHooks: AgentHooks = {
      ...hooks,
      message: text => hooks.message(redact(text)),
      evidence: item => hooks.evidence({ ...item, command: redact(item.command), output: redact(item.output ?? '') }),
      permission: request => hooks.permission({ ...request, title: redact(request.title), detail: redact(request.detail) }),
    };
    try {
      if (hooks.signal.aborted) abort();
      const raw = model.agent === 'codex'
        ? await this.runCodex(rpc, model, cwd, stage, input, safeHooks)
        : await this.runAgy(rpc, model, cwd, stage, input, safeHooks, items);
      return redact(raw);
    } catch (error) {
      hooks.signal.throwIfAborted();
      if (timedOut) throw new Problem(504, '阶段已达到配置的超时时间，请调整设置后重试。');
      if (model.baseUrl && /404|invalid response|unsupported|decode|deserialize|stream disconnected/i.test(message(error))) {
        throw new Problem(422, `自定义接口未通过 Responses API 验证。\n${message(error)}`);
      }
      if (error instanceof Problem && error.status === 422) throw new Problem(422, redact(error.message));
      throw agentError(redact(message(error)));
    } finally {
      clearTimeout(timer);
      hooks.signal.removeEventListener('abort', abort);
      await rpc.stop();
    }
  }

  async probe(model: ModelProfile, credential: Credential | undefined): Promise<void> {
    if (credential?.kind === 'openai-key') {
      const key = await this.secret(credential);
      // 仅用 401 判断无效凭证。限制模型列表权限的 Key 仍交给实际模型请求验证。
      const header = `Authorization: Bearer ${key}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      // Windows 自带的 curl 使用系统网络设置，认证头只通过标准输入传入。
      const check = await processResult('curl.exe', ['--silent', '--output', 'NUL', '--write-out', '%{http_code}',
        '--max-time', '6', '--config', '-', 'https://api.openai.com/v1/models'],
      { input: `header = "${header}"\n`, timeout: 8000 }).catch(() => undefined);
      if (check?.stdout.trim() === '401') throw new Problem(401, 'OpenAI API Key 无效或已过期。');
    }
    const result = await this.run({ ...model, timeout: Math.min(45, model.timeout) }, credential, this.root, 'probe', probeText, {
      signal: new AbortController().signal, message: () => {}, evidence: () => {}, permission: async () => false, session: () => {},
    });
    if (!result.includes('WORKBENCH_OK')) throw new Problem(422, '模型没有返回预期的诊断结果。');
  }

  private async secret(credential?: Credential): Promise<string | undefined> {
    if (!credential) return undefined;
    if (!credential.enabled) throw new Problem(409, '凭证已停用，请选择其他配置。');
    if (credential.kind.endsWith('-key')) return this.vault.read(credential.id, credential.revision).catch(() => {
      throw new Problem(401, '无法读取该 API Key，请重新保存凭证。');
    });
    return undefined;
  }

  private async open(agent: Agent, cwd: string, model?: ModelProfile, credential?: Credential, secret?: string,
    items: HarnessItem[] = []): Promise<Rpc> {
    const env = cleanEnvironment();
    let args: string[];
    if (agent === 'codex') {
      const settings: string[] = [];
      if (credential?.kind === 'openai-key' || model?.baseUrl) {
        const home = join(this.root, 'codex-api');
        await mkdir(home, { recursive: true });
        env.CODEX_HOME = home;
        settings.push('-c', 'cli_auth_credentials_store="ephemeral"');
      }
      if (model?.baseUrl) {
        settings.push('-c', 'model_provider="workbench_gateway"', '-c', 'model_providers.workbench_gateway.name="Workbench Gateway"',
          '-c', `model_providers.workbench_gateway.base_url=${JSON.stringify(model.baseUrl)}`, '-c',
          'model_providers.workbench_gateway.wire_api="responses"');
        if (secret) {
          settings.push('-c', 'model_providers.workbench_gateway.env_key="WORKBENCH_PROVIDER_KEY"',
            '-c', 'shell_environment_policy.exclude=["WORKBENCH_PROVIDER_KEY"]');
          env.WORKBENCH_PROVIDER_KEY = secret;
        }
      }
      for (const item of items) {
        if (item.kind === 'skill') continue;
        const key = `mcp_servers.${mcpName(item)}`;
        settings.push('-c', `${key}.required=true`, '-c', `${key}.startup_timeout_sec=15`);
        if (item.kind === 'stdio') {
          settings.push('-c', `${key}.command=${JSON.stringify(item.command)}`, '-c', `${key}.args=${JSON.stringify(item.args)}`,
            '-c', `${key}.cwd=${JSON.stringify(cwd)}`, '-c', `${key}.env_vars=${JSON.stringify(item.envNames)}`);
        } else {
          settings.push('-c', `${key}.url=${JSON.stringify(item.url)}`);
          if (item.tokenEnv) settings.push('-c', `${key}.bearer_token_env_var=${JSON.stringify(item.tokenEnv)}`);
        }
      }
      args = ['app-server', '--listen', 'stdio://', ...settings];
    } else {
      args = ['acp', '--sandbox'];
      if (items.some(item => item.kind === 'http')) args.push('--process-per-session');
      if (credential?.kind === 'gemini-key' && secret) {
        const dir = join(this.root, 'agy-api', credential.id);
        await mkdir(dir, { recursive: true });
        env.HOME = dir;
        if (process.platform === 'win32') env.USERPROFILE = dir;
        args.push('--app-data-dir', `workbench-${credential.id}`);
        env.GEMINI_API_KEY = secret;
      }
    }
    const { path } = await this.installation(agent);
    const rpc = new Rpc(path, args, cwd, env, agent === 'antigravity', secret);
    try {
      const clientInfo = { name: 'agent-workbench', title: 'Agent Workbench', version: '0.1.0' };
      if (agent === 'codex') {
        await rpc.call('initialize', { clientInfo });
        rpc.notify('initialized', {});
        if (secret && credential?.kind === 'openai-key') {
          await rpc.call('account/login/start', { type: 'apiKey', apiKey: secret });
          const account = await rpc.call('account/read', { refreshToken: false });
          if (account.account?.type !== 'apiKey') throw new Problem(401, 'Codex 未使用所选 API Key。');
        }
        if (credential?.kind === 'chatgpt') {
          const account = await rpc.call('account/read', { refreshToken: false });
          if (account.account?.type !== 'chatgpt') throw new Problem(401, '请先连接 ChatGPT 订阅。');
        }
      } else {
        const options = await rpc.call('initialize', { clientInfo, protocolVersion: 1, clientCapabilities: {} });
        if (options.protocolVersion !== 1) throw new Problem(422, '当前 Antigravity ACP 协议版本不兼容。');
        rpc.httpMcp = options.agentCapabilities?.mcpCapabilities?.http === true;
        if (credential?.kind === 'gemini-key') {
          await rpc.call('authenticate', { methodId: 'gemini-api-key' });
        }
      }
      return rpc;
    } catch (error) {
      await rpc.stop().catch(() => {});
      throw error;
    }
  }

  private async runCodex(rpc: Rpc, model: ModelProfile, cwd: string, stage: RunMode, prompt: string, hooks: AgentHooks): Promise<string> {
    const finish = deferred<Wire>();
    let chunks = '';
    let final = '';
    let turnId: string | undefined;
    const emit = (value: string) => { if (value) hooks.message(value); };
    rpc.onMessage(payload => {
      const params = payload.params ?? {};
      if (payload.id !== undefined) {
        if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(payload.method)) {
          const options: string[] = params.availableDecisions ?? ['accept', 'decline'];
          const allow = stage === 'implement' && options.includes('accept') && !params.networkApprovalContext
            && !params.additionalPermissions && (params.cwd === undefined || params.cwd === cwd);
          void hooks.permission({
            title: payload.method.includes('command') ? 'Codex 请求执行命令' : 'Codex 请求修改文件',
            detail: JSON.stringify({ command: params.command, cwd: params.cwd ?? cwd, reason: params.reason, network: params.networkApprovalContext }, null, 2),
            allow,
          }).then(accepted => rpc.answer(payload.id, { decision: accepted && allow ? 'accept' : 'decline' }),
            () => rpc.answer(payload.id, { decision: 'decline' }));
        } else rpc.unsupported(payload.id);
      } else if (payload.method === 'turn/started') {
        turnId = params.turn?.id;
      } else if (payload.method === 'item/agentMessage/delta') {
        chunks += params.delta ?? '';
      } else if (payload.method === 'item/started' && params.item?.type === 'commandExecution') {
        emit(`正在执行：${params.item.command ?? '命令'}`);
      } else if (payload.method === 'item/completed') {
        const item = params.item ?? {};
        if (item.type === 'agentMessage') { final = item.text ?? ''; chunks = ''; emit(final); }
        if (item.type === 'mcpToolCall') emit(`MCP · ${item.server ?? ''} · ${item.tool ?? ''} · ${item.status ?? '已返回'}`);
        if (item.type === 'commandExecution') hooks.evidence({
          command: item.command ?? '命令', status: item.status ?? 'unknown', exitCode: item.exitCode ?? undefined,
          output: item.aggregatedOutput?.slice(-3500),
        });
      } else if (payload.method === 'turn/completed') finish.resolve(params.turn ?? {});
      else if (payload.method === 'error' && params.willRetry !== true && params.error?.message) emit(params.error.message);
    });
    const writable = stage === 'implement';
    const thread = await rpc.call('thread/start', { cwd, ...(model.model && { model: model.model }),
      approvalPolicy: stage === 'probe' ? 'never' : 'on-request', sandbox: writable ? 'workspace-write' : 'read-only', ephemeral: true });
    const threadId: string = thread.thread.id;
    hooks.session(threadId);
    rpc.onCancel(() => turnId ? rpc.call('turn/interrupt', { threadId, turnId }, 1000).then(() => {}) : undefined);
    const response = await rpc.call('turn/start', {
      threadId, cwd, input: [{ type: 'text', text: prompt }],
      ...(model.effort && { effort: model.effort }),
    });
    turnId ??= response.turn?.id;
    hooks.submitted?.();
    const result = await rpc.until(finish.promise);
    if (result.status !== 'completed') throw agentError(result.error?.message ?? `Codex 阶段未完成（${result.status}）。`);
    return (final || chunks).trim();
  }

  private async runAgy(rpc: Rpc, model: ModelProfile, cwd: string, stage: RunMode, prompt: string, hooks: AgentHooks, items: HarnessItem[]): Promise<string> {
    const mcpServers = items.flatMap<Wire>(item => {
      if (item.kind === 'skill') return [];
      const name = mcpName(item);
      const values = mcpEnv(item);
      if (item.kind === 'stdio') return [{ name, command: item.command, args: item.args,
        env: Object.entries(values).map(([name, value]) => ({ name, value })) }];
      if (!rpc.httpMcp) throw new Problem(422, '当前 Antigravity ACP 未声明支持 HTTP MCP。请升级 CLI 或为该阶段使用 STDIO。');
      return [{ type: 'http', name, url: item.url,
        headers: item.tokenEnv ? [{ name: 'Authorization', value: `Bearer ${values[item.tokenEnv]}` }] : [] }];
    });
    const session = await rpc.call('session/new', { cwd, mcpServers });
    const sessionId: string = session.sessionId;
    hooks.session(sessionId);
    let config = session;
    const set = async (option: Wire, value: string) => {
      if (option.currentValue !== value) config = await rpc.call('session/set_config_option', { sessionId, configId: option.id, value });
    };
    const modelOption = configOption(config, 'model');
    if (modelOption && model.model) {
      if (!choices(modelOption).some(item => item.value === model.model)) throw new Problem(422, 'Antigravity 模型不可用。');
      await set(modelOption, model.model);
    } else if (model.model && model.model !== session.models?.currentModelId) {
      if (!session.models?.availableModels?.some((item: Wire) => item.modelId === model.model)) {
        throw new Problem(422, 'Antigravity 模型不可用。');
      }
      await rpc.call('session/set_model', { sessionId, modelId: model.model });
    }
    const effortOption = configOption(config, 'thought_level') ?? configOption(config, 'effort');
    if (model.effort) {
      if (!effortOption || !choices(effortOption).some(item => item.value === model.effort)) throw new Problem(422, '模型不支持所选推理强度。');
      await set(effortOption, model.effort);
    }
    const modeOption = configOption(config, 'mode');
    const editMode = choices(modeOption).some(item => item.value === 'accept-edits')
      || session.modes?.availableModes?.some((item: Wire) => item.id === 'accept-edits');
    const mode = stage === 'implement' ? editMode ? 'accept-edits' : 'default' : 'plan';
    if (modeOption && choices(modeOption).some(item => item.value === mode)) await set(modeOption, mode);
    else if (session.modes?.availableModes?.some((item: Wire) => item.id === mode)) await rpc.call('session/set_mode', { sessionId, modeId: mode });
    else if (stage !== 'probe') throw new Problem(422, `Antigravity 未提供阶段要求的 ${mode} 模式。`);
    let final = '';
    const toolCalls = new Map<string, Wire>();
    const pending = new Set<number>();
    rpc.onCancel(() => {
      rpc.notify('session/cancel', { sessionId });
      for (const id of pending) rpc.answer(id, { outcome: { outcome: 'cancelled' } });
      pending.clear();
    });
    rpc.onMessage(payload => {
      const params = payload.params ?? {};
      if (payload.method === 'session/request_permission' && payload.id !== undefined) {
        const allowedOption = params.options?.find((option: Wire) => option.kind === 'allow_once');
        const reject = params.options?.find((option: Wire) => option.kind === 'reject_once');
        const tool = params.toolCall ?? {};
        const isManagedMcp = typeof tool.title === 'string' && !['execute', 'terminal', 'edit', 'delete', 'move'].includes(tool.kind)
          && !tool.rawInput?.CommandLine && !tool.rawInput?.command && items.some(item => item.kind !== 'skill'
            && tool.title.startsWith(`Run mcp_${mcpName(item)}_`));
        const allow = Boolean(allowedOption) && (stage === 'implement' || (stage !== 'probe' && isManagedMcp));
        pending.add(payload.id);
        const reply = (accepted: boolean) => {
          if (!pending.delete(payload.id)) return;
          const selected = accepted && allow ? allowedOption : reject;
          rpc.answer(payload.id, { outcome: selected
            ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' } });
        };
        void hooks.permission({
          title: tool.title ?? 'Antigravity 请求工具权限',
          detail: JSON.stringify({ cwd, input: tool.rawInput, locations: tool.locations }, null, 2), allow,
        }).then(reply, () => reply(false));
      } else if (payload.id !== undefined) rpc.unsupported(payload.id);
      else if (payload.method === 'session/update') {
        const update = params.update ?? {};
        if (['user_message_chunk', 'agent_message_chunk', 'tool_call'].includes(update.sessionUpdate)) hooks.submitted?.();
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') final += update.content.text ?? '';
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          const item = { ...toolCalls.get(update.toolCallId), ...update };
          toolCalls.set(update.toolCallId, item);
          if (update.sessionUpdate === 'tool_call' && item.title) hooks.message(`正在处理：${item.title}`);
          if (['completed', 'failed'].includes(update.status) && ['execute', 'terminal'].includes(item.kind)) {
            const input = item.rawInput ?? {};
            const output = item.rawOutput ?? {};
            const command = [input.command, input.CommandLine, item.title].find(value => typeof value === 'string') ?? '命令';
            const exitCode = output.exitCode ?? output.exit_code;
            hooks.evidence({ command, status: update.status,
              exitCode: typeof exitCode === 'number' ? exitCode : undefined,
              output: (typeof output === 'string' ? output : JSON.stringify(output)).slice(-3500) });
          }
        }
      }
    });
    const result = await rpc.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, model.timeout * 1000 + 1000);
    hooks.submitted?.();
    if (result.stopReason !== 'end_turn') throw agentError(`Antigravity 未完成回复（${result.stopReason}）。`);
    if (/^\s*\u26a0\ufe0f?\s*(agent executor|authentication|error)|^\s*agent executor error/i.test(final)) {
      throw agentError(final);
    }
    if (final) hooks.message(final);
    return final.trim();
  }
}
