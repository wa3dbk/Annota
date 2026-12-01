// STM round-trip checks for src/formats/stm.ts
// Usage: npm run test:stm [-- file.stm ...]
// Node >= 22.6 (runs TypeScript via --experimental-strip-types).

import { readFileSync } from 'node:fs';
import {
  parseStm, stmDocumentText, summarizeStm, segmentsForFile, mergeIntoStm,
  serializeStm, looksLikeStm, defaultSpeakerFor,
} from '../src/formats/stm.ts';
import type { StmSegment } from '../src/formats/stm.ts';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? '\n     ' + detail : ''}`);
}
function firstDiff(a: string, b: string): string {
  const al = a.split('\n'), bl = b.split('\n');
  for (let i = 0; i < Math.max(al.length, bl.length); i++) {
    if (al[i] !== bl[i]) return `line ${i + 1}:\n       want: ${JSON.stringify(al[i])}\n       got:  ${JSON.stringify(bl[i])}`;
  }
  return '';
}

// ----- synthetic cases -----
{
  const src = [
    ';; header',
    'A 1 A_spk 0.50 1.25 <o,f0,male> hello world',
    'A 1 A_spk 2.00 3.00',
    'A 2 B_spk 1.00 2.00 <o,f0,female>',
    'B 1 spkB 0.000 1.500 no label here',
    ';; trailing comment',
    '',
  ].join('\n');
  const doc = parseStm(src);
  check('synthetic: verbatim round-trip', stmDocumentText(doc) === src, firstDiff(src, stmDocumentText(doc)));
  check('synthetic: precision = max decimals (3)', doc.timePrecision === 3);
  const sums = summarizeStm(doc);
  check('synthetic: file ids in order', sums.map(s => s.fileId).join() === 'A,B');
  check('synthetic: channels of A', sums[0].channels.join() === '1,2');
  const a = segmentsForFile(doc, 'A');
  check('synthetic: label parsed', a[0].label === 'o,f0,male' && a[0].text === 'hello world');
  check('synthetic: empty text', a[1].label === null && a[1].text === '');
  check('synthetic: label, no text', a[2].label === 'o,f0,female' && a[2].text === '');
  check('synthetic: looksLikeStm', looksLikeStm(src) && !looksLikeStm('WEBVTT\n\n00:00.000 --> 00:01.000\nhi'));

  // Edit A: drop one line, add a segment with default metadata
  const edited: StmSegment[] = [a[0], a[2], {
    fileId: 'A', channel: '1', speaker: defaultSpeakerFor('A'),
    start: 4, end: 5.5, label: null, text: 'new\nline',
  }];
  const merged = mergeIntoStm(doc, 'A', edited);
  const want = [
    ';; header',
    'A 1 A_spk 0.500 1.250 <o,f0,male> hello world',
    'A 1 A_spk1 4.000 5.500 new line',
    'A 2 B_spk 1.000 2.000 <o,f0,female>',
    'B 1 spkB 0.000 1.500 no label here',
    ';; trailing comment',
    '',
  ].join('\n');
  check('synthetic: merge edits one file, sorted by channel/start', merged === want, firstDiff(want, merged));

  const appended = mergeIntoStm(doc, 'C', [{ fileId: 'C', channel: '1', speaker: 'x', start: 0, end: 1, label: null, text: 'c' }]);
  check('synthetic: new file id appended', appended.endsWith('C 1 x 0.000 1.000 c\n'));

  const crlf = 'X 1 s 0.00 1.00 a\r\nX 1 s 1.00 2.00 b\r\n';
  const cdoc = parseStm(crlf);
  check('synthetic: CRLF preserved', mergeIntoStm(cdoc, 'X', segmentsForFile(cdoc, 'X')) === crlf);

  check('synthetic: serializeStm', serializeStm(a, 2) === 'A 1 A_spk 0.50 1.25 <o,f0,male> hello world\nA 1 A_spk 2.00 3.00\nA 2 B_spk 1.00 2.00 <o,f0,female>\n');

  const bad = parseStm('A 1 s 0.0 1.0 ok\nnot an stm line\n');
  check('synthetic: unparseable line reported and kept', bad.badLines.join() === '2' && stmDocumentText(bad) === 'A 1 s 0.0 1.0 ok\nnot an stm line\n');
}

// ----- real files: verbatim + per-file-id regeneration must be identical -----
for (const path of process.argv.slice(2)) {
  const src = readFileSync(path, 'utf8');
  const doc = parseStm(src);
  check(`${path}: verbatim round-trip`, stmDocumentText(doc) === src);
  check(`${path}: no unparseable lines`, doc.badLines.length === 0, `lines ${doc.badLines.slice(0, 10).join(', ')}`);
  const ids = summarizeStm(doc);
  let bad = 0, detail = '';
  for (const { fileId } of ids) {
    const out = mergeIntoStm(doc, fileId, segmentsForFile(doc, fileId));
    if (out !== src) { bad++; detail ||= `${fileId} ${firstDiff(src, out)}`; }
  }
  check(`${path}: regenerate each of ${ids.length} file ids unchanged`, bad === 0, `${bad} differ; first: ${detail}`);
}

console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
process.exit(failures ? 1 : 0);
