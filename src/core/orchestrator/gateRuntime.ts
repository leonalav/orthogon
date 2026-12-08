import { createHash, createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';
import type { SignatureOnlyRetryCandidate } from './autoclassify.js';
import type { OrchestratorEventBus } from './events.js';
import { GateEvidenceCache, type GateExecutor, type GateInvocation } from './gateEvidence.js';
import { runDeterministicChecks, type DeterministicCommandOutput } from './roleRunner.js';
import { readArtifactText, writeJsonArtifact } from './stateStore.js';

type ExactGate = Omit<Extract<GateInvocation, { kind: 'exec' }>, 'kind' | 'command'> & {
  /** Explicit host assertion that this gate covers the active phase's acceptance criteria. */
  coversPhaseAcceptance?: boolean;
};

// The workspace and model tools can rewrite artifact files. Only trust receipts
// issued in this harness process. Cold restarts run a fresh check.
const evidenceKey = randomBytes(32);
export interface RunGateOptions {
  /** Host-supplied checks that cannot be dropped by a plan or replan. */
  requiredCommands?: readonly string[];
  exact?: Readonly<Record<string, ExactGate>>;
  /** Optional pinned interpreter for uncomplicated `python -m ...` checks. */
  python?: Omit<ExactGate, 'args' | 'cwd'>;
}

const execute: GateExecutor = async (gate, signal) => {
  const [result] = await runDeterministicChecks(
    [gate.command], gate.cwd, signal, gate.timeoutMs, gate.kind === 'exec' ? gate : undefined,
  );
  if (result.passed && gate.resultValidation === 'pytest_one_pass') {
    const summary = result.stdout.replace(/\x1b\[[0-9;]*m/g, '');
    if (!/(?:^|\n)[= \t]*1 passed(?:[ ,=\r\n]|$)/.test(summary) || /\b\d+ (?:skipped|failed|xfailed|xpassed|deselected|errors?)\b/.test(summary)) {
      return { ...result, passed: false, exitCode: 1,
        stderr: `${result.stderr}\nExpected exactly one passing, non-skipped pytest acceptance test.`.trim() };
    }
  }
  return result;
};

const SIGNATURE_PROBE = `import ast, importlib, pathlib, sys
file, symbol, line, expected = sys.argv[1:]
file = pathlib.Path(file)
line = int(line)
source = file.read_bytes()
code = ast.parse(source, filename=str(file))
compile(code, str(file), "exec")
expected = ast.dump(ast.parse(expected, mode="eval").body, include_attributes=False)
found = [fn for fn in ast.walk(code) if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)) and fn.name == symbol and fn.returns and fn.returns.lineno <= line <= fn.returns.end_lineno]
if len(found) != 1 or ast.dump(found[0].returns, include_attributes=False) != expected:
    sys.exit("Return annotation differs from the prior contract finding")
parts = list(file.with_suffix("").parts)
if not parts or any(not s.isidentifier() for s in parts):
    sys.exit("Cannot resolve Python module for signature check")
if parts[-1] == "__init__":
    parts.pop()
module = importlib.import_module(".".join(parts))
if pathlib.Path(module.__file__).resolve() != file.resolve():
    sys.exit("Signature probe imported the wrong workspace module")
print(f"Verified return annotation and import: {file}:{line} ({symbol})")`;

export function createGateRuntime(params: {
  workspace: string;
  runDir: string;
  signal: AbortSignal;
  eventBus: OrchestratorEventBus;
  options?: RunGateOptions;
}) {
  const { workspace, runDir, signal, eventBus, options } = params;
  const store = 'passing_gate_evidence';
  const runPath = path.relative(workspace, runDir);
  const sign = (name: string, payload: unknown) => createHmac('sha256', evidenceKey)
    .update(path.resolve(runDir)).update('\0').update(name).update('\0').update(JSON.stringify(payload)).digest('hex');
  const saveEvidence = (name: string, payload: unknown) => writeJsonArtifact(workspace, runDir, name,
    { payload, signature: sign(name, payload) });
  const loadEvidence = (name: string): unknown => {
    try {
      const record = JSON.parse(readArtifactText(workspace, path.join(runDir, 'artifacts', `${name}.json`)));
      return record.signature === sign(name, record.payload) ? record.payload : null;
    } catch { return null; }
  };
  const cache = new GateEvidenceCache(workspace, { excludeWorkspacePaths: [runPath], trustedSnapshot: loadEvidence(store) });
  const required = [...new Set((options?.requiredCommands ?? []).map((x) => x.trim()).filter(Boolean))];
  const invocations = (commands: readonly string[]): GateInvocation[] => [...new Set(commands.map((x) => x.trim()).filter(Boolean))].map((command) => {
    const exact = options?.exact && Object.hasOwn(options.exact, command) ? options.exact[command] : undefined;
    if (exact) return { ...exact, kind: 'exec', command };
    if (options?.python && /^python(?:3)? -m [\w.]+(?: [\w./:@=+-]+)*$/.test(command)) {
      const { executable, env, timeoutMs } = options.python;
      // Interpreter selection is not an attestation of an arbitrary module's input closure.
      return { executable, env, timeoutMs, kind: 'exec', command, cwd: workspace, args: command.split(' ').slice(1) };
    }
    return { kind: 'shell', command, cwd: workspace };
  });

  return {
    required,
    saveEvidence,
    loadEvidence,
    async run(commands: readonly string[], phaseId: string | null): Promise<{
      outputs: DeterministicCommandOutput[]; stable: boolean; acceptancePassed: boolean;
    }> {
      const outputs: DeterministicCommandOutput[] = [];
      let stable = true;
      let acceptancePassed = false;
      for (const gate of invocations(commands)) {
        const result = await cache.run(gate, execute, signal, { fresh: phaseId === null });
        outputs.push(result.output);
        stable &&= result.stable;
        if (result.output.passed && options?.exact && Object.hasOwn(options.exact, gate.command) &&
          options.exact[gate.command].coversPhaseAcceptance) acceptancePassed = true;
        eventBus.emit({ type: 'deterministic_gate', scope: phaseId === null ? 'integration' : 'phase', phaseId,
          output: result.output, reused: result.reused });
        if (result.output.aborted) break;
      }
      if (options?.exact) saveEvidence(store, cache.snapshot());
      return { outputs, stable: stable && outputs.length > 0, acceptancePassed };
    },
    async repairContext(commands: readonly string[], file: string): Promise<string | null> {
      if (!options?.python || !commands.length) return null;
      const gates = invocations(commands);
      if (gates.some((gate) => gate.kind !== 'exec' || !gate.externalInputs)) return null;
      const parts: string[] = [];
      for (const gate of [...gates, { ...options.python, kind: 'exec' as const,
        command: 'signature probe interpreter', cwd: workspace, args: [] }]) {
        const stamp = await cache.signatureRepairFingerprint(gate, file, signal);
        if (!stamp) return null;
        parts.push(stamp);
      }
      return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    },
    async checkSignature(candidate: SignatureOnlyRetryCandidate, phaseId: string): Promise<DeterministicCommandOutput | null> {
      if (!candidate.expectedAnnotation || !options?.python) return null;
      const output = await execute({ ...options.python, kind: 'exec', command: `Python return signature: ${candidate.path}:${candidate.line} (${candidate.symbol})`,
        cwd: workspace, timeoutMs: options.python.timeoutMs ?? 15_000,
        args: ['-B', '-c', SIGNATURE_PROBE, candidate.path, candidate.symbol, String(candidate.line), candidate.expectedAnnotation],
      }, signal);
      eventBus.emit({ type: 'deterministic_gate', scope: 'phase', phaseId, output, reused: false });
      return output;
    },
  };
}
