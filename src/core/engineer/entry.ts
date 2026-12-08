import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAllSelectedModels, type OrthogonalisConfig } from '../config.js';
import { getOrthogonHome } from '../customize.js';
import { resolveModelAlias } from '../orchestrator/configGate.js';
import { attachedPdfInputs } from '../pdfAttachments.js';
import type { MediaAttachment } from '../media.js';
import { matchesPermissionRule } from '../permissions.js';
import { isSensitivePath, toDisplayRelPath } from '../tools/paths.js';
import { readEngineerRun, resumeEngineerRun, startEngineerRun, type EngineerConfiguration } from './controller.js';

export const engineerRunUsage = 'Usage: /engineer run <task-file> [--input <directory>] [--output <directory>] [--model <alias>] [--configuration A1–A5] | /engineer resume <run-id>';

function workspacePath(cwd: string, name: string) {
  const absolute = path.resolve(cwd, name);
  const relative = path.relative(cwd, absolute);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative) ||
      relative.split(path.sep).some(segment => ['.git', '.agent', '.orthogonalis'].includes(segment.toLowerCase())))
    throw new Error('Choose an engineering path inside the selected workspace.');
  let current = cwd;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const entry = fs.lstatSync(current, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new Error('Engineering paths cannot traverse symbolic links.');
  }
  return absolute;
}

export function isEngineerRunCommand(args: readonly string[]) {
  return !args.length || ['run', 'resume'].includes(args[0]);
}

type RunContext = { cwd: string; config: OrthogonalisConfig; attachments?: MediaAttachment[];
  signal?: AbortSignal; onChange?: (runId: string, state: ReturnType<typeof readEngineerRun>) => void };

export async function runEngineerEntry(args: string[], context: RunContext) {
  const [verb, primary, ...rest] = args;
  const workspace = fs.realpathSync(context.cwd);
  const runs = path.join(getOrthogonHome(), 'engineer-runs');
  const allowed = (tool: 'read' | 'write', file: string) => {
    try { workspacePath(workspace, file); } catch { return false; }
    const target = toDisplayRelPath(file, workspace);
    const sensitive = isSensitivePath(file, workspace);
    const match = (rule: string) => matchesPermissionRule(rule, tool, target, sensitive);
    const permissions = context.config.permissions;
    return !permissions.denyRules.some(match) && (!sensitive || permissions.allowRules.some(match));
  };
  const bindings = getAllSelectedModels(context.config).flatMap(model => {
    const resolved = resolveModelAlias(context.config, model.key);
    return resolved.ok ? [resolved.binding] : [];
  });
  const environment = (id: string) => ({ config: context.config, bindings, signal: context.signal,
    inputAllowed: (file: string) => allowed('read', file), writeAllowed: (file: string) => allowed('write', file),
    onChange: context.onChange && (() => context.onChange!(id, readEngineerRun(path.join(runs, id)))) });
  if (verb === 'resume' && primary && !rest.length && /^[a-f0-9-]{36}$/.test(primary)) {
    const directory = path.join(runs, primary);
    if (!fs.existsSync(directory)) throw new Error('Unknown engineering run.');
    const saved = readEngineerRun(directory);
    const check = (target: string) => workspacePath(workspace, target);
    check(saved.outputRoot);
    if (saved.inputRoot) check(saved.inputRoot);
    return { runId: primary, ...await resumeEngineerRun(directory, environment(primary)) };
  }
  if (verb === 'resume' && primary && !rest.length) throw new Error('Unknown engineering run.');
  if (verb !== 'run' || !primary) throw new Error(engineerRunUsage);
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = rest.slice(i, i + 2);
    if (!['--input', '--output', '--model', '--configuration'].includes(flag) || !value || flags.has(flag)) throw new Error(engineerRunUsage);
    flags.set(flag, value);
  }
  const taskFile = workspacePath(workspace, primary);
  if (!allowed('read', taskFile)) throw new Error('Engineering task file is blocked by workspace permissions.');
  const input = flags.get('--input');
  const outputRoot = workspacePath(workspace, flags.get('--output') ?? 'engineering-output');
  if (!allowed('write', outputRoot)) throw new Error('Engineering output is blocked by workspace permissions.');
  const resolved = resolveModelAlias(context.config, flags.get('--model') ?? context.config.activeModelKey);
  if (!resolved.ok) throw new Error(resolved.reason);
  const task = fs.readFileSync(taskFile, 'utf8');
  const inputRoot = input ? workspacePath(workspace, input) : undefined;
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
  const runId = randomUUID();
  if (!bindings.some(binding => binding.alias === resolved.binding.alias)) bindings.push(resolved.binding);
  return { runId, ...await startEngineerRun({ runDir: path.join(runs, runId), outputRoot, root: inputRoot, task,
    configuration: flags.get('--configuration') as EngineerConfiguration | undefined,
    additionalFiles: attachedPdfInputs(context.attachments), profile: { kind: 'lab', defaultBinding: resolved.binding.alias },
  }, environment(runId)) };
}
