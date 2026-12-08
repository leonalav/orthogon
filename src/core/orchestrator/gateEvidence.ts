import { createHash } from 'node:crypto';
import { promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';
import type { DeterministicCommandOutput } from './roleRunner.js';

interface GateContext {
  command: string;
  cwd: string;
  /** Full child environment, not an overlay. Omit to inherit. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  resultValidation?: 'pytest_one_pass';
}

export type GateInvocation = GateContext & (
  | { kind: 'shell' }
  | {
      kind: 'exec';
      /** Selected absolute native binary, not a PATH lookup, script or shell wrapper. */
      executable: string;
      args: readonly string[];
      /** Trusted, complete list of other input paths (files or directories), including
       * interpreter/runtime dependencies and inputs used by subprocesses. An empty
       * list attests there are none; omit it if unsure. Never take this attestation
       * from a model or infer it just by examining command text. */
      externalInputs?: readonly string[];
    }
);

/** Use the supplied cwd/env/timeout and, for exec, launch the supplied binary
 * and argv directly (no shell). Report the actual harness process result. */
export type GateExecutor = (gate: GateInvocation, signal: AbortSignal) => Promise<DeterministicCommandOutput>;

export interface GateEvidenceSnapshot {
  version: 1;
  entries: { identity: string; output: DeterministicCommandOutput }[];
}

const MAX_ENTRIES = 6_000;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_EVIDENCE = 64;
const windows = process.platform === 'win32';

function fullyQualified(p: string): boolean {
  return path.isAbsolute(p) && (!windows || /^[a-z]:[\\/]/i.test(p)) &&
    !(windows ? p.split(/[\\/]/) : p.split('/')).includes('..');
}

