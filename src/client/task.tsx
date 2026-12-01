import { useEffect, useState } from 'react';
import { Braces, CircleDot, ClipboardCheck, Download, FileText, GitCommitHorizontal, History, ListChecks, PanelRight, Pencil, Play, RotateCcw, Square, Terminal, X } from 'lucide-react';
import { agentNames, stageNames, stages, type Approval, type Assignments, type ChatMessage, type HarnessProfile, type ModelProfile,
  type Project, type Run, type Task, type WorkEvent } from '../shared.ts';
import { TaskEditor } from './projects.tsx';
import { TaskConversation } from './collaboration.tsx';
import { api, AssignFields, Button, Empty, errorText, Field, FormActions, formatTime, Modal, Notice, PageHeading, Status, useAction } from './ui.tsx';

type Detail = { task: Task; runs: Run[]; events: WorkEvent[]; approvals: Approval[]; messages: ChatMessage[] };
type Diff = { changed: string; patch: string; limited: boolean };
type Tab = 'overview' | 'plans' | 'code' | 'review' | 'activity';
const tabs: { id: Tab; label: string; icon: typeof FileText }[] = [
  { id: 'overview', label: '概览', icon: ListChecks },
  { id: 'plans', label: '方案', icon: FileText },
  { id: 'code', label: '代码与测试', icon: Braces },
  { id: 'review', label: '评审', icon: ClipboardCheck },
  { id: 'activity', label: '运行记录', icon: History },
];

