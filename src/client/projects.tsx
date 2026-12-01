import { useEffect, useState } from 'react';
import { Archive, ArrowUpRight, CircleCheck, Folder, FolderGit2, GitBranch, ListChecks, MessageSquarePlus, Plus, RefreshCw, Search, Settings2, Workflow } from 'lucide-react';
import { defaultProjectId, type Assignments, type HarnessProfile, type ModelProfile, type Project, type Task, type TaskStatus, type Template } from '../shared.ts';
import { HarnessSelect } from './harness.tsx';
import { api, AssignFields, Button, Empty, errorText, Field, FormActions, formatTime, Modal, Notice, PageHeading, refName, Select, Status, useAction } from './ui.tsx';

type Close = () => void;
const initialDraft = { title: '', description: '', criteria: '', context: '', priority: 'normal' as Task['priority'], tags: [], overrides: {}, baseRef: null as string | null };

export function Projects({ projects, tasks, add }: { projects: Project[]; tasks: Task[]; add: () => void }) {
  const [search, setSearch] = useState('');
  const [archived, setArchived] = useState(false);
  const filtered = projects.filter(project => project.archived === archived
    && `${project.name} ${project.root}`.toLowerCase().includes(search.toLowerCase()));
  const running = tasks.filter(task => ['queued', 'running', 'permission'].includes(task.status)).length;
  return <>
    <PageHeading area="工作区" title="项目" description="添加本地文件夹或 Git 仓库，管理两个工具的协作任务。"
      actions={<Button variant="primary" onClick={add}><Plus size={18} />添加项目</Button>} />
    <div className="stats">
      <article><span className="stat-icon icon-green"><FolderGit2 size={21} /></span><div><span>活跃项目</span><strong>{projects.filter(item => !item.archived).length}</strong></div></article>
      <article><span className="stat-icon icon-blue"><Workflow size={21} /></span><div><span>执行中</span><strong>{running}</strong></div></article>
      <article><span className="stat-icon icon-sand"><CircleCheck size={21} /></span><div><span>待验收</span><strong>{tasks.filter(task => task.status === 'acceptance').length}</strong></div></article>
    </div>
    <section className="panel projects-panel">
      <div className="panel-heading"><h2>项目列表</h2><div className="toolbar">
        <label className="search"><Search size={17} /><input aria-label="搜索项目" placeholder="搜索项目" value={search} onChange={event => setSearch(event.target.value)} /></label>
        <Button variant={archived ? 'secondary' : 'quiet'} aria-pressed={archived} onClick={() => setArchived(!archived)}><Archive size={16} />{archived ? '显示活跃项目' : '已归档'}</Button>
      </div></div>
      {filtered.length === 0 ? <Empty icon={<FolderGit2 size={31} />} title={search ? '没有匹配的项目' : archived ? '暂无已归档项目' : '添加你的第一个项目'}
        description={!search && !archived ? '直接添加本机文件夹，或从远程地址克隆仓库。' : undefined}
        action={!search && !archived && <Button onClick={add}><Plus size={17} />添加项目</Button>} />
        : <div className="repository-list">{filtered.map(project => {
          const related = tasks.filter(task => task.projectId === project.id);
          const active = related.filter(task => !['draft', 'completed', 'cancelled'].includes(task.status)).length;
          const lastRun = related.filter(task => task.stage).map(task => task.updatedAt).sort().at(-1);
          return <a className="repository-row" key={project.id} href={`#/project/${project.id}`}>
            <span className="repository-icon"><FolderGit2 size={22} /></span>
            <div className="repository-name"><strong>{project.name}</strong><span title={project.root}>{project.root}</span></div>
            <ProjectSource project={project} />
            <span className="repo-count">{active} 项待处理</span>
            <span className="repo-time">{lastRun ? formatTime(lastRun) : '暂无运行'}</span><ArrowUpRight size={18} />
          </a>;
        })}</div>}
    </section>
  </>;
}

function ProjectSource({ project }: { project: Project }) {
  if (project.source === 'directory') return <span className="branch"><Folder size={15} />本地文件夹</span>;
  return <span className="branch"><GitBranch size={15} />{refName(project.baseRef)}</span>;
}

