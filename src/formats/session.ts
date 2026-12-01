// ===== Annota session file (JSON) =====
// A small, editable save of the annotation work, without the audio:
// segments, speakers and STM metadata, plus which audio and transcript they
// belong to. Pure module: no DOM, no app state.

import type { Segment, Speaker } from '../types';

export const SESSION_FORMAT = 'annota-session';
export const SESSION_VERSION = 1;

export interface SessionAudioRef {
  name: string;               // file name the audio was loaded from
  duration: number;           // seconds, to detect a wrong file on reopen
  sampleRate: number;
  channels: number;
}

export interface SessionTranscriptRef {
  format: 'stm';
  sourceName: string;         // STM the segments were opened from
  fileId: string;
  timePrecision: number;
}

export interface SessionSegment {
  start: number;
  end: number;
  text: string;
  speaker: string | null;     // id into `speakers`
  channel?: string;
  label?: string | null;
  category: string;
}

export interface SessionFile {
  format: typeof SESSION_FORMAT;
  version: number;
  savedAt: string;            // ISO timestamp
  audio: SessionAudioRef | null;
  transcript: SessionTranscriptRef | null;
  speakersEnabled: boolean;
  speakers: Speaker[];
  segments: SessionSegment[];
  view?: { cursorTime?: number };
}

export interface SessionInput {
  audio: SessionAudioRef | null;
  transcript: SessionTranscriptRef | null;
  speakersEnabled: boolean;
  speakers: Speaker[];
  segments: Segment[];
  view?: { cursorTime?: number };
  now?: Date;
}

export function buildSession(input: SessionInput): SessionFile {
  const speakerIds = new Set(input.speakers.map(s => s.id));
  const segments = [...input.segments]
    .sort((a, b) => a.start - b.start)
    .map(s => {
      const out: SessionSegment = {
        start: s.start,
        end: s.end,
        text: s.text,
        speaker: s.speakerId && speakerIds.has(s.speakerId) ? s.speakerId : null,
        category: s.category,
      };
      if (s.channel !== undefined) out.channel = s.channel;
      if (s.label !== undefined) out.label = s.label;
      return out;
    });
  return {
    format: SESSION_FORMAT,
    version: SESSION_VERSION,
    savedAt: (input.now ?? new Date()).toISOString(),
    audio: input.audio,
    transcript: input.transcript,
    speakersEnabled: input.speakersEnabled,
    speakers: input.speakers.map(({ id, name, color }) => ({ id, name, color })),
    segments,
    view: input.view,
  };
}

export function serializeSession(session: SessionFile): string {
  return JSON.stringify(session, null, 2) + '\n';
}

/** Cheap check used to route a dropped/imported .json file. */
export function isSessionJson(text: string): boolean {
  const head = text.slice(0, 200);
  return head.includes('"format"') && head.includes(`"${SESSION_FORMAT}"`);
}

// ----- parsing / validation -----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && isFinite(v);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

function fail(msg: string): never {
  throw new Error(`Invalid session file: ${msg}`);
}

/** Parse and validate a session file; throws a readable error on bad input. */
export function parseSession(text: string): SessionFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    fail(`not valid JSON (${(e as Error).message})`);
  }
  if (!isObj(raw) || raw.format !== SESSION_FORMAT) fail(`missing "format": "${SESSION_FORMAT}"`);
  const version = raw.version;
  if (!isNum(version)) fail('missing "version"');
  if (version > SESSION_VERSION) {
    fail(`version ${version} was written by a newer Annota (this one reads up to ${SESSION_VERSION})`);
  }

  let audio: SessionAudioRef | null = null;
  if (isObj(raw.audio)) {
    audio = {
      name: str(raw.audio.name),
      duration: isNum(raw.audio.duration) ? raw.audio.duration : 0,
      sampleRate: isNum(raw.audio.sampleRate) ? raw.audio.sampleRate : 0,
      channels: isNum(raw.audio.channels) ? raw.audio.channels : 0,
    };
  }

  let transcript: SessionTranscriptRef | null = null;
  if (isObj(raw.transcript)) {
    const t = raw.transcript;
    if (t.format !== 'stm' || typeof t.fileId !== 'string' || !t.fileId) fail('"transcript" needs format "stm" and a fileId');
    transcript = {
      format: 'stm',
      sourceName: str(t.sourceName, `${t.fileId}.stm`),
      fileId: t.fileId,
      timePrecision: isNum(t.timePrecision) ? Math.max(0, Math.min(6, Math.round(t.timePrecision))) : 2,
    };
  }

  if (!Array.isArray(raw.speakers)) fail('"speakers" must be an array');
  const speakers: Speaker[] = [];
  const seen = new Set<string>();
  raw.speakers.forEach((s, i) => {
    if (!isObj(s) || typeof s.id !== 'string' || !s.id) fail(`speaker #${i + 1} has no id`);
    if (seen.has(s.id)) fail(`duplicate speaker id "${s.id}"`);
    seen.add(s.id);
    speakers.push({ id: s.id, name: str(s.name, s.id), color: str(s.color, '#6b7280') });
  });

  if (!Array.isArray(raw.segments)) fail('"segments" must be an array');
  const segments: SessionSegment[] = raw.segments.map((s, i) => {
    if (!isObj(s) || !isNum(s.start) || !isNum(s.end)) fail(`segment #${i + 1} needs numeric start and end`);
    const speaker = typeof s.speaker === 'string' ? s.speaker : null;
    if (speaker !== null && !seen.has(speaker)) fail(`segment #${i + 1} refers to unknown speaker "${speaker}"`);
    const out: SessionSegment = {
      start: s.start,
      end: s.end,
      text: str(s.text),
      speaker,
      category: str(s.category, 'speech'),
    };
    if (s.channel != null) out.channel = String(s.channel);
    if (typeof s.label === 'string' || s.label === null) out.label = s.label;
    return out;
  });

  const view = isObj(raw.view)
    ? { cursorTime: isNum(raw.view.cursorTime) ? raw.view.cursorTime : undefined }
    : undefined;

  return {
    format: SESSION_FORMAT,
    version,
    savedAt: str(raw.savedAt),
    audio,
    transcript,
    speakersEnabled: raw.speakersEnabled !== false,
    speakers,
    segments,
    view,
  };
}

/** Session segments as editor segments (fresh ids from `makeId`). */
export function sessionSegmentsToSegments(session: SessionFile, makeId: () => string): Segment[] {
  return session.segments.map(s => {
    const seg: Segment = {
      id: makeId(),
      start: s.start,
      end: s.end,
      text: s.text,
      speakerId: s.speaker,
      category: s.category,
    };
    if (s.channel !== undefined) seg.channel = s.channel;
    if (s.label !== undefined) seg.label = s.label;
    return seg;
  });
}

/** Base name the session's audio is expected to have (for matching files). */
export function expectedAudioBase(session: SessionFile): string | null {
  if (session.transcript) return session.transcript.fileId;
  if (session.audio?.name) return session.audio.name.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  return null;
}
