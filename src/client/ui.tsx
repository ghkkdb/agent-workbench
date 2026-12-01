import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { AlertCircle, ArrowLeft, Check, ChevronDown, LoaderCircle, X } from 'lucide-react';
import { agentNames, stageNames, stages, statusNames, type Assignments, type ModelProfile, type TaskStatus } from '../shared.ts';

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, { method, headers: {
    'X-Workbench-Request': '1', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
  }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error ?? `请求失败（${response.status}）`);
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作未完成，请重试。';
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const locked = useRef(false);
  const act = async (action: () => Promise<unknown>, confirmation = '') => {
    if (locked.current) return false;
    locked.current = true;
    setBusy(true);
    setError('');
    setSuccess('');
    try { await action(); setSuccess(confirmation); return true; }
    catch (failure) { setError(errorText(failure)); return false; }
    finally { locked.current = false; setBusy(false); }
  };
  return { busy, error, success, act, setError, setSuccess };
}

export function Button({ children, className = '', variant = 'secondary', ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'quiet' | 'danger' }) {
  return <button type="button" className={`button button-${variant} ${className}`} {...props}>{children}</button>;
}

export function Notice({ error, success }: { error?: string; success?: string }) {
  if (!error && !success) return null;
  return <div role={error ? 'alert' : 'status'} className={`notice ${error ? 'notice-error' : 'notice-success'}`}>
    {error ? <AlertCircle size={17} /> : <Check size={17} />}<span>{error || success}</span>
  </div>;
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function Select({ children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <span className="select"><select {...props}>{children}</select><ChevronDown size={15} aria-hidden="true" /></span>;
}

export function Modal({ title, description, close, children, wide = false }:
  { title: string; description?: string; close: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    const dialog = ref.current;
    return () => dialog?.close();
  }, []);
  return <dialog aria-labelledby="dialog-heading" className={wide ? 'dialog dialog-wide' : 'dialog'}
    ref={ref} onCancel={event => { event.preventDefault(); close(); }}>
    <header><div><h2 id="dialog-heading">{title}</h2>{description && <p>{description}</p>}</div>
      <Button aria-label="关闭" variant="quiet" className="icon-control" onClick={close}><X size={20} /></Button></header>
    <div className="dialog-body">{children}</div>
  </dialog>;
}

export function FormActions({ close, busy, label = '保存' }: { close: () => void; busy: boolean; label?: string }) {
  return <div className="form-actions"><Button onClick={close}>取消</Button><Button type="submit" variant="primary" disabled={busy}>
    {busy && <LoaderCircle className="spin" size={16} />}{label}
  </Button></div>;
}

export function AssignFields({ values, onChange, models, label = '继承默认配置' }:
  { values: Assignments; onChange: (value: Assignments) => void; models: ModelProfile[]; label?: string }) {
  return <div className="form-grid three">
    {stages.map(stage => <Field key={stage} label={stageNames[stage]}><Select value={values[stage] ?? ''}
      onChange={event => {
        const next = { ...values };
        if (event.target.value) next[stage] = event.target.value;
        else delete next[stage];
        onChange(next);
      }}><option value="">{label}</option>
      {models.map(model => <option key={model.id} value={model.id}>{agentNames[model.agent]} · {model.name}</option>)}</Select></Field>)}
  </div>;
}

export function Status({ status }: { status: TaskStatus }) {
  return <span className={`status status-${status}`}><i />{statusNames[status]}</span>;
}

export function Empty({ icon, title, description, action }: { icon: ReactNode; title: string; description?: string; action?: ReactNode }) {
  return <div className="empty"><span className="empty-icon">{icon}</span><h3>{title}</h3>
    {description && <p>{description}</p>}{action}</div>;
}

export function PageHeading({ area, title, description, actions, back }: {
  area: string; title: string; description?: string; actions?: ReactNode; back?: string;
}) {
  return <header className="page-heading">
    <div>{back ? <a className="eyebrow back" href={back}><ArrowLeft size={15} />{area}</a> : <span className="eyebrow">{area}</span>}
      <h1>{title}</h1>{description && <p>{description}</p>}</div>
    {actions && <div className="heading-actions">{actions}</div>}
  </header>;
}

export function formatTime(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

export function refName(value: string): string {
  return value.replace(/^refs\/(heads|remotes)\//, '');
}
