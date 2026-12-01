import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { defaultProjectId, type Project } from '../shared.ts';
import { git, Problem } from './system.ts';

// 防止项目目录恰好包含工作台的数据或其依赖。
const excluded = new Set(['.git', '.workbench', '.test-data', '.npm-cache', 'node_modules']);
const inside = (parent: string, path: string) => {
  const sub = relative(parent, path);
  return !isAbsolute(sub) && sub !== '..' && !sub.startsWith(`..${sep}`);
};

export async function directoryBaseline(project: Project, workspace: string): Promise<{ root: string; commit: string }> {
  const source = await realpath(project.root);
  const data = await realpath(dirname(workspace));
  if (inside(data, source) && (project.id !== defaultProjectId || relative(data, source) !== 'default-project')) {
    throw new Problem(422, '请选择工作台数据目录之外的项目文件夹。');
  }
  const containsData = inside(source, data);
  const parent = join(workspace, 'snapshots');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'task-'));
  try {
    await git(root, ['-c', 'init.templateDir=', 'init', '-b', 'baseline', '--quiet']);
    await git(root, ['config', '--local', 'core.autocrlf', 'false']);
    const excludeArgs = [...excluded].map(name => `--exclude=${name}/`);
    if (containsData) {
      const dataPattern = relative(source, data).split(sep).join('/').replace(/[\\*?\[\]]/g, '\\$&');
      excludeArgs.push(`--exclude=/${dataPattern}/`);
    }
    const listing = ['ls-files', '--cached', '--others', '--exclude-standard', ...excludeArgs, '-z'];
    const args = project.gitDir ? listing : [`--git-dir=${join(root, '.git')}`, `--work-tree=${source}`, ...listing];
    const limit = 12_000_000;
    const paths = await git(source, args, { timeout: 60_000, limit });
    if (paths.length >= limit) throw new Problem(422, '目录文件过多，请用 .gitignore 排除生成目录后重试。');
    for (const path of new Set(paths.split('\0').filter(Boolean))) {
      const parts = path.split('/');
      if (parts.some(part => !part || part === '..' || part === '.' || excluded.has(part.toLowerCase()))) continue;
      const src = join(source, path);
      if (!inside(source, src) || (containsData && inside(data, src))) continue;
      const info = await lstat(src).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (!info?.isFile()) continue;
      const canonical = await realpath(src);
      if (!inside(source, canonical) || (containsData && inside(data, canonical))) continue;
      if (relative(src, canonical)) continue;
      const destination = join(root, path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(src, destination, constants.COPYFILE_EXCL);
    }
    await git(root, ['add', '--force', '--all', '--', '.'], { timeout: 60_000 });
    await git(root, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Agent Workbench',
      '-c', 'user.email=workbench@localhost', 'commit', '--allow-empty', '-m', 'Capture local folder baseline'],
    { timeout: 60_000 });
    return { root, commit: (await git(root, ['rev-parse', 'HEAD'])).trim() };
  } catch (error) {
    await discardBaseline(workspace, root);
    throw error;
  }
}

export async function discardBaseline(workspace: string, root: string): Promise<void> {
  const expected = await realpath(join(workspace, 'snapshots')).catch(() => null);
  const actual = await realpath(root).catch(() => null);
  if (actual && dirname(actual) === expected && !relative(root, actual)) {
    await rm(actual, { recursive: true, force: true });
  }
}