export function ProjectCreate({ close, refresh }: { close: Close; refresh: () => Promise<void> }) {
  const [mode, setMode] = useState<'import' | 'clone'>('import');
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
  const [remote, setRemote] = useState('');
  const action = useAction();
  return <Modal title="添加项目" close={close}>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      const project = await api<Project>('/projects', 'POST', { mode, name, root, ...(mode === 'clone' ? { remote } : {}) });
      await refresh();
      close();
      location.hash = `#/project/${project.id}`;
    }); }}>
      <div className="segments"><Button aria-pressed={mode === 'import'} onClick={() => setMode('import')}>添加本地文件夹</Button>
        <Button aria-pressed={mode === 'clone'} onClick={() => setMode('clone')}>克隆远程仓库</Button></div>
      {mode === 'clone' && <Field label="远程 Git 地址" hint="支持 HTTPS 和 SSH，使用现有的 Git 登录。">
        <input required value={remote} onChange={event => setRemote(event.target.value)} placeholder="https://git.example.com/team/repo.git" /></Field>}
      <Field label={mode === 'clone' ? '克隆目录' : '本地文件夹路径'}
        hint={mode === 'clone' ? '输入一个尚不存在的新目录。' : '输入绝对路径。普通文件夹和还没有提交的仓库都可以添加。'}>
        <input required value={root} onChange={event => setRoot(event.target.value)} placeholder="D:\\Projects\\my-app" /></Field>
      <Field label="项目名称"><input value={name} onChange={event => setName(event.target.value)} placeholder="留空时使用目录名" maxLength={120} /></Field>
      <Notice error={action.error} /><FormActions close={close} busy={action.busy} label={mode === 'clone' ? '克隆并添加' : '添加项目'} />
    </form>
  </Modal>;
}

const columns: { title: string; statuses: TaskStatus[] }[] = [
  { title: '草稿与排队', statuses: ['draft', 'queued'] },
  { title: '执行中', statuses: ['running'] },
  { title: '待处理', statuses: ['plan-approval', 'permission', 'acceptance', 'failed', 'cancelled', 'interrupted'] },
  { title: '已完成', statuses: ['completed'] },
];
const priorityLabels = { normal: '普通', high: '高优先级', low: '低优先级' };

