// Session file checks for src/formats/session.ts
// Usage: npm run test:session [-- file.stm]
// With an STM: every file id goes STM -> segments -> session JSON -> segments
// -> STM write-back, and must reproduce the original file byte for byte.

import { readFileSync } from 'node:fs';
import {
  buildSession, serializeSession, parseSession, isSessionJson,
  sessionSegmentsToSegments, expectedAudioBase,
} from '../src/formats/session.ts';
import { parseStm, summarizeStm, segmentsForFile, mergeIntoStm } from '../src/formats/stm.ts';
import type { StmSegment } from '../src/formats/stm.ts';
import type { Segment, Speaker } from '../src/types.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? '\n     ' + detail : ''}`);
}
function throws(fn: () => unknown, re: RegExp): boolean {
  try { fn(); return false; } catch (e) { return re.test((e as Error).message); }
}
let n = 0;
const nextId = () => `seg_${++n}`;

// Mirrors SegmentTrack.importStm / toStmSegments (speaker per STM spkid).
function stmToModel(recs: StmSegment[]): { speakers: Speaker[]; segments: Segment[] } {
  const speakers: Speaker[] = [];
  const byName = new Map<string, string>();
  const segments = recs.map(r => {
    let id = byName.get(r.speaker);
    if (!id) { id = `spk_${byName.size + 1}`; byName.set(r.speaker, id); speakers.push({ id, name: r.speaker, color: '#4f46e5' }); }
    return { id: nextId(), start: r.start, end: r.end, text: r.text, speakerId: id, category: 'speech', channel: r.channel, label: r.label };
  });
  return { speakers, segments };
}
function modelToStm(fileId: string, speakers: Speaker[], segs: Segment[]): StmSegment[] {
  const names = new Map(speakers.map(s => [s.id, s.name]));
  return segs.map(s => ({
    fileId, channel: s.channel ?? '1',
    speaker: (s.speakerId && names.get(s.speakerId)) || `${fileId}_spk1`,
    start: s.start, end: s.end, label: s.label ?? null, text: s.text,
  }));
}

// ----- synthetic -----
{
  const speakers: Speaker[] = [{ id: 'spk_a', name: 'Caller A', color: '#10b981' }];
  const segments: Segment[] = [
    { id: 'x2', start: 2, end: 3, text: 'second', speakerId: null, category: 'noise' },
    { id: 'x1', start: 0.5, end: 1.25, text: 'أهلا وسهلا', speakerId: 'spk_a', category: 'speech', channel: '2', label: 'o,f0,male' },
    { id: 'x3', start: 4, end: 5, text: '', speakerId: 'spk_gone', category: 'speech', label: null },
  ];
  const json = serializeSession(buildSession({
    audio: { name: 'call.1.wav', duration: 61.5, sampleRate: 8000, channels: 2 },
    transcript: { format: 'stm', sourceName: 'all.stm', fileId: 'call.1', timePrecision: 2 },
    speakersEnabled: true, speakers, segments, view: { cursorTime: 12.5 },
    now: new Date('2026-12-01T10:00:00Z'),
  }));
  check('isSessionJson', isSessionJson(json) && !isSessionJson('[{"start":0}]'));
  const s = parseSession(json);
  check('header fields', s.version === 1 && s.savedAt === '2026-12-01T10:00:00.000Z' && s.audio?.name === 'call.1.wav' && s.transcript?.fileId === 'call.1');
  check('segments sorted by start', s.segments.map(x => x.text).join('|') === 'أهلا وسهلا|second|');
  check('channel/label/category kept', s.segments[0].channel === '2' && s.segments[0].label === 'o,f0,male' && s.segments[1].category === 'noise');
  check('label null kept, absent stays absent', s.segments[2].label === null && !('label' in s.segments[1]) && !('channel' in s.segments[1]));
  check('dangling speaker id dropped on save', s.segments[2].speaker === null);
  check('speaker kept with id/name/color', s.speakers.length === 1 && s.speakers[0].name === 'Caller A' && s.speakers[0].color === '#10b981');
  check('view cursor', s.view?.cursorTime === 12.5);
  const back = sessionSegmentsToSegments(s, nextId);
  check('to editor segments', back.length === 3 && back[0].speakerId === 'spk_a' && back[0].channel === '2' && back.every(b => b.id.startsWith('seg_')));
  check('stable re-serialize', serializeSession({ ...s }) === json);
  check('expectedAudioBase: transcript fileId', expectedAudioBase(s) === 'call.1');
  check('expectedAudioBase: audio name w/o transcript', expectedAudioBase({ ...s, transcript: null }) === 'call.1');

  check('rejects non-session JSON', throws(() => parseSession('[1,2]'), /format/));
  check('rejects bad JSON', throws(() => parseSession('{oops'), /not valid JSON/));
  check('rejects newer version', throws(() => parseSession(JSON.stringify({ format: 'annota-session', version: 99, speakers: [], segments: [] })), /newer Annota/));
  check('rejects unknown speaker ref', throws(() => parseSession(JSON.stringify({ format: 'annota-session', version: 1, speakers: [], segments: [{ start: 0, end: 1, speaker: 'nope' }] })), /unknown speaker/));
  check('rejects non-numeric times', throws(() => parseSession(JSON.stringify({ format: 'annota-session', version: 1, speakers: [], segments: [{ start: '0', end: 1 }] })), /numeric start/));
  check('rejects duplicate speaker ids', throws(() => parseSession(JSON.stringify({ format: 'annota-session', version: 1, speakers: [{ id: 'a' }, { id: 'a' }], segments: [] })), /duplicate/));
  const minimal = parseSession(JSON.stringify({ format: 'annota-session', version: 1, speakers: [], segments: [{ start: 1, end: 2 }] }));
  check('minimal file gets defaults', minimal.audio === null && minimal.transcript === null && minimal.speakersEnabled && minimal.segments[0].text === '' && minimal.segments[0].category === 'speech');
}

// ----- real STM through a session and back -----
for (const path of process.argv.slice(2)) {
  const src = readFileSync(path, 'utf8');
  const doc = parseStm(src);
  let bad = 0, first = '';
  for (const { fileId } of summarizeStm(doc)) {
    const { speakers, segments } = stmToModel(segmentsForFile(doc, fileId));
    const json = serializeSession(buildSession({
      audio: { name: `${fileId}.wav`, duration: 0, sampleRate: 8000, channels: 1 },
      transcript: { format: 'stm', sourceName: path, fileId, timePrecision: doc.timePrecision },
      speakersEnabled: true, speakers, segments,
    }));
    const s = parseSession(json);
    const out = mergeIntoStm(doc, fileId, modelToStm(fileId, s.speakers, sessionSegmentsToSegments(s, nextId)));
    if (out !== src) { bad++; first ||= fileId; }
  }
  check(`${path}: STM -> session -> STM unchanged for every file id`, bad === 0, `${bad} differ, first ${first}`);
}

console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
process.exit(failures ? 1 : 0);
