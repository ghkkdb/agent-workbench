import { useState } from 'react';
import { BookOpen, Braces, CircleDot, Layers3, Plug, Plus, Search, Settings2 } from 'lucide-react';
import { agentNames, stages, stageNames, type Agent, type HarnessItem, type HarnessProfile } from '../shared.ts';
import { api, Button, Empty, errorText, Field, FormActions, Modal, Notice, PageHeading, Select, useAction } from './ui.tsx';

const kinds = { skill: 'Skill', stdio: 'MCP · STDIO', http: 'MCP · HTTP' } as const;
const renderAgent = (item: HarnessItem) => item.agents.map(agent => agentNames[agent]).join(' · ');
type Refresh = () => Promise<void>;

export function HarnessSelect({ profiles, value, change, inherited }: {
  profiles: HarnessProfile[]; value?: string | null; change: (value: string | null | undefined) => void; inherited: string;
}) {
  return <Field label="工具配置" hint="配置定义方案、实现和评审各自加载的 Skill 与 MCP。">
    <Select value={value === null ? 'none' : value ?? ''} onChange={event =>
      change(event.target.value === 'none' ? null : event.target.value || undefined)}>
      <option value="">{inherited}</option><option value="none">不加载工作台工具</option>
      {profiles.map(profile => <option value={profile.id} key={profile.id}>{profile.name}</option>)}
    </Select>
  </Field>;
}

export function HarnessPage({ items, profiles, defaultId, refresh }: {
  items: HarnessItem[]; profiles: HarnessProfile[]; defaultId: string | null; refresh: Refresh;
}) {
  const [view, setView] = useState<'all' | 'skill' | 'mcp' | 'profiles'>('all');
  const [search, setSearch] = useState('');
  const [item, setItem] = useState<HarnessItem | 'new'>();
  const [profile, setProfile] = useState<HarnessProfile | 'new'>();
  const [setting, setSetting] = useState(false);
  const filtered = items.filter(item => (view === 'all' || (view === 'skill' ? item.kind === 'skill' : item.kind !== 'skill'))
    && `${item.name} ${item.description}`.toLowerCase().includes(search.toLowerCase()));
  return <>
    <PageHeading area="工具与连接" title="工具库" description="集中管理 Skill 和 MCP，再按任务阶段组合使用。"
      actions={<Button variant="primary" onClick={() => view === 'profiles' ? setProfile('new') : setItem('new')}>
        <Plus size={18} />{view === 'profiles' ? '新建配置' : '添加工具'}</Button>} />
    <div className="library-tabs" aria-label="工具类别">
      {([['all', '全部工具'], ['skill', 'Skills'], ['mcp', 'MCP'], ['profiles', '工具配置']] as const).map(([value, label]) =>
        <Button key={value} variant="quiet" aria-pressed={view === value} onClick={() => { setView(value); setSearch(''); }}>{label}</Button>)}
    </div>
    <div className="library-layout">
      <section className="panel">
        <div className="panel-heading"><h2>{view === 'profiles' ? '阶段配置' : view === 'all' ? '已登记工具' : view === 'skill' ? 'Skills' : 'MCP 服务'}</h2>
          {view !== 'profiles' && <label className="search"><Search size={17} /><input aria-label="搜索工具" placeholder="搜索工具"
            value={search} onChange={event => setSearch(event.target.value)} /></label>}</div>
        {view === 'profiles' ? profiles.length ? <div className="list">
          {profiles.map(entry => <button type="button" className="list-row list-button" key={entry.id} onClick={() => setProfile(entry)}>
            <span className="list-icon"><Layers3 size={19} /></span><span className="list-text"><strong>{entry.name}</strong>
              <span>{stages.map(stage => `${stageNames[stage]} ${entry.stages[stage]?.length ?? 0}`).join(' · ')}</span></span>
            {defaultId === entry.id && <span className="tag">工作台默认</span>}
          </button>)}</div> : <Empty icon={<Layers3 size={30} />} title="创建阶段配置"
            description="为方案、实现和评审分别选择工具。"
            action={<Button onClick={() => setProfile('new')}><Plus size={16} />新建配置</Button>} />
          : filtered.length ? <div className="list">{filtered.map(entry =>
            <button type="button" className="list-row list-button library-row" key={entry.id} onClick={() => setItem(entry)}>
              <span className={`list-icon ${entry.kind === 'skill' ? 'icon-green' : 'icon-blue'}`}>
                {entry.kind === 'skill' ? <BookOpen size={19} /> : <Plug size={19} />}</span>
              <span className="list-text"><strong>{entry.name}</strong>
                <span>{entry.description || renderAgent(entry)}</span></span>
              <span className="tag">{kinds[entry.kind]}</span><span className={entry.enabled ? 'state-active' : 'muted'}>
                <CircleDot size={12} />{entry.enabled ? '启用' : '停用'}</span>
            </button>)}</div> : <Empty icon={<Braces size={29} />} title={search ? '没有匹配的工具' : '添加工具开始配置'}
              description={search ? undefined : '可导入 SKILL.md，或登记本机和远程 MCP 服务。'}
              action={!search && <Button onClick={() => setItem('new')}><Plus size={16} />添加工具</Button>} />}
      </section>
      <aside className="panel library-aside">
        <span className="list-icon"><Settings2 size={19} /></span>
        <h2>默认工具配置</h2><strong>{profiles.find(item => item.id === defaultId)?.name ?? '未设置'}</strong>
        <p>项目和任务可以覆盖默认配置。任务发布后可在详情页检查各阶段选定的工具。</p>
        <Button disabled={!profiles.length} onClick={() => setSetting(true)}>设置默认配置</Button>
      </aside>
    </div>
    {item && <ItemEditor initial={item === 'new' ? undefined : item} defaultKind={view === 'mcp' ? 'stdio' : 'skill'}
      refresh={refresh} close={() => setItem(undefined)} />}
    {profile && <ProfileEditor profile={profile === 'new' ? undefined : profile} items={items} refresh={refresh} close={() => setProfile(undefined)} />}
    {setting && <DefaultProfile profiles={profiles} defaultId={defaultId} refresh={refresh} close={() => setSetting(false)} />}
  </>;
}