export function TaskPage({ task, project, projects, models, harnessProfiles, defaults, revision, refresh }: {
  task: Task; project?: Project; projects: Project[]; models: ModelProfile[]; defaults: Assignments;
  harnessProfiles: HarnessProfile[];
  revision: number; refresh: () => Promise<void>;
}) {
  const [detail, setDetail] = useState<Detail>();
  const [tab, setTab] = useState<Tab>('plans');
  const [artifacts, setArtifacts] = useState(() => window.matchMedia('(min-width: 1100px)').matches);
  const [dialog, setDialog] = useState<'edit' | 'approve' | 'retry'>();
  const action = useAction();
  const [diff, setDiff] = useState<Diff>();
  const [diffError, setDiffError] = useState('');
  const [findings, setFindings] = useState<string[]>([]);
  const [notes, setNotes] = useState('');
  const review = task.reviews.at(-1);
  const plan = task.plans.at(-1);
  const status = task.status;
  useEffect(() => {
    let ready = true;
    void api<Detail>(`/tasks/${task.id}`).then(value => { if (ready) setDetail(value); }, error => {
      if (ready) action.setError(errorText(error));
    });
    return () => { ready = false; };
  }, [task.id, task.updatedAt, revision, action.setError]);
  useEffect(() => {
    if (tab !== 'code' || !task.commit || task.commit === task.baseline) return;
    setDiff(undefined);
    setDiffError('');
    let ready = true;
    void api<Diff>(`/tasks/${task.id}/diff`).then(value => { if (ready) setDiff(value); },
      error => { if (ready) setDiffError(errorText(error)); });
    return () => { ready = false; };
  }, [tab, task.id, task.commit, task.baseline]);
  function perform(operation: string, body?: unknown, nextTab?: Tab) {
    return action.act(async () => {
      await api(`/tasks/${task.id}/${operation}`, 'POST', body);
      await refresh();
      if (nextTab) setTab(nextTab);
    });
  }
  const running = ['queued', 'running', 'permission'].includes(status);
  const failed = ['failed', 'cancelled', 'interrupted'].includes(status);
  const assigned = { ...defaults, ...project?.defaults, ...task.overrides };
  const latestRun = detail?.runs.at(-1);
  const verificationRuns = detail?.runs.filter(run => run.purpose === 'verify') ?? [];
  const openArtifact = (next: Tab) => { setTab(next); setArtifacts(true); };
  return <div className="chat-room">
    <PageHeading area={project?.name ?? '返回任务看板'} back={project ? `#/project/${project.id}` : '#/tasks'}
      title={task.title || '未命名任务'} actions={<>
        <Status status={status} />
        {status === 'draft' && <><Button onClick={() => setDialog('edit')}><Pencil size={17} />编辑草稿</Button>
          <Button disabled={action.busy || project?.archived} variant="primary" onClick={() => void perform('publish')}>
            <Play size={17} />发送任务</Button></>}
        {running && <Button variant="quiet" disabled={action.busy} onClick={() => void perform('cancel')}><Square size={16} />停止</Button>}
        {failed && <Button disabled={action.busy} onClick={() => latestRun?.purpose === 'verify' ? void perform('retry') : setDialog('retry')}>
          <RotateCcw size={17} />{latestRun?.purpose === 'verify' ? '重试验证' : '重试阶段'}</Button>}
        <Button aria-expanded={artifacts} aria-controls="chat-artifacts" onClick={() => setArtifacts(!artifacts)}>
          <PanelRight size={16} />产物</Button>
      </>} />
    <Notice error={action.error || (!latestRun?.error ? task.error : undefined) || undefined} success={action.success} />
    <div className={artifacts ? 'chat-columns' : 'chat-columns chat-only'}>
    <TaskConversation task={task} runs={detail?.runs ?? []} messages={detail?.messages ?? []} approvals={detail?.approvals ?? []}
      busy={action.busy} submit={perform} editPlan={() => setDialog('approve')} openArtifact={openArtifact} />
    {artifacts && <aside id="chat-artifacts" className="chat-artifacts panel" aria-label="协作产物">
    <div className="chat-artifacts-heading"><strong>协作产物</strong><Button variant="quiet" className="icon-control"
      aria-label="关闭产物面板" onClick={() => setArtifacts(false)}><X size={18} /></Button></div>
    <nav className="tabs" aria-label="产物类型">{tabs.map(item => <Button key={item.id} variant="quiet" className={tab === item.id ? 'selected' : ''}
      aria-current={tab === item.id ? 'page' : undefined} onClick={() => setTab(item.id)}><item.icon size={15} />{item.label}</Button>)}</nav>
    {tab === 'overview' && <>
    <div className="task-stages" aria-label="阶段分工">{stages.map((stage, index) => {
      const profile = task.snapshots[stage] ?? models.find(item => item.id === assigned[stage]);
      const latest = detail?.runs.filter(run => run.stage === stage && !run.purpose).at(-1);
      return <article key={stage} className={task.stage === stage ? 'stage-active' : ''}>
        <span className="stage-number">{latest?.status === 'completed' ? <ClipboardCheck size={16} /> : index + 1}</span>
        <div><h2>{stageNames[stage]}</h2><p>{profile ? `${agentNames[profile.agent]} · ${profile.name}` : '待配置模型'}</p>
          {profile && <small>{'credentialName' in profile ? `${profile.model || '工具默认模型'} · ${profile.credentialName}` : profile.model}</small>}
          {task.harness?.[stage] && <div className="tags stage-tags">{task.harness[stage].items.map(item =>
            <span key={item.id}>{item.name}</span>)}</div>}</div>
      </article>;
    })}</div>
    <section className="panel content-panel">
      <h2>任务要求</h2>
      <div className="content-block"><h3>任务目标</h3><div className="prose-text">{task.description || '尚未填写任务目标。'}</div></div>
      <div className="content-block"><h3>验收标准</h3><div className="prose-text">{task.criteria || '尚未填写验收标准。'}</div></div>
      {task.context && <div className="content-block"><h3>补充上下文</h3><div className="prose-text">{task.context}</div></div>}
      {task.baseline && <div className="commit-meta"><span><GitCommitHorizontal size={17} />基线 <code>{task.baseline}</code></span>
        <span>最新提交 <code>{task.commit}</code></span><span>任务分支 <code>{task.branch}</code></span>
        {task.snapshotRepo && <span>来源文件夹 <code>{project?.root}</code></span>}</div>}
    </section></>}
    {tab === 'plans' && <section className="panel content-panel"><h2>方案版本</h2>
      {task.plans.length === 0 ? <Empty icon={<FileText size={26} />} title="还没有方案" description="发布任务后，方案执行者将在这里提交初稿。" />
        : [...task.plans].reverse().map((item, index) => <details key={item.version} className="record" open={index === 0 || item.version === task.approvedPlan}>
          <summary>版本 {item.version} · {item.author} · {formatTime(item.at)} {item.version === task.approvedPlan && <span className="tag">已批准</span>}</summary>
          <div className="prose-text">{item.text}</div></details>)}
    </section>}
    {tab === 'code' && <section className="panel content-panel"><h2>代码与测试</h2>
      {task.implementation ? <>
        <div className="commit-meta"><span><GitCommitHorizontal size={17} />当前提交 <code>{task.commit}</code></span>
          {task.worktree && <span>任务目录 <code>{task.worktree}</code></span>}</div>
        <div className="content-block"><h3>实现者说明</h3><div className="prose-text">{task.implementation}</div></div>
        <div className="content-block"><h3>工作台独立验证</h3>
          {verificationRuns.map(run => <details className="record" key={run.id} open={run.id === verificationRuns.at(-1)?.id}>
            <summary>{formatTime(run.startedAt)} · {run.evidence[0]?.status ?? (run.error ? '未通过' : '等待结果')}</summary>
            {run.verifiedCommit && <p className="muted">验证提交 <code>{run.verifiedCommit}</code></p>}
            {run.error && <Notice error={run.error} />}
            {run.evidence.map(item => <div key={item.command} className="evidence"><strong><code>{item.command}</code></strong>
              <span>退出码 {item.exitCode}</span>{item.output && <pre>{item.output}</pre>}</div>)}
          </details>)}
          {!verificationRuns.length && <p className="muted">{task.projectContext?.verifyOnBridge ? '尚未开始运行。' : '此任务未启用独立验证。'}</p>}
        </div>
        <div className="content-block"><h3>模型上报的命令执行记录</h3>
          {detail?.runs.some(run => !run.purpose && run.evidence.length) ? detail.runs.filter(run => !run.purpose && run.evidence.length > 0).map(run =>
            <details className="record" key={run.id}><summary>{stageNames[run.stage]} · {run.profile.name} · {run.evidence.length} 条</summary>
              {run.evidence.map((item, index) => <div key={index} className="evidence">
                <strong><code>{item.command}</code></strong><span>{item.exitCode === undefined ? `工具状态：${item.status}，无退出码` : `退出码 ${item.exitCode}`}</span>
                {item.output && <pre>{item.output}</pre>}</div>)}</details>)
            : <p className="muted">暂无工具上报的命令记录。实现者的文字说明保留在上方。</p>}
        </div>
        <div className="content-block"><h3>相对基线的代码差异</h3><Notice error={diffError} />
          {task.snapshotRepo && <a className="button button-secondary" href={`/api/tasks/${task.id}/patch`} download>
            <Download size={16} />下载改动补丁</a>}
          {diff ? <><pre className="diff-files">{diff.changed || '无差异'}</pre>
            {diff.limited && <p className="muted">差异超出预览范围，可在任务目录查看完整内容。</p>}
            <pre className="diff">{diff.patch.split('\n').map((line, index) => <span className={line.startsWith('+') ? 'diff-add'
              : line.startsWith('-') ? 'diff-delete' : line.startsWith('@@') ? 'diff-location' : ''} key={index}>{line}{'\n'}</span>)}</pre></>
            : task.commit === task.baseline ? <p className="muted">本次实现没有产生代码差异。</p>
            : !diffError && <p className="muted">正在读取差异…</p>}</div>
      </> : <Empty icon={<Braces size={28} />} title="还没有实现提交" description="实现完成后会显示代码差异和工具上报的命令记录。" />}
    </section>}
    </aside>}
    </div>
    {tab === 'review' && <section className="panel content-panel"><h2>交叉评审</h2>
      {!review ? <Empty icon={<ClipboardCheck size={28} />} title="还没有评审" description="实现提交后会自动发起交叉评审。" /> : <>
        <div className="commit-meta"><span><GitCommitHorizontal size={17} />提交 <code>{review.commit}</code></span>
          <span className="tag">{review.verdict === 'pass' ? '建议通过' : review.verdict === 'changes' ? '建议修改' : '需人工核查'}</span></div>
        <div className="prose-text">{review.summary}</div>
        {review.findings.map(item => <label className="finding" key={item.id}>
          {status === 'acceptance' && <input type="checkbox" checked={findings.includes(item.id)} onChange={event =>
            setFindings(event.target.checked ? [...findings, item.id] : findings.filter(id => id !== item.id))} />}
          <span><strong>{item.location}</strong><span className="tag">{item.severity === 'high' ? '高影响' : item.severity === 'medium' ? '中影响' : '低影响'}</span>
            <span className="prose-text">{item.impact}</span>{item.evidence && <small>{item.evidence}</small>}</span></label>)}
        {status === 'acceptance' && <div className="content-block">
          <Field label="返工说明"><textarea rows={3} value={notes} onChange={event => setNotes(event.target.value)} placeholder="可以补充要处理的问题" /></Field>
          <Button disabled={action.busy || (!notes.trim() && !findings.some(id => review.findings.some(item => item.id === id)))}
            onClick={() => void perform('rework', { reviewId: review.id, findings, notes }, 'activity').then(ok => {
              if (ok) { setFindings([]); setNotes(''); }
            })}>
            <RotateCcw size={16} />发起返工</Button></div>}
        {task.reviews.length > 1 && <div className="content-block"><h3>历史评审</h3>
          {task.reviews.slice(0, -1).reverse().map(item => <details className="record" key={item.id}><summary>{item.commit.slice(0, 12)} · {item.findings.length} 个问题</summary>
            <div className="prose-text">{item.summary}</div>{item.findings.map(finding => <p key={finding.id}>{finding.location} · {finding.impact}</p>)}</details>)}</div>}
      </>}
    </section>}
    {tab === 'activity' && <section className="panel content-panel"><h2>运行记录</h2>
      {!detail?.events.length ? <Empty icon={<Terminal size={27} />} title="暂无运行记录" />
        : <div className="timeline">{[...detail.events].reverse().map(item => <article key={item.id}>
          <CircleDot size={17} className={item.type === 'error' ? 'timeline-error' : ''} /><div>
            <time dateTime={item.at}>{formatTime(item.at)}</time><div className="prose-text">{item.text}</div>
          </div></article>)}</div>}
    </section>}
    {dialog === 'edit' && <TaskEditor projects={projects} task={task} models={models} harnessProfiles={harnessProfiles}
      refresh={refresh} close={() => setDialog(undefined)} />}
    {dialog === 'approve' && plan && <PlanApproval task={task} close={() => setDialog(undefined)} refresh={refresh} />}
    {dialog === 'retry' && <Retry task={task} models={models} close={() => setDialog(undefined)} refresh={refresh} />}
  </div>;
}