export function Board({ project, projects, tasks, models, harnessProfiles, refresh }:
  { project?: Project; projects: Project[]; tasks: Task[]; models: ModelProfile[]; harnessProfiles: HarnessProfile[]; refresh: () => Promise<void> }) {
  const [create, setCreate] = useState(false);
  const [settings, setSettings] = useState(false);
  const [filter, setFilter] = useState({ search: '', status: '', priority: '', tag: '' });
  const source = project ? tasks.filter(task => task.projectId === project.id) : tasks;
  const tags = [...new Set(source.flatMap(task => task.tags))].sort();
  const visible = source.filter(task => (!filter.search || task.title.toLowerCase().includes(filter.search.toLowerCase()))
    && (!filter.status || task.status === filter.status) && (!filter.priority || task.priority === filter.priority)
    && (!filter.tag || task.tags.includes(filter.tag)));
  const canCreate = project ? !project.archived : projects.some(item => !item.archived);
  return <>
    <PageHeading area={project ? '返回项目' : '工作区'} back={project ? '#/projects' : undefined}
      title={project?.name ?? '任务看板'} description={project?.description || (project ? project.root : '查看各项目的方案、实现与评审进度。')}
      actions={<>{project && <Button onClick={() => setSettings(true)}><Settings2 size={17} />项目设置</Button>}
        {!project?.archived && <a className="button button-secondary" href={project ? `#/compose/${project.id}` : '#/compose'}>
          <MessageSquarePlus size={17} />发起协作</a>}
        <Button variant="primary" onClick={() => setCreate(true)} disabled={!canCreate}><Plus size={18} />新建任务</Button></>} />
    {project && <div className="project-meta"><ProjectSource project={project} />
      {project.archived && <span className="branch"><Archive size={15} />已归档</span>}</div>}
    <div className="board-tools">
      <label className="search"><Search size={17} /><input aria-label="搜索任务" placeholder="搜索任务" value={filter.search}
        onChange={event => setFilter({ ...filter, search: event.target.value })} /></label>
      <Select aria-label="筛选状态" value={filter.status} onChange={event => setFilter({ ...filter, status: event.target.value })}>
        <option value="">全部状态</option>{columns.flatMap(column => column.statuses).map(status =>
          <option key={status} value={status}>{statusOption[status]}</option>)}</Select>
      <Select aria-label="筛选优先级" value={filter.priority} onChange={event => setFilter({ ...filter, priority: event.target.value })}>
        <option value="">全部优先级</option>{Object.entries(priorityLabels).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</Select>
      {tags.length > 0 && <Select aria-label="筛选标签" value={filter.tag} onChange={event => setFilter({ ...filter, tag: event.target.value })}>
        <option value="">全部标签</option>{tags.map(tag => <option key={tag}>{tag}</option>)}</Select>}
    </div>
    {source.length === 0
      ? <section className="panel"><Empty icon={<ListChecks size={32} />} title="还没有任务"
          description={canCreate ? '新建任务后可以选择方案、实现和评审的模型。' : '先登记一个活跃项目，再创建任务。'}
          action={canCreate ? <Button onClick={() => setCreate(true)}><Plus size={17} />新建任务</Button>
            : <a className="button button-secondary" href="#/projects">前往项目</a>} /></section>
      : <div className="board">{columns.map(column => {
        const group = visible.filter(task => column.statuses.includes(task.status));
        return <section key={column.title} className="board-column"><h2>{column.title}<span>{group.length}</span></h2>
          {group.length === 0 && <p className="column-empty">暂无任务</p>}
          {group.map(task => <a key={task.id} className="task-card" href={`#/task/${task.id}`}>
            <Status status={task.status} /><strong>{task.title || '未命名任务'}</strong>
            {!project && <span className="muted">{projects.find(item => item.id === task.projectId)?.name}</span>}
            <div className="task-card-meta"><span className={task.priority === 'high' ? 'urgent' : 'muted'}>{priorityLabels[task.priority]}</span>
              <time dateTime={task.updatedAt}>{formatTime(task.updatedAt)}</time></div>
            {task.tags.length > 0 && <div className="tags">{task.tags.map(tag => <span key={tag}>{tag}</span>)}</div>}
          </a>)}</section>;
      })}</div>}
    {settings && project && <ProjectSettings key={project.id} project={project} models={models} harnessProfiles={harnessProfiles}
      refresh={refresh} close={() => setSettings(false)} />}
    {create && <TaskEditor projects={projects} project={project} models={models} harnessProfiles={harnessProfiles}
      refresh={refresh} close={() => setCreate(false)} />}
  </>;
}

const statusOption: Record<TaskStatus, string> = { draft: '草稿', queued: '排队中', running: '执行中',
  permission: '待工具审批', failed: '执行失败', cancelled: '已取消', interrupted: '执行中断',
  'plan-approval': '待确认方案', acceptance: '待人工验收', completed: '已完成' };

function ProjectSettings({ project, models, harnessProfiles, refresh, close }:
  { project: Project; models: ModelProfile[]; harnessProfiles: HarnessProfile[]; refresh: () => Promise<void>; close: Close }) {
  const [input, setInput] = useState(project);
  const [refs, setRefs] = useState<string[]>([]);
  const action = useAction();
  useEffect(() => {
    if (project.source === 'directory') return;
    let live = true;
    void api<string[]>(`/projects/${project.id}/branches`).then(value => { if (live) setRefs(value); },
      error => { if (live) action.setError(errorText(error)); });
    return () => { live = false; };
  }, [project.id, project.source, action.setError]);
  const template = (index: number, value: Template) => setInput(current => ({ ...current,
    templates: current.templates.map((existing, position) => position === index ? value : existing) }));
  return <Modal title="项目设置" description={project.root} close={close} wide>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      await api(`/projects/${project.id}`, 'PUT', input); await refresh(); close();
    }); }}>
      <Field label="项目名称"><input required maxLength={120} value={input.name} onChange={event => setInput({ ...input, name: event.target.value })} /></Field>
      <Field label="项目说明"><textarea rows={3} value={input.description} onChange={event => setInput({ ...input, description: event.target.value })} /></Field>
      {project.source === 'directory' ? <p className="field muted">发布时使用该文件夹的当前内容生成任务基线。</p> : <div className="form-grid">
        <Field label="默认基线分支"><Select value={input.baseRef} onChange={event => setInput({ ...input, baseRef: event.target.value })}>
          {[...new Set([input.baseRef, ...refs])].map(ref => <option key={ref} value={ref}>{refName(ref)}</option>)}</Select></Field>
        <Button className="align-end" disabled={action.busy} onClick={() => void action.act(async () =>
          setRefs(await api<string[]>(`/projects/${project.id}/fetch`, 'POST')), '远程分支已刷新。')}><RefreshCw size={16} />刷新远程分支</Button>
      </div>}
      <div className="form-grid">
        <Field label="构建命令"><input value={input.buildCommand} onChange={event => setInput({ ...input, buildCommand: event.target.value })} placeholder="例如 npm run build" /></Field>
        <Field label="测试命令"><input value={input.testCommand} onChange={event => setInput({ ...input, testCommand: event.target.value, verifyOnBridge: false })} placeholder="例如 npm test" /></Field>
      </div>
      <label className="verify-toggle">
        <input type="checkbox" disabled={!input.testCommand.trim()} checked={input.verifyOnBridge === true}
          onChange={event => setInput({ ...input, verifyOnBridge: event.target.checked })} />
        <span><strong>授权工作台在评审前运行此测试命令</strong><small>工作台会检出实现提交并在独立目录运行。测试失败时暂停接力，修改命令后需要重新授权。</small></span>
      </label>
      <div className="form-section"><h3>默认分工与模型</h3><AssignFields values={input.defaults} models={models}
        onChange={defaults => setInput({ ...input, defaults })} label="继承工作台默认" /></div>
      <HarnessSelect profiles={harnessProfiles} value={input.harnessId} change={harnessId => setInput({ ...input, harnessId })}
        inherited="继承工作台默认" />
      <div className="form-section"><h3>任务模板</h3><div className="template-list">{input.templates.map((value, index) =>
        <details key={index}><summary>{value.name || '新模板'}</summary>
          <Field label="模板名称"><input required value={value.name} onChange={event => template(index, { ...value, name: event.target.value })} /></Field>
          <Field label="任务目标"><textarea value={value.description} onChange={event => template(index, { ...value, description: event.target.value })} /></Field>
          <Field label="验收标准"><textarea value={value.criteria} onChange={event => template(index, { ...value, criteria: event.target.value })} /></Field>
          <Button variant="danger" onClick={() => setInput({ ...input, templates: input.templates.filter((_, position) => position !== index) })}>移除模板</Button>
        </details>)}</div><Button onClick={() => setInput({ ...input, templates: [...input.templates, { name: '', description: '', criteria: '' }] })}
          disabled={input.templates.length >= 20}><Plus size={16} />添加模板</Button></div>
      <Notice error={action.error} success={action.success} />
      <div className="form-actions project-actions">{project.id !== defaultProjectId && <Button variant={project.archived ? 'secondary' : 'danger'} disabled={action.busy}
        onClick={() => void action.act(async () => {
          await api(`/projects/${project.id}/archive`, 'POST', { archived: !project.archived }); await refresh(); close();
        })}><Archive size={16} />{project.archived ? '恢复项目' : '归档项目'}</Button>}
        <Button onClick={close}>取消</Button><Button type="submit" variant="primary" disabled={action.busy}>保存设置</Button></div>
    </form>
  </Modal>;
}

