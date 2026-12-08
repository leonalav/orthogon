import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from './pagination.js';
import { runEngineerHelper } from './pdf.js';
import type { FileEntry, SourceRecord } from './types.js';

export type ParseOutput = (name: string, bytes: Buffer) => Promise<{ entry: FileEntry; records: SourceRecord[] }>;
export type OutputResult = { path: string; status: 'passed' | 'failed' | 'unresolved'; sha256?: string; diagnostic?: string; members?: OutputResult[] };

export async function exactPath(root: string, name: string) {
  if (typeof name !== 'string' || /[\\:\x00-\x1f]/.test(name)) throw new Error('Invalid container path.');
  const parts = name.replace(/^\//, '').replace(/\/$/, '').split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Ambiguous or escaping container path.');
  let current = await fs.realpath(root);
  for (const part of parts) {
    const children = await fs.readdir(current, { withFileTypes: true });
    const child = children.find(entry => entry.name === part);
    if (!child) throw new Error('Required path is absent with exact container spelling.');
    if (child.isSymbolicLink()) throw new Error('Symbolic links are unsupported in deliverables.');
    current = path.join(current, part);
  }
  return current;
}

export async function validateOutput(name: string, bytes: Buffer, parse: ParseOutput, requiredMembers: string[] = [], depth = 0): Promise<OutputResult> {
  const digest = sha256(bytes);
  const result = (status: OutputResult['status'], diagnostic?: string): OutputResult => ({ path: name, sha256: digest, status, diagnostic });
  if (!bytes.length) return result('failed', 'File is empty.');
  const extension = path.extname(name).toLowerCase();
  try {
    if (extension === '.zip') {
      if (depth >= 3) return result('unresolved', 'Nested archive exceeds inspection depth.');
      const archive = JSON.parse((await runEngineerHelper('archive.py', bytes, [])).toString());
      if (archive.error) return result('failed', 'Invalid ZIP: ' + archive.error);
      const members: OutputResult[] = [];
      for (const item of archive.members) {
        members.push(item.error ? { path: item.path, status: 'failed', diagnostic: item.error }
          : await validateOutput(item.path, Buffer.from(item.data, 'base64'), parse, [], depth + 1));
      }
      for (const required of requiredMembers) if (!members.some(member => member.path === required))
        members.push({ path: required, status: 'failed', diagnostic: 'Required ZIP member missing.' });
      return { ...result(members.length && members.every(member => member.status === 'passed') ? 'passed' : 'failed'), members };
    }
    if (bytes.subarray(0, 4).toString() === 'PK\u0003\u0004' && !['.xlsx', '.xlsm', '.docx'].includes(extension))
      return result('failed', 'ZIP content does not match file extension.');
    if (bytes.subarray(0, 5).toString() === '%PDF-' && extension !== '.pdf') return result('failed', 'PDF content does not match file extension.');
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && extension !== '.png') return result('failed', 'PNG content does not match file extension.');
    if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) && !['.jpg', '.jpeg'].includes(extension)) return result('failed', 'JPEG content does not match file extension.');
    if (extension === '.json') JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const { entry } = await parse(name, bytes);
    if (entry.status === 'unsupported') return result('unresolved', 'No format parser available.');
    if (entry.status !== 'extracted') return result('failed', entry.diagnostics.map(item => item.message).join('; ') || 'Format parser failed.');
    return result('passed');
  } catch (error) { return result('failed', error instanceof Error ? error.message : 'Format validation failed.'); }
}

export async function checkOutput(root: string, name: string, parse: ParseOutput, format?: string, requiredMembers: string[] = []): Promise<OutputResult> {
  try {
    const location = await exactPath(root, name);
    const stat = await fs.lstat(location);
    if (name.endsWith('/')) {
      if (!stat.isDirectory()) throw new Error('Required output directory is not a directory.');
      const members: OutputResult[] = [];
      for (const child of (await fs.readdir(location, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const childPath = name + child.name + (child.isDirectory() ? '/' : '');
        members.push(await checkOutput(root, childPath, parse, format));
      }
      return { path: name, members, status: members.length && members.every(member => member.status === 'passed') ? 'passed' : 'failed' };
    }
    if (!stat.isFile()) throw new Error('Required output is not a regular file.');
    if (format && path.extname(name).slice(1).toLowerCase() !== format.replace(/^\./, '').toLowerCase()) throw new Error('Declared format and output extension disagree.');
    return validateOutput(name, await fs.readFile(location), parse, requiredMembers);
  } catch (error) { return { path: name, status: 'failed', diagnostic: error instanceof Error ? error.message : 'Output check failed.' }; }
}