function ItemEditor({ initial, defaultKind, refresh, close }: {
  initial?: HarnessItem; defaultKind: HarnessItem['kind']; refresh: Refresh; close: () => void;
}) {
  const [kind, setKind] = useState(initial?.kind ?? defaultKind);
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [agents, setAgents] = useState<Agent[]>(initial?.agents ?? ['codex', 'antigravity']);
  const [instructions, setInstructions] = useState(initial?.kind === 'skill' ? initial.instructions : '');
  const [command, setCommand] = useState(initial?.kind === 'stdio' ? initial.command : '');
  const [args, setArgs] = useState(initial?.kind === 'stdio' ? JSON.stringify(initial.args, null, 2) : '[]');
  const [env, setEnv] = useState(initial?.kind === 'stdio' ? initial.envNames.join('\n') : '');
  const [url, setUrl] = useState(initial?.kind === 'http' ? initial.url : '');
  const [tokenEnv, setTokenEnv] = useState(initial?.kind === 'http' ? initial.tokenEnv : '');
  const [result, setResult] = useState<string[]>([]);
  const [imports, setImports] = useState<[string, Record<string, unknown>][]>([]);
  const action = useAction();
  function importServer(id: string) {
    const server = imports.find(([key]) => key === id)?.[1];
    if (!server) return;
    setName(id);
    setResult([]);
    if (typeof server.url === 'string') {
      setKind('http');
      setUrl(server.url);
      setTokenEnv(typeof server.bearer_token_env_var === 'string' ? server.bearer_token_env_var : '');
    } else {
      setKind('stdio');
      setCommand(String(server.command));
      setArgs(JSON.stringify(Array.isArray(server.args) ? server.args : [], null, 2));
      const names = Array.isArray(server.env_vars) ? server.env_vars.filter(value => typeof value === 'string')
        : server.env && typeof server.env === 'object' ? Object.keys(server.env) : [];
      setEnv(names.join('\n'));
    }
  }
  const value = () => {
    const common = { name, description, enabled, agents };
    if (kind === 'skill') return { ...common, kind, instructions };
    if (kind === 'http') return { ...common, kind, url, tokenEnv: tokenEnv.trim() };
    let parameters: unknown;
    try { parameters = JSON.parse(args); } catch { throw new Error('启动参数必须是 JSON 字符串数组，例如 ["server.js", "--stdio"]。'); }
    if (!Array.isArray(parameters) || parameters.some(item => typeof item !== 'string')) throw new Error('启动参数必须是 JSON 字符串数组。');
    return { ...common, kind, command, args: parameters, envNames: env.split(/\r?\n/).map(item => item.trim()).filter(Boolean) };
  };
  return <Modal title={initial ? '编辑工具' : '添加工具'} close={close} wide>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      await api(initial ? `/harness/items/${initial.id}` : '/harness/items', initial ? 'PUT' : 'POST', value());
      await refresh(); close();
    }); }}>
      <div className="form-grid"><Field label="工具类型"><Select value={kind} onChange={event => {
        setKind(event.target.value as HarnessItem['kind']); setResult([]); action.setSuccess(''); action.setError('');
      }}>{Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select></Field>
        <Field label="显示名称"><input required value={name} onChange={event => setName(event.target.value)} maxLength={120} /></Field></div>
      <Field label="说明"><input value={description} onChange={event => setDescription(event.target.value)} maxLength={1000} /></Field>
      {kind !== 'skill' && <>
        <Field label="导入 MCP JSON" hint="支持 mcpServers 格式。不导入 env 和 headers 中的值。">
          <input type="file" accept=".json,application/json" onChange={event => {
            const file = event.target.files?.[0];
            if (!file) return;
            void action.act(async () => {
              if (file.size > 128_000) throw new Error('请导入较小的 MCP 配置文件。');
              const config = JSON.parse(await file.text().then(value => value.replace(/^\uFEFF/, '')));
              const source: unknown = config?.mcpServers;
              if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('JSON 中缺少 mcpServers 对象。');
              const servers = Object.entries(source).filter(([, entry]) => entry && typeof entry === 'object'
                && (typeof entry.command === 'string' || typeof entry.url === 'string'))
                .map(([key, entry]): [string, Record<string, unknown>] => [key,
                  { command: entry.command, url: entry.url, args: entry.args, bearer_token_env_var: entry.bearer_token_env_var,
                    env_vars: entry.env_vars, env: entry.env && typeof entry.env === 'object'
                      ? Object.fromEntries(Object.keys(entry.env).map(name => [name, true])) : null }]);
              if (!servers.length) throw new Error('配置中没有可导入的 STDIO 或 HTTP 服务。');
              setImports(servers);
            }, '已识别 MCP 服务。请选择一项，核对参数后保存。');
          }} /></Field>
        {!!imports.length && <Field label="从文件选择服务"><Select defaultValue="" onChange={event => importServer(event.target.value)}>
          <option value="">请选择</option>{imports.map(([key]) => <option key={key} value={key}>{key}</option>)}
        </Select></Field>}
      </>}
      <fieldset className="check-group"><legend>适用工具</legend>{(['codex', 'antigravity'] as const).map(agent =>
        <label key={agent}><input type="checkbox" checked={agents.includes(agent)} onChange={event =>
          setAgents(event.target.checked ? [...agents, agent] : agents.filter(item => item !== agent))} />{agentNames[agent]}</label>)}
        <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用</label></fieldset>
      {kind === 'skill' && <>
        <Field label="导入 Markdown"><input type="file" accept=".md,text/markdown,text/plain" onChange={event => {
          const file = event.target.files?.[0];
          if (!file) return;
          void action.act(async () => {
            if (file.size > 96_000) throw new Error('请导入较小的 Markdown 文件。');
            const content = await file.text();
            if (content.length > 24_000) throw new Error('正文最多 24,000 字符。');
            const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/m)?.[1];
            setInstructions(content);
            if (!name) setName(frontmatter?.match(/^name:\s*(.+)$/m)?.[1].trim() ?? file.name.replace(/\.md$/i, ''));
            if (!description) setDescription(frontmatter?.match(/^description:\s*(.+)$/m)?.[1].trim() ?? '');
          }, 'Markdown 已读入，可以编辑后保存。');
        }} /></Field>
        <Field label="Skill 正文" hint="可粘贴指令或导入 SKILL.md。运行时将正文交给所选阶段。">
          <textarea required rows={10} maxLength={24_000} value={instructions} onChange={event => setInstructions(event.target.value)} /></Field></>}
      {kind === 'stdio' && <>
        <Field label="可执行文件" hint="填写程序名或绝对路径，程序和参数分别填写。">
          <input required value={command} onChange={event => setCommand(event.target.value)} placeholder="例如 node.exe" /></Field>
        <Field label="启动参数"><textarea required rows={3} value={args} onChange={event => setArgs(event.target.value)}
          placeholder='["D:\\Tools\\server.js"]' /></Field>
        <Field label="环境变量名" hint="每行一个名称，工作台从当前进程读取值。">
          <textarea rows={3} value={env} onChange={event => setEnv(event.target.value)} placeholder="例如 RELAY_DOCS_TOKEN" /></Field></>}
      {kind === 'http' && <>
        <Field label="MCP 地址"><input required value={url} onChange={event => setUrl(event.target.value)} type="url" placeholder="https://example.com/mcp" /></Field>
        <Field label="Bearer Token 环境变量名"><input value={tokenEnv} onChange={event => setTokenEnv(event.target.value)} placeholder="无需认证时留空" /></Field></>}
      <Notice error={action.error} success={action.success} />
      {kind !== 'skill' && <Button disabled={action.busy || !name.trim()} onClick={() => {
        setResult([]);
        void action.act(async () => setResult((await api<{ tools: string[] }>('/harness/probe', 'POST', value())).tools), '连接成功，已读取工具目录。');
      }}><Plug size={16} />测试连接</Button>}
      {!!result.length && <div className="tags tool-results">{result.map(tool => <span key={tool}>{tool}</span>)}</div>}
      <FormActions close={close} busy={action.busy} />
    </form>
  </Modal>;
}

