import { useEffect, useState } from 'react';
import { Boxes, ChevronRight, CircleCheck, FlaskConical, KeyRound, Plus, RefreshCw, Settings2, Terminal } from 'lucide-react';
import { agentNames, credentialNames, type Agent, type Assignments, type Credential, type CredentialKind, type ModelChoice, type ModelProfile, type ToolStatus } from '../shared.ts';
import { api, AssignFields, Button, Empty, errorText, Field, FormActions, formatTime, Modal, Notice, PageHeading, Select, useAction } from './ui.tsx';

type Login = { id: string; state: 'pending' | 'connected' | 'failed'; url?: string; error?: string };
type Refresh = () => Promise<void>;
const credentialKinds: CredentialKind[] = ['openai-key', 'gemini-key', 'gateway-key'];

export function Credentials({ credentials, models, refresh }: { credentials: Credential[]; models: ModelProfile[]; refresh: Refresh }) {
  const [tools, setTools] = useState<Partial<Record<Agent, ToolStatus>>>({});
  const [editor, setEditor] = useState<Credential | 'new'>();
  const [test, setTest] = useState<Credential>();
  const [login, setLogin] = useState<{ agent: Agent; data: Login }>();
  const [pathEditor, setPathEditor] = useState<Agent>();
  const action = useAction();
  const refreshTools = () => api<Record<Agent, ToolStatus>>('/tools').then(setTools);
  useEffect(() => { void refreshTools().catch(error => action.setError(errorText(error))); }, [action.setError]);
  useEffect(() => {
    if (!login || login.data.state !== 'pending') return;
    let active = true;
    const timer = setInterval(() => {
      void api<Login>(`/login/${login.data.id}`).then(data => {
        if (!active || data.state === 'pending') return;
        setLogin({ agent: login.agent, data: { ...data, id: login.data.id } });
        if (data.state === 'connected') void refreshTools().catch(error => action.setError(errorText(error)));
      }, error => { if (active) action.setError(errorText(error)); });
    }, 1300);
    return () => { active = false; clearInterval(timer); };
  }, [login, action.setError]);
  return <>
    <PageHeading title="账号与凭证" area="工具与连接" description="查看本机工具、订阅登录和项目可选的 API Key。"
      actions={<Button variant="primary" onClick={() => setEditor('new')}><Plus size={18} />添加 API Key</Button>} />
    <Notice error={action.error} success={action.success} />
    <section className="panel section-gap"><div className="panel-heading"><h2>本机工具与登录</h2>
      <Button onClick={() => void action.act(refreshTools)} disabled={action.busy}><RefreshCw size={16} />刷新状态</Button></div>
      <div className="tool-grid">{(['codex', 'antigravity'] as const).map(agent => {
        const tool = tools[agent];
        return <article key={agent} className="tool-card">
          <span className={`stat-icon ${agent === 'codex' ? 'icon-green' : 'icon-blue'}`}><Terminal size={20} /></span>
          <div><h3>{agentNames[agent]}</h3>
            <p>{tool?.connected ? tool.account : agent === 'codex' ? 'ChatGPT 订阅' : 'Google 账号'}</p>
            <span className={tool?.connected ? 'connection-state connected' : 'connection-state'}>{tool?.connected && <CircleCheck size={15} />}
              {tool ? tool.connected ? '已连接' : tool.path ? '未登录' : '工具不可用' : '正在检查'}</span>
            {tool?.version && <span className="tool-version">{tool.version}</span>}
            {tool?.path && <code className="tool-path" title={tool.path}>{tool.path}</code>}
            {tool?.error && <p className="small tool-error">{tool.error}</p>}
          </div>
          <div className="tool-login toolbar"><Button disabled={!tool?.path || action.busy || (login?.agent === agent && login.data.state === 'pending')}
            onClick={() => void action.act(async () => setLogin({ agent, data: await api<Login>(`/tools/${agent}/login`, 'POST') }))}>
            {tool?.connected ? '重新连接' : '连接账号'}</Button>
            <Button variant="quiet" onClick={() => setPathEditor(agent)}><Settings2 size={16} />配置路径</Button></div>
        </article>;
      })}</div>
      {login && <div className="login-status">
        <Notice error={login.data.error} success={login.data.state === 'connected' ? '登录成功。' : undefined} />
        {login.data.state === 'pending' && (login.data.url
          ? <a className="button button-primary" href={login.data.url} target="_blank" rel="noreferrer">打开 {agentNames[login.agent]} 官方授权</a>
          : <p>等待在官方登录界面完成授权。如果窗口没有打开，可在终端运行 <code>agy acp --login</code>。</p>)}
      </div>}
    </section>
    <section className="panel"><div className="panel-heading"><h2>API Key</h2></div>
      {!credentials.some(item => item.kind.endsWith('-key')) ? <Empty icon={<KeyRound size={28} />} title="还没有保存 API Key"
        description="使用订阅账号即可配置模型。添加 API Key 后，可为不同项目选择独立凭证。" />
        : <div className="list">{credentials.filter(item => item.kind.endsWith('-key')).map(item =>
          <div className="list-row" key={item.id}><span className="list-icon"><KeyRound size={19} /></span>
            <div className="list-text"><strong>{item.name}</strong><span>{credentialNames[item.kind]} · {item.enabled ? '已启用' : '已停用'} · {models.filter(model => model.credentialId === item.id).length} 个模型配置</span></div>
            <Button disabled={!item.enabled} onClick={() => setTest(item)}><FlaskConical size={16} />测试</Button>
            <Button onClick={() => setEditor(item)}>管理</Button></div>)}</div>}
    </section>
    {editor && <CredentialEditor item={editor === 'new' ? undefined : editor} refresh={refresh} close={() => setEditor(undefined)} />}
    {test && <CredentialTest item={test} models={models} close={() => setTest(undefined)} />}
    {pathEditor && <ToolPathEditor agent={pathEditor} status={tools[pathEditor]} close={() => setPathEditor(undefined)}
      saved={status => setTools({ ...tools, [pathEditor]: status })} />}
  </>;
}