function PlanApproval({ task, close, refresh }: { task: Task; close: () => void; refresh: () => Promise<void> }) {
  const latest = task.plans.at(-1)!;
  const [plan, setPlan] = useState(latest.text);
  const action = useAction();
  return <Modal title="确认方案" description="可以修改方案。确认后的版本将交给实现阶段。" close={close} wide>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      await api(`/tasks/${task.id}/approve`, 'POST', { plan, version: latest.version }); await refresh(); close();
    }); }}>
      <Field label={`方案版本 ${latest.version}`}><textarea required rows={14} value={plan} onChange={event => setPlan(event.target.value)} /></Field>
      <Notice error={action.error} /><FormActions close={close} busy={action.busy} label="确认并开始实现" />
    </form>
  </Modal>;
}

function Retry({ task, models, close, refresh }: { task: Task; models: ModelProfile[]; refresh: () => Promise<void>; close: () => void }) {
  const [overrides, setOverrides] = useState<Assignments>({});
  const action = useAction();
  return <Modal title="重试中断阶段" description="可明确替换失效凭证或模型。已有方案和提交将继续使用。" close={close} wide>
    <form onSubmit={event => { event.preventDefault(); void action.act(async () => {
      await api(`/tasks/${task.id}/retry`, 'POST', { overrides }); await refresh(); close();
    }); }}>
      <AssignFields values={overrides} onChange={setOverrides} models={models} label="沿用任务快照" />
      <Notice error={action.error} /><FormActions close={close} busy={action.busy} label="开始重试" />
    </form>
  </Modal>;
}
