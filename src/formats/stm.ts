// ===== NIST STM parse / serialize =====
// Line format:  <file-id> <channel> <speaker> <start> <end> [<label>] [text...]
// ';;' lines are comments. Pure module: no DOM, no app state.
//
// The parsed document keeps every original line verbatim so that writing back
// one file id leaves the header, comments and all other files byte-identical.

export interface StmSegment {
  fileId: string;
  channel: string;
  speaker: string;
  start: number;
  end: number;
  /** Label without the angle brackets, e.g. "o,f0,male"; null when absent. */
  label: string | null;
  text: string;
}

export type StmEntry =
  | { kind: 'segment'; raw: string; seg: StmSegment }
  | { kind: 'other'; raw: string };  // comment, blank or unparseable line

export interface StmDocument {
  entries: StmEntry[];
  eol: string;               // '\n' or '\r\n', as found in the source
  trailingEol: boolean;
  bom: boolean;
  /** Decimals used for times (max seen in the file, at least 2). */
  timePrecision: number;
  /** Non-comment lines that could not be parsed (1-based line numbers). */
  badLines: number[];
}

export interface StmFileSummary {
  fileId: string;
  segments: number;
  channels: string[];
  speakers: string[];
  lastEnd: number;
}

// fileId channel speaker start end [<label>] [text]
const LINE_RE = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+<([^>]*)>)?(?:\s+(.*?))?\s*$/;
const NUM_RE = /^[+-]?(\d+\.?\d*|\.\d+)$/;

export const DEFAULT_CHANNEL = '1';

export function defaultSpeakerFor(fileId: string): string {
  return `${fileId}_spk1`;
}

export function parseStmLine(line: string): StmSegment | null {
  const m = LINE_RE.exec(line);
  if (!m) return null;
  const [, fileId, channel, speaker, startStr, endStr, label, text] = m;
  if (!NUM_RE.test(startStr) || !NUM_RE.test(endStr)) return null;
  return {
    fileId, channel, speaker,
    start: parseFloat(startStr),
    end: parseFloat(endStr),
    label: label !== undefined ? label : null,
    text: text ?? '',
  };
}

function decimals(numStr: string): number {
  const i = numStr.indexOf('.');
  return i < 0 ? 0 : numStr.length - i - 1;
}

export function looksLikeStm(text: string): boolean {
  const lines = text.split(/\r?\n/).filter(l => l.trim() && !l.startsWith(';;')).slice(0, 20);
  return lines.length > 0 && lines.every(l => parseStmLine(l) !== null);
}

export function parseStm(text: string): StmDocument {
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const trailingEol = text.endsWith('\n');
  const body = trailingEol ? text.slice(0, text.endsWith('\r\n') ? -2 : -1) : text;
  const lines = body.length ? body.split(/\r?\n/) : [];

  const entries: StmEntry[] = [];
  const badLines: number[] = [];
  let timePrecision = 2;

  lines.forEach((raw, i) => {
    if (raw.startsWith(';;') || raw.trim() === '') {
      entries.push({ kind: 'other', raw });
      return;
    }
    const seg = parseStmLine(raw);
    if (!seg) {
      badLines.push(i + 1);
      entries.push({ kind: 'other', raw });
      return;
    }
    const f = raw.trim().split(/\s+/);
    timePrecision = Math.max(timePrecision, decimals(f[3]), decimals(f[4]));
    entries.push({ kind: 'segment', raw, seg });
  });

  return { entries, eol, trailingEol, bom, timePrecision, badLines };
}

/** File ids in order of first appearance, with simple stats for a picker. */
export function summarizeStm(doc: StmDocument): StmFileSummary[] {
  const map = new Map<string, StmFileSummary & { _ch: Set<string>; _spk: Set<string> }>();
  for (const e of doc.entries) {
    if (e.kind !== 'segment') continue;
    const s = e.seg;
    let sum = map.get(s.fileId);
    if (!sum) {
      sum = { fileId: s.fileId, segments: 0, channels: [], speakers: [], lastEnd: 0, _ch: new Set(), _spk: new Set() };
      map.set(s.fileId, sum);
    }
    sum.segments++;
    sum._ch.add(s.channel);
    sum._spk.add(s.speaker);
    sum.lastEnd = Math.max(sum.lastEnd, s.end);
  }
  return [...map.values()].map(({ _ch, _spk, ...rest }) => ({
    ...rest, channels: [..._ch], speakers: [..._spk],
  }));
}

export function segmentsForFile(doc: StmDocument, fileId: string): StmSegment[] {
  const out: StmSegment[] = [];
  for (const e of doc.entries) {
    if (e.kind === 'segment' && e.seg.fileId === fileId) out.push(e.seg);
  }
  return out;
}

function compareChannel(a: string, b: string): number {
  const na = Number(a), nb = Number(b);
  if (!isNaN(na) && !isNaN(nb)) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** STM fields are whitespace-delimited: make a token safe to write. */
export function sanitizeToken(s: string, fallback: string): string {
  const t = s.trim().replace(/\s+/g, '_');
  return t || fallback;
}

export function formatStmLine(s: StmSegment, precision: number): string {
  const head = [
    s.fileId, s.channel, s.speaker,
    s.start.toFixed(precision), s.end.toFixed(precision),
  ];
  if (s.label !== null) head.push(`<${s.label}>`);
  const text = s.text.replace(/\s*\r?\n\s*/g, ' ').trim();
  return text ? `${head.join(' ')} ${text}` : head.join(' ');
}

/** NIST order within a file: channel, then start time (stable). */
export function sortStmSegments(segs: StmSegment[]): StmSegment[] {
  return [...segs].sort((a, b) => compareChannel(a.channel, b.channel) || a.start - b.start);
}

/** Standalone STM text for the given segments (one or more file ids). */
export function serializeStm(segs: StmSegment[], precision = 2, eol = '\n'): string {
  const lines = sortStmSegments(segs).map(s => formatStmLine(s, precision));
  return lines.length ? lines.join(eol) + eol : '';
}

/**
 * Full document text with every line of `fileId` replaced by `segs`.
 * The new block goes where that file's first line was (appended if the file
 * id is new); every other line is written back verbatim.
 */
export function mergeIntoStm(doc: StmDocument, fileId: string, segs: StmSegment[]): string {
  const block = sortStmSegments(segs).map(s => formatStmLine(s, doc.timePrecision));
  const out: string[] = [];
  let inserted = false;
  for (const e of doc.entries) {
    if (e.kind === 'segment' && e.seg.fileId === fileId) {
      if (!inserted) { out.push(...block); inserted = true; }
      continue;
    }
    out.push(e.raw);
  }
  if (!inserted) out.push(...block);
  return documentText(doc, out);
}

/** The document exactly as parsed (round-trip check). */
export function stmDocumentText(doc: StmDocument): string {
  return documentText(doc, doc.entries.map(e => e.raw));
}

function documentText(doc: StmDocument, lines: string[]): string {
  let text = lines.join(doc.eol);
  if (doc.trailingEol && lines.length) text += doc.eol;
  return (doc.bom ? '﻿' : '') + text;
}
