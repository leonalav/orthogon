import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import path from 'node:path';
import type { readEngineerRun } from '../../core/engineer/controller.js';

export type EngineerView = { runId?: string; state?: ReturnType<typeof readEngineerRun>; error?: string; running: boolean };
const stages = {
  setup: ['Set up', 'none'], read: ['Read the files', 'deep'], rules: ['Rules list', 'normal'],
  solve: ['Complete deliverables', 'normal'],
  'safe-draft': ['Safe draft', 'normal'], improve: ['Improve', 'normal'], review: ['Fresh-eyes check', 'deep'],
  fix: ['Fix', 'normal'], alternatives: ['Try alternatives', 'normal'], 'hand-in': ['Hand-in check', 'none'], done: ['Hand-in check', 'none'],
} as const;

export function EngineerModeScreen({ view, onCancel, onClose }: {
  view: EngineerView; onCancel: () => void; onClose: () => void;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!view.running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [view.running]);
  useInput((input, key) => {
    if (!key.escape && !(key.ctrl && input === 'c')) return;
    if (view.running) onCancel();
    else onClose();
  });
  const state = view.state;
  const [stage, thinking] = stages[state?.stage ?? 'setup'];
  const stopwatch = state ? Math.max(state.elapsedMs, view.running ? now - state.createdWall : 0) : 0;
  const remains = state ? Math.ceil(Math.max(0, state.schedule.deadline - stopwatch) / 1000) : undefined;
  const rules = state?.manifest?.rules ?? [];
  const unchecked = rules.filter(rule => rule.status === 'unchecked' || rule.status === 'unresolved');
  const failed = rules.filter(rule => rule.status === 'failed');
  const remainingSpend = state?.limits.usd === undefined ? 'no dollar cap' : '$' + Math.max(0, state.limits.usd - state.spend.usd).toFixed(4) + ' remaining';
  return <Box flexDirection="column" paddingX={1}>
    <Text bold>Engineering Mode</Text>
    <Text>{state?.profile === 'contest' ? 'Contest mode' : 'Lab mode'} · {stage} · Thinking {thinking}</Text>
    <Text>{remains === undefined ? 'Starting' : `${Math.floor(remains / 60)}m ${remains % 60}s remaining`}
      {' · '}{state?.spend.tokens ?? 0} tokens · ${(state?.spend.usd ?? 0).toFixed(4)} charged · {remainingSpend}</Text>
    {view.runId && <Text dimColor>Run {view.runId}</Text>}
    <Text>Unchecked rules {unchecked.length} · Failed rules {failed.length} · Open findings {state?.findings.length ?? 0}</Text>
    {[...unchecked, ...failed].map(rule => <Text key={rule.id}>{rule.id} · {rule.status} · {rule.requirement}</Text>)}
    {state?.findings.map(finding => <Text key={finding.id}>{finding.severity} · {finding.explanation}</Text>)}
    {state?.files.map(file => <Text key={file.path}>{path.join(state.outputRoot, file.path)}</Text>)}
    {state?.manifest && <Text>Hand-in {state.manifest.status} · {state.manifest.failures.length} outstanding</Text>}
    {state?.issues.map(issue => <Text key={issue}>{issue}</Text>)}
    {view.error && <Text color="red">{view.error}</Text>}
    <Text dimColor>{view.running ? 'Esc cancels the run' : 'Esc returns to chat'}</Text>
  </Box>;
}