function within(root: string, child: string): boolean {
  // Do not fold Windows case: a directory can be made case sensitive.
  return root === child || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function environmentEntries(env: NodeJS.ProcessEnv) {
  return Object.keys(env).sort().map((key) => [key, env[key]] as const);
}

function statIdentity(stat: BigIntStats): string {
  // Reading a gate's inputs can itself change atime.
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function isNativeBinary(bytes: Buffer, stat: BigIntStats): boolean {
  if (windows) return bytes[0] === 0x4d && bytes[1] === 0x5a; // MZ / Windows executable
  if ((stat.mode & 0o111n) === 0n || bytes.length < 4) return false;
  const magic = bytes.readUInt32BE(0);
  if (magic === 0x7f454c46) return true; // ELF
  return process.platform === 'darwin' && [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe,
    0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].includes(magic);
}

/** No diff/snapshot filters: ignored files, lockfiles, binary fixtures and additions
 * can all affect tests. Budget/read/link problems disable reuse, not the check. */
async function fingerprint(
  gate: GateInvocation, workspaceRoot: string, exclusions: readonly string[], signal: AbortSignal,
  signatureRepairPath?: string,
): Promise<string | null> {
  if (gate.kind !== 'exec' || !gate.externalInputs || signal.aborted) return null;
  if (windows && path.extname(gate.executable).toLowerCase() !== '.exe') return null;
  const hash = createHash('sha256');
  const add = (value: unknown) => hash.update(JSON.stringify(value) + '\n');
  const roots = new Map<string, string>();
  const resolve = async (file: string) => {
    if (!fullyQualified(file)) throw new Error('Gate input is not fully qualified');
    const real = await fs.realpath(file);
    if (!fullyQualified(real)) throw new Error('Gate input is not local');
    roots.set(file, real);
    return real;
  };
  let entriesLeft = MAX_ENTRIES;
  let bytesLeft = MAX_BYTES;
  let repairedFile: string | undefined;
  let measuredRepair = false;
  const measure = async (file: string, omit: ReadonlySet<string>, executable = false): Promise<void> => {
    if (omit.has(file)) return;
    if (--entriesLeft < 0 || signal.aborted) throw new Error('Gate evidence scan stopped');
    const stat = await fs.lstat(file, { bigint: true });
    const stamp = statIdentity(stat);
    if (file === repairedFile) {
      if (!stat.isFile() || executable) throw new Error('Signature repair target must be a regular source file');
      measuredRepair = true;
      add([file, 'signature-target', String(stat.mode), String(stat.uid), String(stat.gid)]);
    } else if (signatureRepairPath && stat.isDirectory()) {
      // An atomic replace can change the parent directory timestamps. Names and
      // all other file contents still enter the hash; permissions must match.
      add([file, 'directory', String(stat.mode), String(stat.uid), String(stat.gid)]);
    } else {
      add([file, stamp]);
    }
    if (file === repairedFile) {
      // The matched source patch is validated separately by the focused probe.
    } else if (stat.isDirectory() && !executable) {
      for (const name of (await fs.readdir(file)).sort()) {
        if (name.includes('�')) throw new Error('Cannot identify gate input name');
        await measure(path.join(file, name), omit);
      }
    } else if (stat.isFile() && stat.size <= BigInt(bytesLeft)) {
      const bytes = await fs.readFile(file, { signal });
      if (BigInt(bytes.length) !== stat.size || (executable && !isNativeBinary(bytes, stat))) {
        throw new Error('Cannot identify gate input file');
      }
      bytesLeft -= bytes.length;
      add(createHash('sha256').update(bytes).digest('hex'));
    } else {
      throw new Error('Gate input is linked, special or exceeds the scan budget');
    }
    if (stamp !== statIdentity(await fs.lstat(file, { bigint: true }))) throw new Error('Gate input changed during scan');
  };

  try {
    const executable = await resolve(gate.executable);
    const workspace = await resolve(workspaceRoot);
    const cwd = await resolve(gate.cwd);
    if (!(await fs.stat(workspace)).isDirectory() || !(await fs.stat(cwd)).isDirectory()) return null;
    const omit = new Set(exclusions.map((p) => {
      const absolute = path.resolve(workspace, p);
      if (path.parse(p).root || absolute === workspace || !within(workspace, absolute)) throw new Error('Invalid gate exclusion');
      return absolute;
    }));
    if ([...omit].some((excluded) => within(excluded, cwd))) return null;

    // Preserve the exact selected paths (symlink spelling can matter to a venv)
    // and the actual child env. Include parent env too for runtime-injected vars
    // such as NODE_V8_COVERAGE and Windows process startup environment defaults.
    add(['gate-v1', process.platform, process.arch, process.version, process.execArgv,
      gate.command, gate.args, gate.cwd, cwd, gate.executable, executable, gate.timeoutMs, gate.resultValidation,
      environmentEntries(gate.env ?? process.env), environmentEntries(process.env),
      workspaceRoot, workspace, [...omit].sort()]);
    if (signatureRepairPath) {
      repairedFile = path.resolve(workspace, signatureRepairPath);
      if (path.isAbsolute(signatureRepairPath) || repairedFile === workspace || !within(workspace, repairedFile)) return null;
      add(['signature-repair', repairedFile]);
    }
    const none = new Set<string>();
    await measure(executable, none, true);
    await measure(workspace, omit);
    if (signatureRepairPath && !measuredRepair) return null;
    repairedFile = undefined; // Never omit a declared external input's contents.
    if (!within(workspace, cwd)) await measure(cwd, none);
    for (const input of [...new Set(gate.externalInputs)].sort()) {
      const real = await resolve(input);
      add(['external', input, real]);
      await measure(real, none);
    }
    for (const [file, real] of roots) if (await fs.realpath(file) !== real) return null;
    return signal.aborted ? null : hash.digest('hex');
  } catch {
    return null;
  }
}

function passing(value: unknown): value is DeterministicCommandOutput {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<DeterministicCommandOutput>;
  return result.passed === true && result.aborted === false && result.exitCode === 0 &&
    typeof result.command === 'string' && typeof result.stdout === 'string' && typeof result.stderr === 'string' &&
    typeof result.durationMs === 'number' && Number.isFinite(result.durationMs) && result.durationMs >= 0;
}

function copyOutput({ command, exitCode, stdout, stderr, durationMs, passed, aborted }: DeterministicCommandOutput): DeterministicCommandOutput {
  return { command, exitCode, stdout, stderr, durationMs, passed, aborted };
}

/** Per-run ledger. Serialize gate executions and keep the measured inputs stable
 * during lookup/execution; this is not a sandbox or an atomic FS snapshot. Only
 * opt in closed, deterministic, read-only gates; clock/network/untracked inputs
 * and commands that need to produce outputs for later gates must run fresh. */
export class GateEvidenceCache {
  private readonly records = new Map<string, DeterministicCommandOutput>();
  private readonly exclusions: readonly string[];
  private generation = 0;

  constructor(private readonly workspaceRoot: string, options?: {
    /** Exact relative paths only. List only independently known irrelevant paths
     * (e.g. private harness bookkeeping), never general workspaceGuard excludes. */
    excludeWorkspacePaths?: readonly string[];
    /** Restore only from harness-owned storage that roles cannot write to. Shape
     * validation does not authenticate an artifact from the workspace/model. */
    trustedSnapshot?: unknown;
  }) {
    this.exclusions = [...(options?.excludeWorkspacePaths ?? [])];
    const snapshot = options?.trustedSnapshot as Partial<GateEvidenceSnapshot> | null | undefined;
    if (snapshot?.version !== 1 || !Array.isArray(snapshot.entries) || snapshot.entries.length > MAX_EVIDENCE) return;
    for (const entry of snapshot.entries) {
      if (entry && typeof entry.identity === 'string' && /^[a-f0-9]{64}$/.test(entry.identity) && passing(entry.output)) {
        this.records.set(entry.identity, copyOutput(entry.output));
      }
    }
  }

  /** Call when the harness knows of a mutation outside the measured inputs. */
  invalidate(): void {
    this.records.clear();
    this.generation++;
  }

  /** Input values are hashed only. Outputs can still contain sensitive data; keep
   * snapshots private. The caller owns persistence and durable invalidation. */
  snapshot(): GateEvidenceSnapshot {
    return { version: 1, entries: [...this.records].map(([identity, output]) => ({ identity, output: copyOutput(output) })) };
  }

  /** A separate identity for an already-verified annotation-only source replacement. */
  signatureRepairFingerprint(gate: GateInvocation, file: string, signal: AbortSignal): Promise<string | null> {
    return fingerprint(gate, this.workspaceRoot, this.exclusions, signal, file);
  }

  async run(gate: GateInvocation, execute: GateExecutor, signal: AbortSignal, options?: { fresh?: boolean }): Promise<{
    output: DeterministicCommandOutput;
    reused: boolean;
    stable: boolean;
  }> {
    const launch: GateInvocation = gate.kind === 'exec' ? {
      ...gate, args: [...gate.args], externalInputs: gate.externalInputs && [...gate.externalInputs],
      env: Object.fromEntries(environmentEntries(gate.env ?? process.env)),
    } : { ...gate };
    const generation = this.generation;
    const before = options?.fresh ? null : await fingerprint(launch, this.workspaceRoot, this.exclusions, signal);
    if (before && !signal.aborted && generation === this.generation) {
      const saved = this.records.get(before);
      if (saved?.command === launch.command) return { output: copyOutput(saved), reused: true, stable: true };
    }
    // Opaque/final checks can have side effects we cannot measure. Invalidate
    // before executing, even if the fresh invocation passes or never completes.
    if (!before) {
      this.invalidate();
      return { output: await execute(launch, signal), reused: false, stable: false };
    }
    try {
      const output = await execute(launch, signal);
      if (!signal.aborted && generation === this.generation && passing(output) && output.command === launch.command) {
        const recorded = copyOutput(output);
        const after = await fingerprint(launch, this.workspaceRoot, this.exclusions, signal);
        if (after === before && generation === this.generation && !signal.aborted) {
          if (this.records.size >= MAX_EVIDENCE) this.records.delete(this.records.keys().next().value!);
          this.records.set(before, recorded);
          return { output, reused: false, stable: true };
        }
      }
      this.invalidate();
      return { output, reused: false, stable: false };
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }
}