export function TaskEditor({ projects, project, models, harnessProfiles, task, refresh, close }: {
  projects: Project[]; project?: Project; models: ModelProfile[]; harnessProfiles: HarnessProfile[];
  task?: Task; refresh: () => Promise<void>; close: Close;
}) {
  const [projectId, setProjectId] = useState(project?.id ?? task?.projectId ?? projects.find(item => !item.archived)?.id ?? '');
  const [input, setInput] = useState(task ?? initialDraft);
  const [overrides, setOverrides] = useState<Assignments>(task?.overrides ?? {});
  const [harnessId, setHarnessId] = useState<string | null | undefined>(task?.harnessId);
  const [tags, setTags] = useState(task?.tags.join('，') ?? '');
  const [template, setTemplate] = useState('');
  const [refs, setRefs] = useState<string[]>([]);
  const selected = projects.find(item => item.id === projectId);
  const action = useAction();
  useEffect(() => {
    let live = true;
    setRefs([]);
    if (projectId && selected?.source !== 'directory') void api<string[]>(`/projects/${projectId}/branches`).then(result => { if (live) setRefs(result); },
      error => { if (live) action.setError(errorText(error)); });
    return () => { live = false; };
  }, [projectId, selected?.source, action.setError]);
  return <Modal title={task ? '编辑任务草稿' : '新建任务'} close={close} wide>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      const value = await api<Task>(task ? `/tasks/${task.id}` : `/projects/${projectId}/tasks`, task ? 'PUT' : 'POST',
        { ...input, overrides, harnessId, tags: [...new Set(tags.split(/[,，]/).map(item => item.trim()).filter(Boolean))] });
      await refresh(); close(); location.hash = `#/task/${value.id}`;
    }); }}>
      <div className="form-grid">
        <Field label="所在项目"><Select value={projectId} disabled={Boolean(task || project)} required
          onChange={event => { setProjectId(event.target.value); setTemplate(''); setInput({ ...input, baseRef: null }); }}>
          {projects.filter(item => !item.archived || item.id === projectId).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></Field>
        <Field label="任务模板"><Select value={template} onChange={event => {
          const value = event.target.value;
          setTemplate(value);
          const chosen = value ? selected?.templates[Number(value)] : undefined;
          if (chosen) setInput({ ...input, description: input.description || chosen.description, criteria: input.criteria || chosen.criteria });
        }}><option value="">空白任务</option>{selected?.templates.map((item, index) =>
          <option key={index} value={index}>{item.name}</option>)}</Select></Field>
      </div>
      {selected?.source === 'directory' ? <p className="field muted">发布时会从本地文件夹取快照。</p> :
        <Field label="基线分支"><Select value={input.baseRef ?? ''} onChange={event => setInput({ ...input, baseRef: event.target.value || null })}>
        <option value="">{selected ? `项目默认 · ${refName(selected.baseRef)}` : '项目默认'}</option>
        {[...new Set([...(input.baseRef ? [input.baseRef] : []), ...refs])].map(ref =>
          <option key={ref} value={ref}>{refName(ref)}</option>)}
      </Select></Field>}
      <Field label="任务名称"><input value={input.title} maxLength={180} placeholder="例如 为订单列表增加 CSV 导出"
        onChange={event => setInput({ ...input, title: event.target.value })} /></Field>
      <Field label="目标"><textarea value={input.description} rows={3} onChange={event => setInput({ ...input, description: event.target.value })} /></Field>
      <Field label="验收标准"><textarea value={input.criteria} rows={3} onChange={event => setInput({ ...input, criteria: event.target.value })} /></Field>
      <Field label="补充上下文"><textarea value={input.context} rows={2} placeholder="可粘贴之前对话的摘要或结论"
        onChange={event => setInput({ ...input, context: event.target.value })} /></Field>
      <div className="form-grid"><Field label="优先级"><Select value={input.priority} onChange={event => setInput({ ...input, priority: event.target.value as Task['priority'] })}>
        {Object.entries(priorityLabels).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</Select></Field>
        <Field label="标签"><input value={tags} onChange={event => setTags(event.target.value)} placeholder="用逗号分隔" /></Field></div>
      <div className="form-section"><h3>阶段模型</h3><AssignFields values={overrides} models={models} onChange={setOverrides} /></div>
      <HarnessSelect profiles={harnessProfiles} value={harnessId} change={setHarnessId} inherited="继承项目工具配置" />
      <Notice error={action.error} /><FormActions close={close} busy={action.busy} label="保存草稿" />
    </form>
  </Modal>;
}
