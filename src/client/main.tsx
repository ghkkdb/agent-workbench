import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, Boxes, Folder, FolderGit2, GitPullRequest, KeyRound, Layers3, ListTodo, MessageCircle, MessageSquarePlus, PanelLeft, Plus, Terminal } from 'lucide-react';
import { defaultProjectId, type Assignments, type Credential, type HarnessItem, type HarnessProfile, type ModelProfile, type Project, type Task, type WorkEvent } from '../shared.ts';
import { HarnessPage } from './harness.tsx';
import { ComposeTask } from './collaboration.tsx';
import { Board, ProjectCreate, Projects } from './projects.tsx';
import { Credentials, Models } from './settings.tsx';
import { TaskPage } from './task.tsx';
import { api, Button, Empty, errorText, Notice } from './ui.tsx';
import './styles.css';

interface State {
  projects: Project[];
  tasks: Task[];
  credentials: Credential[];
  models: ModelProfile[];
  defaults: Assignments;
  latestEvent: number;
  harnessItems: HarnessItem[];
  harnessProfiles: HarnessProfile[];
  harnessDefault: string | null;
}

function route() {
  const [page, id] = (location.hash.replace(/^#\/?/, '') || 'compose').split('/');
  return { page, id };
}

function App() {
  const [state, setState] = useState<State>();
  const [error, setError] = useState('');
  const [view, setView] = useState(route);
  const [live, setLive] = useState(false);
  const [open, setOpen] = useState(false);
  const [addingProject, setAddingProject] = useState(false);
  const cursor = useRef(0);
  const requests = useRef(0);
  const refresh = useCallback(async () => {
    const number = ++requests.current;
    try {
      const answer = await api<State>('/state');
      if (number === requests.current) {
        cursor.current = Math.max(cursor.current, answer.latestEvent);
        setState(answer); setError('');
      }
    } catch (failure) { if (number === requests.current) setError(errorText(failure)); throw failure; }
  }, []);
  useEffect(() => {
    const onHash = () => { setView(route()); setOpen(false); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => {
    let closed = false;
    let stream: EventSource | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      if (closed) return;
      stream = new EventSource(`/api/events?after=${cursor.current}`);
      stream.onopen = () => { setLive(true); void refresh().catch(() => {}); };
      stream.onerror = () => setLive(false);
      stream.onmessage = message => {
        const event: WorkEvent = JSON.parse(message.data);
        cursor.current = Math.max(cursor.current, event.id);
        refreshTimer ??= setTimeout(() => { refreshTimer = undefined; void refresh().catch(() => {}); }, 150);
      };
    };
    void refresh().then(connect, connect);
    return () => { closed = true; stream?.close(); clearTimeout(refreshTimer); };
  }, [refresh]);

  const project = state?.projects.find(item => item.id === view.id);
  const task = state?.tasks.find(item => item.id === view.id);
  const taskProject = state?.projects.find(item => item.id === task?.projectId);
  const harnessProfiles = state?.harnessProfiles ?? [];
  const page = view.page === 'project' ? 'projects' : view.page === 'task' ? 'tasks' : view.page;
  const localProjects = state?.projects.filter(project => !project.archived) ?? [];
  const recentChats = (state?.tasks ?? []).filter(item => item.status !== 'draft')
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 6);
  const add = () => { setOpen(false); setAddingProject(true); };
  const groups = [
    { label: '工作区', links: [{ id: 'compose', name: '新建对话', icon: MessageSquarePlus },
      { id: 'projects', name: '项目', icon: FolderGit2 }, { id: 'tasks', name: '任务看板', icon: ListTodo }] },
    { label: '工具与连接', links: [{ id: 'harness', name: '工具库', icon: Layers3 },
      { id: 'credentials', name: '账号与凭证', icon: KeyRound }, { id: 'models', name: '模型配置', icon: Boxes }] },
  ];
  return <div className="layout">
    <aside className={open ? 'sidebar sidebar-open' : 'sidebar'} aria-label="侧边栏">
      <a className="brand" href="#/compose"><span className="brand-icon"><GitPullRequest size={25} strokeWidth={2} /></span>
        <div><strong>接力</strong><small>本地协作工作台</small></div></a>
      <nav>{groups.map(group => <div className="nav-group" key={group.label}><h2>{group.label}</h2>{group.links.map(link =>
        <a key={link.id} href={`#/${link.id}`} className={page === link.id ? 'nav-active' : ''} aria-current={page === link.id ? 'page' : undefined}>
          <link.icon size={19} />{link.name}</a>)}
        {group.label === '工作区' && <>
        {!!recentChats.length && <div className="sidebar-projects sidebar-chats"><h2>最近对话</h2>
          <div className="sidebar-project-list">{recentChats.map(item => <a key={item.id} href={`#/task/${item.id}`} title={item.title}
            className={task?.id === item.id ? 'nav-active' : undefined} aria-current={task?.id === item.id ? 'page' : undefined}>
            <MessageCircle size={15} /><span>{item.title}</span></a>)}</div></div>}
        <div className="sidebar-projects">
          <div className="sidebar-projects-header"><h2>本地项目</h2><Button variant="quiet" className="icon-control"
            aria-label="添加本地项目" title="添加本地项目" disabled={!state} onClick={add}><Plus size={17} /></Button></div>
          {!!localProjects.length && <div className="sidebar-project-list">{localProjects.map(item => <a key={item.id}
            href={`#/project/${item.id}`} title={item.name} className={project?.id === item.id || taskProject?.id === item.id ? 'nav-active' : undefined}
            aria-current={project?.id === item.id ? 'page' : undefined}><Folder size={16} /><span>{item.name}</span></a>)}</div>}
        </div></>}
      </div>)}</nav>
      <div className="sidebar-status"><span className="stat-icon"><Activity size={18} /></span><div><strong>{live ? '本地服务在线' : '正在连接本地服务'}</strong><small>仅限本机访问</small></div></div>
    </aside>
    <div className="workspace">
      <header className="topbar"><div><Button aria-label="展开导航" aria-expanded={open} className="mobile-menu icon-control" variant="quiet" onClick={() => setOpen(!open)}>
        <PanelLeft size={20} /></Button><Terminal size={18} /><span>Codex <b>×</b> Antigravity</span></div>
        <span className="top-status"><i className={live ? 'online' : ''} />{live ? '本地连接' : '等待连接'}</span></header>
      <main className={view.page === 'task' ? 'main chat-main' : 'main'}>
        <Notice error={error} />
        {state && (!state.harnessItems || !state.projects.some(item => item.id === defaultProjectId)) &&
          <Notice error="后台仍在运行旧版。请在启动窗口按 Ctrl+C，再运行 npm start。" />}
        {!state && !error && <p className="muted">正在加载工作台…</p>}
        {state && (view.page === 'compose' ? <ComposeTask key={view.id ?? 'general'} projects={state.projects} projectId={view.id}
            models={state.models} harnessProfiles={harnessProfiles} refresh={refresh} />
          : view.page === 'projects' ? <Projects projects={state.projects} tasks={state.tasks} add={add} />
          : view.page === 'tasks' || (view.page === 'project' && project)
            ? <Board key={project?.id ?? 'all'} project={project} projects={state.projects} tasks={state.tasks} models={state.models}
                harnessProfiles={harnessProfiles} refresh={refresh} />
            : view.page === 'task' && task ? <TaskPage key={task.id} task={task} project={taskProject} projects={state.projects}
              models={state.models} harnessProfiles={harnessProfiles} defaults={state.defaults} revision={state.latestEvent} refresh={refresh} />
              : view.page === 'credentials' ? <Credentials credentials={state.credentials} models={state.models} refresh={refresh} />
                : view.page === 'models' ? <Models models={state.models} credentials={state.credentials} defaults={state.defaults} refresh={refresh} />
                  : view.page === 'harness' ? <HarnessPage items={state.harnessItems ?? []} profiles={harnessProfiles}
                    defaultId={state.harnessDefault ?? null} refresh={refresh} />
                  : <section className="panel"><Empty icon={<FolderGit2 size={28} />} title="找不到这个页面"
                    action={<a className="button button-secondary" href="#/projects">返回项目</a>} /></section>)}
      </main>
    </div>
    {addingProject && <ProjectCreate close={() => setAddingProject(false)} refresh={refresh} />}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