function ToolPathEditor({ agent, status, saved, close }: { agent: Agent; status?: ToolStatus; saved: (status: ToolStatus) => void; close: () => void }) {
  const [path, setPath] = useState(status?.override ?? '');
  const action = useAction();
  return <Modal title={`配置 ${agentNames[agent]} 路径`} description="留空使用自动检测。保存后立即生效。" close={close}>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      saved(await api<ToolStatus>(`/tools/${agent}/path`, 'PUT', { path })); close();
    }); }}>
      <Field label="可执行文件绝对路径"><input value={path} onChange={event => setPath(event.target.value)}
        placeholder={status?.path ?? (agent === 'codex' ? 'C:\\...\\codex.exe' : 'C:\\...\\agy.exe')} /></Field>
      <Notice error={action.error} /><FormActions close={close} busy={action.busy} />
    </form>
  </Modal>;
}

function CredentialEditor({ item, refresh, close }: { item?: Credential; refresh: Refresh; close: () => void }) {
  const [name, setName] = useState(item?.name ?? '');
  const [secret, setSecret] = useState('');
  const [kind, setKind] = useState(item?.kind ?? 'openai-key');
  const action = useAction();
  return <Modal title={item ? '管理 API Key' : '添加 API Key'} close={close}
    description={item ? '可以修改名称、替换密钥或停用该凭证。' : '密钥由当前 Windows 用户加密保存。'}>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      await api(item ? `/credentials/${item.id}` : '/credentials', item ? 'PATCH' : 'POST',
        { name, ...(item ? {} : { kind }), ...(secret ? { secret } : {}) });
      setSecret(''); await refresh(); close();
    }); }}>
      {!item && <Field label="凭证类型"><Select value={kind} onChange={event => setKind(event.target.value as CredentialKind)}>
        {credentialKinds.map(value => <option key={value} value={value}>{credentialNames[value]}</option>)}</Select></Field>}
      <Field label="显示名称"><input required maxLength={120} value={name} onChange={event => setName(event.target.value)} placeholder="例如 项目 A" /></Field>
      <Field label={item ? '新的 API Key' : 'API Key'} hint={item ? '留空时保留现有密钥。' : undefined}>
        <input required={!item} type="password" autoComplete="new-password" value={secret} onChange={event => setSecret(event.target.value)} /></Field>
      <Notice error={action.error} />
      {item && <Button variant={item.enabled ? 'danger' : 'secondary'} disabled={action.busy}
        onClick={() => void action.act(async () => {
          await api(`/credentials/${item.id}`, 'PATCH', { enabled: !item.enabled }); await refresh(); close();
        })}>{item.enabled ? '停用凭证' : '启用凭证'}</Button>}
      <FormActions close={close} busy={action.busy} />
    </form>
  </Modal>;
}