function ProfileEditor({ profile, items, refresh, close }: { profile?: HarnessProfile; items: HarnessItem[]; refresh: Refresh; close: () => void }) {
  const [name, setName] = useState(profile?.name ?? '');
  const [selection, setSelection] = useState<HarnessProfile['stages']>(profile?.stages ?? {});
  const action = useAction();
  return <Modal title={profile ? '编辑工具配置' : '新建工具配置'} close={close} wide>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      await api(profile ? `/harness/profiles/${profile.id}` : '/harness/profiles', profile ? 'PUT' : 'POST', { name, stages: selection });
      await refresh(); close();
    }); }}>
      <Field label="配置名称"><input required value={name} onChange={event => setName(event.target.value)} maxLength={120} /></Field>
      <div className="stage-tools-grid">{stages.map(stage => <fieldset key={stage} className="stage-tool-list">
        <legend>{stageNames[stage]}</legend>{items.length ? items.map(item => {
          const current = selection[stage] ?? [];
          const checked = current.includes(item.id);
          return <label key={item.id} title={renderAgent(item)}>
            <input type="checkbox" checked={checked} disabled={!item.enabled && !checked}
              onChange={event => setSelection({ ...selection, [stage]: event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id) })} />
            <span>{item.name}<small>{kinds[item.kind]}{!item.enabled && ' · 已停用'}</small></span></label>;
        }) : <p>工具库暂无条目。</p>}</fieldset>)}</div>
      <Notice error={action.error} /><FormActions close={close} busy={action.busy} />
    </form>
  </Modal>;
}

function DefaultProfile({ profiles, defaultId, refresh, close }:
  { profiles: HarnessProfile[]; defaultId: string | null; refresh: Refresh; close: () => void }) {
  const [value, setValue] = useState(defaultId);
  const action = useAction();
  return <Modal title="设置默认工具配置" close={close}>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      await api('/harness/default', 'PUT', { profileId: value }); await refresh(); close();
    }); }}>
      <Field label="工具配置"><Select value={value ?? ''} onChange={event => setValue(event.target.value || null)}>
        <option value="">不加载工作台工具</option>
        {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
      </Select></Field>
      <Notice error={action.error} /><FormActions close={close} busy={action.busy} />
    </form>
  </Modal>;
}
