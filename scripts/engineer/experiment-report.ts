export const failureCategories = [
  'missed or replaced file', 'wrong code edition', 'parser omission', 'image measurement',
  'calculation or unit error', 'cross-file mismatch', 'wrong output format or path',
  'safe-but-weak design', 'ran out of time',
] as const;

type Coordinates = { configuration: string; condition: string; task: string; replicate: number };
export type Observation = Coordinates & {
  kind: 'graded' | 'harness-failure' | 'evaluator-fault' | 'ungraded';
  score?: number | null;
  hardRules?: 'passed' | 'failed' | 'unknown';
  seconds?: number | null;
  tokens?: number | null;
  cost?: { usd: number; source: string } | null;
  evidence: string;
  evidenceSha256?: string;
  trace?: string;
  gradedBy?: string;
  failures?: { category: typeof failureCategories[number]; evidence: string }[];
};
const key = (value: Coordinates) => JSON.stringify([value.condition, value.task, value.replicate, value.configuration]);
const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const known = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value);

function metrics(row?: Observation) {
  const available = row && row.kind !== 'evaluator-fault';
  return {
    score: available ? row.score ?? null : null,
    hardRules: available && row.hardRules === 'passed' ? 1 : available && row.hardRules === 'failed' ? 0 : null,
    seconds: available ? row.seconds ?? null : null,
    tokens: available ? row.tokens ?? null : null,
    costUsd: available ? row.cost?.usd ?? null : null,
  };
}

function summarize(rows: (Observation | undefined)[]) {
  const measured = rows.map(metrics);
  const score = measured.map(item => item.score).filter(known);
  const hard = measured.map(item => item.hardRules).filter(known);
  const seconds = measured.map(item => item.seconds).filter(known);
  const tokens = measured.map(item => item.tokens).filter(known);
  const cost = measured.map(item => item.costUsd).filter(known);
  return {
    officialScore: mean(measured.map(item => item.score ?? 0)),
    measuredScore: mean(score), allMustPass: mean(hard), seconds: mean(seconds), tokens: mean(tokens), costUsd: mean(cost),
    pending: rows.filter(row => row === undefined).length,
    coverage: { planned: rows.length, graded: score.length, hardRules: hard.length, seconds: seconds.length,
      tokens: tokens.length, cost: cost.length },
  };
}

export function analyzeExperiment(expected: readonly Coordinates[], observations: readonly Observation[]) {
  const planned = new Map(expected.map(point => [key(point), point]));
  if (planned.size !== expected.length) throw new Error('Duplicate planned trial.');
  const found = new Map<string, Observation>();
  for (const row of observations) {
    const id = key(row);
    if (found.has(id)) throw new Error('Duplicate observation: ' + id);
    if (!planned.has(id)) throw new Error('Unexpected observation: ' + id);
    found.set(id, row);
  }
  const configurations: Record<string, Record<string, ReturnType<typeof summarize>>> = Object.create(null);
  const groups = new Map<string, Coordinates[]>();
  for (const point of expected) {
    const id = JSON.stringify([point.condition, point.configuration]);
    const group = groups.get(id) ?? [];
    group.push(point);
    groups.set(id, group);
  }
  for (const group of groups.values()) {
    const { condition, configuration } = group[0];
    configurations[condition] ??= Object.create(null);
    configurations[condition][configuration] = summarize(group.map(point => found.get(key(point))));
  }
  const delta = (a: number | null, b: number | null) => a === null || b === null ? null : b - a;
  const comparisons = [];
  for (const [condition, cells] of Object.entries(configurations)) {
    for (const from of Object.keys(cells).sort()) {
      const to = 'A' + (Number(from.slice(1)) + 1);
      if (!Object.hasOwn(cells, to)) continue;
      const pairs = groups.get(JSON.stringify([condition, from]))!.flatMap(point => {
        const other = { ...point, configuration: to };
        if (!planned.has(key(other))) return [];
        const a = found.get(key(point));
        const b = found.get(key(other));
        const x = metrics(a);
        const y = metrics(b);
        return [{ task: point.task, replicate: point.replicate, before: a ?? null, after: b ?? null,
          score: delta(x.score, y.score), allMustPass: delta(x.hardRules, y.hardRules), seconds: delta(x.seconds, y.seconds),
          tokens: delta(x.tokens, y.tokens), costUsd: delta(x.costUsd, y.costUsd) }];
      });
      const summaries = (['score', 'allMustPass', 'seconds', 'tokens', 'costUsd'] as const).map(metric => {
        const values = pairs.map(pair => pair[metric]).filter(known);
        const average = mean(values);
        const sampleSd = average !== null && values.length > 1
          ? Math.sqrt(values.reduce((sum, item) => sum + (item - average) ** 2, 0) / (values.length - 1)) : null;
        return [metric, { pairs: values.length, missing: pairs.length - values.length, mean: average, sampleSd }];
      });
      const officialScoreDelta = delta(cells[from].officialScore, cells[to].officialScore);
      comparisons.push({ condition, from, to, pairs, officialScoreDelta, summary: Object.fromEntries(summaries) });
    }
  }
  const trials = expected.map(point => ({ point, observation: found.get(key(point)) ?? null }));
  const failures = Object.fromEntries(failureCategories.map(category => [category, trials.flatMap(({ point, observation }) =>
    (observation?.failures ?? []).filter(item => item.category === category)
      .map(item => ({ point, evidence: item.evidence, result: observation!.evidence })))]));
  const compute = trials.flatMap(({ point, observation }) => {
    const { score, seconds, tokens, costUsd } = metrics(observation ?? undefined);
    return score === null || (seconds === null && tokens === null && costUsd === null) ? [] :
      [{ point, score, seconds, tokens, costUsd, evidence: observation!.evidence, trace: observation!.trace }];
  });
  return { configurations, comparisons, trials, failures, compute };
}

export function computePlot(report: ReturnType<typeof analyzeExperiment>) {
  const xml = (str: string) => str.replace(/[<>&"']/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]!);
  const series = [['seconds', 'Elapsed time (s)'], ['tokens', 'Reported tokens'], ['costUsd', 'Measured cost (USD)']] as const;
  const colors = ['#111827', '#1d4ed8', '#0e7490', '#a16207', '#be185d', '#7c3aed'];
  const rows = series.map(([metric, label], index) => {
    const points = report.compute.filter(item => item[metric] !== null);
    const max = Math.max(1, ...points.map(item => item[metric]!));
    const circles = points.map(({ point, score, evidence, trace, ...values }) =>
      `<circle cx="${50 + 500 * values[metric]! / max}" cy="${200 - 170 * score}" r="4" fill="${colors[Number(point.configuration.slice(1))] ?? colors[0]}"><title>${xml([point.configuration, point.condition, point.task, point.replicate, evidence, trace].join(' · '))}</title></circle>`);
    return `<g transform="translate(0,${index * 250})"><text x="50" y="20">${label}</text><path d="M50 30v170h500" fill="none" stroke="#52606d"/><text x="22" y="35">1</text><text x="22" y="205">0</text><text x="540" y="223">${max}</text>${circles.join('')}${points.length ? '' : '<text x="150" y="123">No measured points</text>'}</g>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 610 790"><title>Score versus compute</title><rect width="610" height="790" fill="white"/><g font-family="sans-serif" font-size="13" fill="#111827">${rows.join('')}${colors.map((color, index) => `<text x="${50 + 65 * index}" y="765" fill="${color}">A${index}</text>`).join('')}</g></svg>\n`;
}