function CredentialTest({ item, models, close }: { item: Credential; models: ModelProfile[]; close: () => void }) {
  const compatible = models.filter(model => model.credentialId === item.id);
  const [selected, setSelected] = useState(compatible[0]?.id ?? '');
  const action = useAction();
  return <Modal title="测试凭证" description={item.name} close={close}>
    {compatible.length ? <form onSubmit={event => { event.preventDefault(); void action.act(
      () => api('/credentials/probe', 'POST', { id: item.id, model: compatible.find(model => model.id === selected) }),
      '连接成功，模型已响应。'); }}>
      <Field label="用于测试的模型"><Select value={selected} onChange={event => setSelected(event.target.value)}>
        {compatible.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}</Select></Field>
      <Notice error={action.error} success={action.success} /><FormActions close={close} busy={action.busy} label="发送诊断请求" />
    </form> : <div className="form-actions"><p>请先在模型配置页为此凭证配置并测试一个模型。</p>
      <a className="button button-primary" href="#/models" onClick={close}>前往模型配置</a></div>}
  </Modal>;
}

export function Models({ models, credentials, defaults, refresh }:
  { models: ModelProfile[]; credentials: Credential[]; defaults: Assignments; refresh: Refresh }) {
  const [editor, setEditor] = useState<ModelProfile | 'new'>();
  const [assigning, setAssigning] = useState(false);
  return <>
    <PageHeading title="模型配置" area="设置" description="选择模型和凭证，按方案、实现和评审阶段分配。"
      actions={<Button variant="primary" onClick={() => setEditor('new')}><Plus size={18} />添加模型配置</Button>} />
    <section className="panel section-gap">
      <div className="panel-heading"><h2>工作台默认分工</h2><Button onClick={() => setAssigning(true)}><Settings2 size={16} />编辑默认分工</Button></div>
      <div className="assignment-summary">{(['plan', 'implement', 'review'] as const).map((stage, index) => {
        const match = models.find(model => model.id === defaults[stage]);
        return <article key={stage}><span>{['方案', '实现', '评审'][index]}</span>
          <strong>{match?.name ?? '未配置'}</strong><small>{match ? agentNames[match.agent] : index === 1 ? '推荐 Codex' : '推荐 Antigravity'}</small></article>;
      })}</div>
    </section>
    <section className="panel"><div className="panel-heading"><h2>已保存的配置</h2></div>
      {!models.length ? <Empty icon={<Boxes size={30} />} title="添加可复用的模型配置" description="使用已连接的账号拉取模型列表，或为 Codex 填写自定义接口。"
        action={<Button onClick={() => setEditor('new')}><Plus size={16} />添加模型配置</Button>} />
      : <div className="list">{models.map(model => <button className="list-row list-button" type="button" key={model.id} onClick={() => setEditor(model)}>
        <span className={`list-icon ${model.agent === 'codex' ? 'icon-green' : 'icon-blue'}`}><Boxes size={20} /></span>
        <span className="list-text"><strong>{model.name}</strong><span>{agentNames[model.agent]} · {model.model} · {credentials.find(item => item.id === model.credentialId)?.name ?? '自定义接口'}</span></span>
        <span className="muted hide-small">{model.verifiedAt ? `已验证 ${formatTime(model.verifiedAt)}` : model.baseUrl ? '待重新验证' : '尚未测试'}</span>
        <ChevronRight size={18} /></button>)}</div>}
    </section>
    {editor && <ModelEditor model={editor === 'new' ? undefined : editor} credentials={credentials} refresh={refresh} close={() => setEditor(undefined)} />}
    {assigning && <DefaultEditor defaults={defaults} models={models} refresh={refresh} close={() => setAssigning(false)} />}
  </>;
}

function DefaultEditor({ defaults, models, refresh, close }: { defaults: Assignments; models: ModelProfile[]; refresh: Refresh; close: () => void }) {
  const [value, setValue] = useState(defaults);
  const action = useAction();
  return <Modal title="工作台默认分工" description="项目或任务可为各阶段覆盖模型。" close={close} wide>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      await api('/defaults', 'PUT', value); await refresh(); close();
    }); }}>
      <AssignFields values={value} models={models} onChange={setValue} label="未配置" />
      <Notice error={action.error} /><FormActions close={close} busy={action.busy} />
    </form>
  </Modal>;
}

