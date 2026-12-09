export interface HandInEvidence {
  value: string;
  quote: string;
  line: number;
}

type HandInField = { status: 'explicit'; value: string; evidence: HandInEvidence[] }
  | { status: 'missing' | 'conflicting'; value?: undefined; evidence: HandInEvidence[] };

export interface HandIn {
  task: string;
  path: HandInField;
  format: HandInField;
}

export function outputContract(contract: HandIn) {
  const required: HandInEvidence[] = [];
  const members: HandInEvidence[] = [];
  const message: HandInEvidence[] = [];
  for (const [index, quote] of contract.task.split(/\r\n|\n|\r/).entries()) {
    const match = /^\s*(Required output|Output directory|Required archive member|Final message)\s*:\s*(.*?)\s*$/i.exec(quote);
    if (!match) continue;
    const item = { value: match[2].replace(/^`(.*)`$/, '$1'), quote, line: index + 1 };
    switch (match[1].toLowerCase()) {
      case 'required output': required.push(item); break;
      case 'output directory': required.push({ ...item, value: item.value.replace(/\/$/, '') + '/' }); break;
      case 'required archive member': members.push(item); break;
      case 'final message': message.push(item); break;
    }
  }
  const paths = [...new Set([...required.map(item => item.value), ...(contract.path.status === 'explicit' ? [contract.path.value] : [])])];
  const finalMessage = field(message.map(item => ({ ...item, value: item.value.toLowerCase() })));
  return { paths, required, members, finalMessage, original: contract,
    conflicts: [...(contract.path.status === 'conflicting' ? ['Conflicting output paths'] : []),
      ...(contract.format.status === 'conflicting' ? ['Conflicting output formats'] : []),
      ...(finalMessage.status === 'conflicting' ? ['Conflicting final-message requirements'] : []),
      ...(!paths.length && finalMessage.value !== 'required' ? ['Missing output contract'] : [])] };
}

function field(evidence: HandInEvidence[]): HandInField {
  const values = new Set(evidence.map(item => item.value));
  if (values.size === 1) return { status: 'explicit', value: evidence[0].value, evidence };
  return { status: values.size > 1 ? 'conflicting' : 'missing', evidence };
}

/** Preserve original spelling, separators and evidence. The only input is task text. */
export function captureHandIn(task: string): HandIn {
  const paths: HandInEvidence[] = [];
  const describedPaths: HandInEvidence[] = [];
  const formats: HandInEvidence[] = [];
  let outputSection = false;
  for (const [index, quote] of task.split(/\r\n|\n|\r/).entries()) {
    const add = (list: HandInEvidence[], value: string) => {
      const trimmed = value.trim();
      const delimiters = ['\x60', '"', "'"];
      const unquoted = delimiters.includes(trimmed[0]) && trimmed.endsWith(trimmed[0])
        ? trimmed.slice(1, -1) : trimmed;
      if (unquoted) list.push({ value: unquoted, quote, line: index + 1 });
    };
    const heading = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(quote);
    if (heading) outputSection = /^(?:expected|required) outputs?$|^deliverables$/i.test(heading[1]);
    if (outputSection) {
      const declaration = /^\s*(?:[-*]\s+)?(?:one|an?)\s+(?:[\w-]+\s+){0,6}(?:script|file|model|report|spreadsheet|workbook|archive)\s+(?:at|in)\s+(\x60\/?[\w. -]+(?:\/[\w. -]+)*\.[\w-]+\x60)/i.exec(quote);
      if (declaration) add(describedPaths, declaration[1]);
    }
    const label = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:(?:output|deliverable|hand[- ]?in)\s+)?(path|format)\s*:(?:\*\*)?\s*(.*?)\s*$/i.exec(quote);
    if (label) {
      add(label[1].toLowerCase() === 'path' ? paths : formats, label[2]);
      continue;
    }
    for (const match of quote.matchAll(/\b(?:create|write|save)\s+(?:an?\s+)?(?:output\s+)?file\s+(?:named|called)\s+(\x60[^\x60]+\x60|"[^"]+"|'[^']+')/gi)) {
      const name = match[1].slice(1, -1);
      const suffix = quote.slice(match.index + match[0].length);
      const directory = /^\s+in\s+the\s+(?:current\s+)?working directory\s*\(\s*\x60(\/[^\x60\r\n]*)\x60\s*\)/i.exec(suffix)?.[1];
      add(paths, directory && !/[\\/]/.test(name) ? directory.replace(/\/$/, '') + '/' + name : match[1]);
    }
    for (const match of quote.matchAll(/\b(?:save|write|submit|deliver|hand in)\b[^.\r\n\x60]*?\b(?:to|at|under|into|in)\s+(\x60[^\x60]+\x60|"[^"]+"|'[^']+'|\/[^\s,;]+)/gi)) {
      add(paths, match[1].startsWith('/') ? match[1].replace(/\.$/, '') : match[1]);
      const remainder = quote.slice(match.index + match[0].length);
      const format = /^\s+as\s+(?:an?\s+)?(\x60[^\x60]+\x60|[A-Z0-9][A-Z0-9+_-]*)(?=[.,;\s]|$)/i.exec(remainder);
      if (format) add(formats, format[1]);
    }
  }
  return { task, path: field(paths.length ? paths : describedPaths), format: field(formats) };
}