function ModelEditor({ model, credentials, refresh, close }: { model?: ModelProfile; credentials: Credential[]; refresh: Refresh; close: () => void }) {
  const [input, setInput] = useState(model ?? { name: '', agent: 'codex', credentialId: 'chatgpt', model: '', effort: null, baseUrl: null, timeout: 900 } as ModelProfile);
  const [custom, setCustom] = useState(Boolean(model?.baseUrl));
  const [catalog, setCatalog] = useState<ModelChoice[]>([]);
  const [loaded, setLoaded] = useState(false);
  const action = useAction();
  const compatible = credentials.filter(item => item.enabled && (custom ? item.kind === 'gateway-key'
    : input.agent === 'codex' ? ['chatgpt', 'openai-key'].includes(item.kind) : ['google', 'gemini-key'].includes(item.kind)));
  const profile = (catalogRequest = false) => ({ ...input, name: input.name || (catalogRequest ? '模型发现' : ''), baseUrl: custom ? input.baseUrl : null });
  const discover = async (value?: string) => {
    const result = await api<ModelChoice[]>('/models/catalog', 'POST', { ...profile(true), model: value ?? input.model });
    setCatalog(result);
    setLoaded(true);
    if (!input.model && value === undefined) setInput(current => ({ ...current, model: result.find(item => item.default)?.id ?? result[0]?.id ?? '' }));
  };
  const reset = (patch: Partial<ModelProfile>) => {
    setInput({ ...input, model: '', effort: null, ...patch });
    setCatalog([]); setLoaded(false); action.setSuccess(''); action.setError('');
  };
  const current = catalog.find(item => item.id === input.model);
  return <Modal title={model ? '编辑模型配置' : '添加模型配置'} close={close} wide>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      await api(model ? `/models/${model.id}` : '/models', model ? 'PUT' : 'POST', profile());
      await refresh(); close();
    }); }}>
      <Field label="配置名称"><input required value={input.name} onChange={event => setInput({ ...input, name: event.target.value })}
        placeholder="例如 代码评审" maxLength={120} /></Field>
      <div className="form-grid">
        <Field label="执行工具"><Select value={input.agent} onChange={event => {
          const value = event.target.value as Agent; setCustom(false);
          reset({ agent: value, credentialId: value === 'codex' ? 'chatgpt' : 'google', baseUrl: null });
        }}><option value="codex">Codex</option><option value="antigravity">Antigravity</option></Select></Field>
        {input.agent === 'codex' && <Field label="模型来源"><Select value={custom ? 'custom' : 'official'} onChange={event => {
          const value = event.target.value === 'custom'; setCustom(value);
          reset({ credentialId: value ? null : 'chatgpt', baseUrl: null });
        }}><option value="official">账号模型</option><option value="custom">自定义 Responses 接口</option></Select></Field>}
      </div>
      <div className="form-grid"><Field label="凭证"><Select value={input.credentialId ?? ''} required={!custom}
        onChange={event => reset({ credentialId: event.target.value || null })}>
        <option value="">{custom ? '无密钥' : '请选择凭证'}</option>
        {compatible.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></Field>
        {!custom && <Button className="align-end" disabled={action.busy || !input.credentialId}
          onClick={() => void action.act(() => discover())}><RefreshCw size={16} />刷新可用模型</Button>}</div>
      {custom && <Field label="Base URL" hint="例如 https://gateway.example.com/v1，接口需支持 Responses API。">
        <input required value={input.baseUrl ?? ''} onChange={event => { setInput({ ...input, baseUrl: event.target.value }); action.setSuccess(''); }} /></Field>}
      <div className="form-grid">
        <Field label="模型 ID" hint={!custom && !loaded && !model ? '先刷新账号可用模型。' : undefined}>
          {custom ? <input required value={input.model} onChange={event => setInput({ ...input, model: event.target.value })} />
          : <Select required value={input.model} onChange={event => {
            const selection = event.target.value;
            setInput({ ...input, model: selection, effort: null });
            if (input.agent === 'antigravity' && selection) void action.act(() => discover(selection));
          }}><option value="">请选择模型</option>
            {input.model && !current && <option value={input.model}>{input.model}</option>}
            {catalog.map(item => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}
          </Select>}</Field>
        <Field label="推理强度" hint={custom ? '自定义模型沿用接口默认值。' : undefined}><Select value={input.effort ?? ''}
          onChange={event => setInput({ ...input, effort: event.target.value || null })} disabled={custom}>
          <option value="">模型默认</option>
          {input.effort && !current?.efforts.some(item => item.id === input.effort) && <option value={input.effort}>{input.effort}</option>}
          {current?.efforts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></Field>
      </div>
      <Field label="阶段超时（秒）"><input type="number" required min={15} max={7200} value={input.timeout}
        onChange={event => setInput({ ...input, timeout: Number(event.target.value) })} /></Field>
      <Notice error={action.error} success={action.success || (loaded && !catalog.length ? '账号没有返回可用模型。' : '')} />
      <Button disabled={action.busy || !input.name || !input.model || (custom && !input.baseUrl)}
        onClick={() => void action.act(() => api('/models/probe', 'POST', profile()), '连接成功，模型已响应。')}><FlaskConical size={16} />测试连接</Button>
      <FormActions close={close} busy={action.busy} />
    </form>
  </Modal>;
}
