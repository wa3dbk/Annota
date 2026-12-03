// ===== App: Entry Point =====

import { setupHiDPICanvas, clamp, formatTime, getElementSize, debounce, uniqueId, ColorMaps } from '../utils';
import { fft, createWindow, WindowFunctions } from '../fft';
import { Viewport } from '../viewport';
import { AudioEngine } from '../audio-engine';
import { WaveformRenderer } from '../waveform';
import { SpectrogramRenderer } from '../spectrogram';
import { OverviewRenderer } from '../overview';
import { TimeRuler } from '../timeline';
import { SelectionManager } from '../selection';
import { SegmentTrack } from '../segment-track';
import { SpeakerManager } from '../speaker-manager';
import { SpectrumAnalyzer } from '../analysis/spectrum';
import { UndoManager } from '../undo';
import { ProjectManager } from '../project';
import { Clipboard } from '../clipboard';
import { AudioEffects } from '../effects';
import { ParametricEQ } from '../effects/eq';
import { Compressor } from '../effects/compressor';
import { Reverb } from '../effects/reverb';
import { NoiseReduction } from '../effects/noise-reduction';
import { TimeStretch } from '../effects/time-stretch';
import { Resampler } from '../resampler';
import { Filterbank } from '../analysis/filterbank';
import { MFCC } from '../analysis/mfcc';
import { Icons } from '../ui/icons';
import { ContextMenu } from '../ui/context-menu';
import { MenuBar } from '../ui/menu-bar';
import { ThemeManager } from '../ui/theme';
import { AnalysisPanel } from '../ui/analysis-panel';
import { showStmOpenDialog, audioBaseName } from '../ui/stm-open-dialog';
import { parseStm, summarizeStm, segmentsForFile, mergeIntoStm, looksLikeStm } from '../formats/stm';
import {
  buildSession, serializeSession, parseSession, isSessionJson,
  sessionSegmentsToSegments, expectedAudioBase,
} from '../formats/session';
import { getDOMRefs } from './dom-refs';
import type { DOMRefs } from './dom-refs';
import type { EQBand, ViewMode, Segment, MenuItem, VideoDisplayMode, TranscriptSource, ProjectSaveData, SerializedAudioBuffer, SerializedTrack } from '../types';

// ===== DOM Elements =====
const dom = getDOMRefs();

// ===== Core Systems =====
const viewport = new Viewport();
const audioEngine = new AudioEngine();
const waveformRenderer = new WaveformRenderer(dom.waveformCanvas, viewport, audioEngine);
const spectrogramRenderer = new SpectrogramRenderer(dom.spectrogramCanvas, viewport, audioEngine);
const timeRuler = new TimeRuler(dom.timelineCanvas, viewport);
const overview = new OverviewRenderer(dom.overviewCanvas, viewport, audioEngine, waveformRenderer);
const selectionManager = new SelectionManager(dom.selectionCanvas, dom.cursorCanvas, viewport);
const speakerManager = new SpeakerManager();
const segmentTrack = new SegmentTrack(dom.segmentCanvas, dom.segmentEditor, viewport, speakerManager);
const spectrumAnalyzer = new SpectrumAnalyzer();
const undoManager = new UndoManager();
const projectManager = new ProjectManager();
const clipboard = new Clipboard();
const contextMenu = new ContextMenu();
const themeManager = new ThemeManager();
const menuBar = new MenuBar(dom.menuBarContainer);
const analysisPanel = new AnalysisPanel();

// ===== Additional tracks =====
interface ExtraTrack {
  id: number;
  name: string;
  engine: AudioEngine;
  waveform: WaveformRenderer;
  canvas: HTMLCanvasElement;
  container: HTMLElement;
  row: HTMLElement;
  muted: boolean;
  solo: boolean;
  pan: number;
  volume: number;
  panNode: StereoPannerNode | null;
}

const extraTracks: ExtraTrack[] = [];
let trackIdCounter = 0;

// ===== State =====
let viewMode: ViewMode = 'waveform';
let isLoaded = false;
let animFrameId: number | null = null;
let snapEnabled = false;
let mainTrackMuted = false;
let mainTrackSolo = false;
let _fadeType: string = 'in';
let _noiseProfile: Float32Array | null = null;
let _eqBands: EQBand[] = ParametricEQ.defaultBands();

// Transcript the segments came from (STM write-back) and the loaded audio's file name
let transcriptSource: TranscriptSource | null = null;
let currentAudioName: string | null = null;
let currentSessionName: string | null = null;  // last session file opened/saved

// Video state
let videoDisplayMode: VideoDisplayMode = 'floating';
let hasVideoSource: boolean = false;
let isYouTubeMode: boolean = false;
let youtubePlayer: any = null;
let youtubeApiLoaded: boolean = false;

// ===== Theme Integration =====
function applyThemeColors(): void {
  const colors = themeManager.colors;
  segmentTrack.setThemeColors(colors);
  waveformRenderer.themeColors = colors;
  spectrogramRenderer.themeColors = colors;
  overview.themeColors = colors;
  timeRuler.themeColors = colors;
  selectionManager.themeColors = colors;
  for (const t of extraTracks) {
    t.waveform.themeColors = colors;
  }
}
applyThemeColors();
themeManager.onChange(() => {
  applyThemeColors();
  redrawAll();
});

// ===== Snap to grid =====
function getSnapInterval(): number {
  const visDur = viewport.visibleDuration;
  if (visDur < 1) return 0.01;
  if (visDur < 5) return 0.05;
  if (visDur < 15) return 0.1;
  if (visDur < 60) return 0.5;
  if (visDur < 300) return 1;
  return 5;
}

function snapTime(time: number): number {
  if (!snapEnabled) return time;
  const interval = getSnapInterval();
  return Math.round(time / interval) * interval;
}

// ===== Segment row height =====
// The segment row grows/shrinks so every segment's full (wrapped) text is
// visible, up to half of the tracks area. Resizing it by hand turns this off
// until the next file is loaded.
let segmentRowManualHeight = false;
// Height last applied by auto-fit. Tracked here rather than read back from the
// style: browsers serialize flex 'none' as '0 0 auto', so a style check never
// matched and redrawAll -> updateSizes -> redrawAll recursed forever.
let segmentRowAppliedHeight = -1;
let autoFitInProgress = false;
const SEGMENT_ROW_MIN = 80;

function autoFitSegmentRow(): boolean {
  if (segmentRowManualHeight || !isLoaded || autoFitInProgress) return false;
  const cap = Math.max(SEGMENT_ROW_MIN, Math.floor(dom.tracksArea.clientHeight * 0.5));
  const want = clamp(Math.ceil(segmentTrack.requiredHeight()), SEGMENT_ROW_MIN, cap);
  if (Math.abs(segmentRowAppliedHeight - want) < 2) return false;
  const row = dom.segmentRow;
  row.style.flex = 'none';
  row.style.height = want + 'px';
  segmentRowAppliedHeight = want;
  return true;
}

// ===== Track Resize Handles =====
function addResizeHandle(row: HTMLElement): void {
  const handle = document.createElement('div');
  handle.className = 'track-resize-handle';
  row.appendChild(handle);

  let startY = 0;
  let startHeight = 0;

  const onMouseMove = (e: MouseEvent) => {
    const newHeight = Math.max(80, startHeight + (e.clientY - startY));
    row.style.flex = 'none';
    row.style.height = newHeight + 'px';
    updateSizes();
  };

  const onMouseUp = () => {
    if (row === dom.segmentRow) segmentRowManualHeight = true;  // stop auto-fitting it
    handle.classList.remove('active');
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
  };

  handle.addEventListener('mousedown', (e: MouseEvent) => {
    e.preventDefault();
    startY = e.clientY;
    startHeight = row.getBoundingClientRect().height;
    handle.classList.add('active');
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  });
}

// Add resize handles to the main track and segment rows
addResizeHandle(document.getElementById('track-row')!);
addResizeHandle(document.getElementById('segment-row')!);

// ===== Sizing =====
function updateSizes(): void {
  const trackSize = getElementSize(dom.trackContainer);
  const timelineSize = getElementSize(dom.timelineContainer);
  const segmentSize = getElementSize(dom.segmentContainer);

  viewport.setCanvasSize(trackSize.width, trackSize.height);

  timeRuler.resize(timelineSize.width, timelineSize.height);
  waveformRenderer.resize(trackSize.width, trackSize.height);
  spectrogramRenderer.resize(trackSize.width, trackSize.height);
  selectionManager.resize(trackSize.width, trackSize.height);
  segmentTrack.resize(segmentSize.width, segmentSize.height);
  const overviewSize = getElementSize(dom.scrollbarTrack);
  overview.resize(overviewSize.width, overviewSize.height);

  if (dom.dbScaleCanvas) {
    setupHiDPICanvas(dom.dbScaleCanvas, 40, trackSize.height);
  }
  if (dom.freqScaleCanvas) {
    setupHiDPICanvas(dom.freqScaleCanvas, 40, trackSize.height);
  }

  for (const t of extraTracks) {
    const sz = getElementSize(t.container);
    t.waveform.resize(sz.width, sz.height);
  }

  redrawAll();
}

// ===== Rendering =====
// Wheel/trackpad and drag events can fire many times per frame: redraw at most
// once per animation frame for those.
let redrawPending = false;
function requestRedraw(): void {
  if (redrawPending) return;
  redrawPending = true;
  requestAnimationFrame(() => { redrawPending = false; redrawAll(); });
}

function redrawAll(): void {
  timeRuler.draw();

  if (viewMode === 'waveform') {
    dom.waveformCanvas.style.display = '';
    dom.spectrogramCanvas.style.display = 'none';
    waveformRenderer.draw();
  } else {
    dom.waveformCanvas.style.display = 'none';
    dom.spectrogramCanvas.style.display = '';
    spectrogramRenderer.draw();
  }

  drawAxisOverlays();
  selectionManager.drawSelection();
  selectionManager.drawCursor();
  segmentTrack.draw();

  for (const t of extraTracks) {
    t.waveform.draw();
  }

  updateScrollbar();
  updateStatusBar();
  updateEditButtons();
  updateUndoButtons();

  // Height depends on zoom, width and texts (not scroll); re-layout only on
  // change, and at most one nested layout pass (no recursion).
  if (autoFitSegmentRow()) {
    autoFitInProgress = true;
    try { updateSizes(); } finally { autoFitInProgress = false; }
  }
}

function drawAxisOverlays(): void {
  if (!isLoaded) return;

  if (viewMode === 'waveform') {
    dom.dbScaleCanvas.style.display = '';
    dom.freqScaleCanvas.style.display = 'none';
    const dbCtx = dom.dbScaleCanvas.getContext('2d')!;
    const trackSize = getElementSize(dom.trackContainer);
    waveformRenderer.drawDbScale(dbCtx, 40, trackSize.height);
  } else {
    dom.dbScaleCanvas.style.display = 'none';
    dom.freqScaleCanvas.style.display = '';
    const freqCtx = dom.freqScaleCanvas.getContext('2d')!;
    const trackSize = getElementSize(dom.trackContainer);
    spectrogramRenderer.drawFreqScale(freqCtx, 40, trackSize.height);
  }
}

// ===== Animation Loop =====
function startAnimLoop(): void {
  if (animFrameId) return;
  const tick = () => {
    if (isYouTubeMode) {
      // YouTube mode: YouTube player is the source of truth for time
      ytAnimTick();
      return;
    }
    if (audioEngine.isPlaying) {
      const t = audioEngine.currentTime;
      // Sync video playback
      if (hasVideoSource && dom.videoElement.readyState >= 2) {
        const drift = Math.abs(dom.videoElement.currentTime - t);
        if (drift > 0.15) dom.videoElement.currentTime = t;
        if (dom.videoElement.paused) dom.videoElement.play().catch(() => {});
      }
      selectionManager.setCursor(t);
      selectionManager.drawCursor();
      updateToolbarTime(t);
      followPlayhead(t);
      timeRuler.draw();
      if (viewMode === 'waveform') waveformRenderer.draw();
      else spectrogramRenderer.draw();
      selectionManager.drawSelection();
      segmentTrack.draw();
      for (const t2 of extraTracks) t2.waveform.draw();
      updateScrollbar();
      updateStatusBar();
      animFrameId = requestAnimationFrame(tick);
    } else {
      animFrameId = null;
      selectionManager.drawCursor();
      updateToolbarTime(selectionManager.cursorTime);
      updatePlayPauseButtons();
    }
  };
  animFrameId = requestAnimationFrame(tick);
}

// YouTube-specific animation loop: polls the YT player for current time
let ytAnimId: number | null = null;

function startYouTubeAnimLoop(): void {
  if (ytAnimId) return;
  ytAnimTick();
}

function stopYouTubeAnimLoop(): void {
  if (ytAnimId) {
    cancelAnimationFrame(ytAnimId);
    ytAnimId = null;
  }
}

function ytAnimTick(): void {
  if (!isYouTubeMode || !youtubePlayer || !youtubePlayer.getPlayerState) {
    ytAnimId = null;
    return;
  }
  const state = youtubePlayer.getPlayerState();
  // YT.PlayerState: PLAYING=1, PAUSED=2, BUFFERING=3, ENDED=0
  const isPlaying = state === 1 || state === 3;

  const t = youtubePlayer.getCurrentTime() || 0;
  selectionManager.setCursor(t);
  selectionManager.drawCursor();
  updateToolbarTime(t);

  if (isPlaying) {
    followPlayhead(t);
  }

  timeRuler.draw();
  if (viewMode === 'waveform') waveformRenderer.draw();
  else spectrogramRenderer.draw();
  selectionManager.drawSelection();
  segmentTrack.draw();
  updateScrollbar();
  updateStatusBar();

  // Update play/pause button state to reflect YT player
  if (isPlaying) {
    dom.btnPlay.style.display = 'none';
    dom.btnPause.style.display = '';
    dom.btnPause.disabled = false;
  } else {
    dom.btnPlay.style.display = '';
    dom.btnPause.style.display = 'none';
    dom.btnPlay.disabled = false;
  }

  // Keep looping as long as we're in YouTube mode
  ytAnimId = requestAnimationFrame(ytAnimTick);
}

function stopAnimLoop(): void {
  if (animFrameId) {
    cancelAnimationFrame(animFrameId);
    animFrameId = null;
  }
  stopYouTubeAnimLoop();
}

// ===== UI Updates =====
function enableControls(): void {
  dom.btnPlay.disabled = false;
  dom.btnStop.disabled = false;
  dom.btnZoomIn.disabled = false;
  dom.btnZoomOut.disabled = false;
  dom.btnZoomFit.disabled = false;
  dom.viewModeSelect.disabled = false;
}

function updateEditButtons(): void {
  const hasSel = selectionManager.hasSelection;
  dom.btnDeleteSegment.disabled = !hasSel || !isLoaded;
  dom.btnCut.disabled = !hasSel || !isLoaded;
  dom.btnCopy.disabled = !hasSel || !isLoaded;
  dom.btnPaste.disabled = !clipboard.hasAudio || !isLoaded;
}

function updateUndoButtons(): void {
  dom.btnUndo.disabled = !undoManager.canUndo;
  dom.btnRedo.disabled = !undoManager.canRedo;
}

function updatePlayPauseButtons(): void {
  if (audioEngine.isPlaying) {
    dom.btnPlay.style.display = 'none';
    dom.btnPause.style.display = '';
    dom.btnPause.disabled = false;
  } else {
    dom.btnPlay.style.display = '';
    dom.btnPause.style.display = 'none';
    dom.btnPlay.disabled = false;
  }
}

function updateToolbarTime(t: number): void {
  dom.toolbarTime.textContent = formatTime(t, 2);
}

function updateStatusBar(): void {
  if (!isLoaded) return;
  dom.statusRate.textContent = `Rate: ${audioEngine.sampleRate} Hz`;
  dom.statusChannels.textContent = `Ch: ${audioEngine.channels}`;
  dom.statusDuration.textContent = `Dur: ${formatTime(audioEngine.duration, 1)}`;

  const sel = selectionManager.selectionRange;
  if (sel) {
    const dur = sel.end - sel.start;
    dom.statusSelection.textContent = `Sel: ${formatTime(sel.start, 2)} \u2192 ${formatTime(sel.end, 2)} (${formatTime(dur, 2)})`;
  } else {
    dom.statusSelection.textContent = 'Sel: --';
  }

  dom.statusCursor.textContent = `Cur: ${formatTime(selectionManager.cursorTime, 3)}`;
  const zoomLevel = (viewport.sampleRate / viewport.samplesPerPixel).toFixed(0);
  dom.statusZoom.textContent = `Zoom: ${zoomLevel} px/s`;
}

/** Overview strip: redraw it and place the visible-window box at its exact time span. */
function updateScrollbar(): void {
  const W = dom.scrollbarTrack.offsetWidth;
  const total = viewport.totalSamples;
  if (!isLoaded || total <= 0 || W <= 0) {
    dom.scrollbarThumb.style.display = 'none';
    overview.draw(0, []);
    return;
  }
  dom.scrollbarThumb.style.display = '';
  const exactW = viewport.visibleFraction * W;
  const boxW = Math.max(6, exactW);
  const left = clamp((viewport.scrollSamples / total) * W - (boxW - exactW) / 2, 0, Math.max(0, W - boxW));
  dom.scrollbarThumb.style.width = boxW + 'px';
  dom.scrollbarThumb.style.left = left + 'px';
  overview.draw(selectionManager.cursorTime, segmentTrack.segments.map(seg => ({
    start: seg.start, end: seg.end, color: segmentTrack._getSegmentColor(seg),
  })));
}

function updateTrackMeta(): void {
  dom.trackMeta.innerHTML = `
    <span>${audioEngine.sampleRate} Hz</span>
    <span>${audioEngine.channels}ch \u00b7 ${formatTime(audioEngine.duration, 1)}</span>
  `;
}

function showLoading(text: string): void {
  let overlay = dom.trackContainer.querySelector('.loading-overlay') as HTMLElement | null;
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = 'loading-overlay';
    overlay.innerHTML = `<div class="loading-spinner"></div><span class="loading-text">${text}</span>`;
    dom.trackContainer.appendChild(overlay);
  } else {
    overlay.querySelector('.loading-text')!.textContent = text;
    overlay.style.display = 'flex';
  }
}

function hideLoading(): void {
  const overlay = dom.trackContainer.querySelector('.loading-overlay') as HTMLElement | null;
  if (overlay) overlay.style.display = 'none';
}

// ===== Undo/Redo Helpers =====
function captureUndoState(actionName: string): void {
  undoManager.push(actionName, {
    audioBuffer: audioEngine.audioBuffer,
    segments: segmentTrack.segments.map(s => ({...s})),
    speakers: speakerManager.speakers.map(s => ({...s})),
    cursorTime: selectionManager.cursorTime
  });
}

function restoreFromSnapshot(snapshot: any): void {
  if (!snapshot) return;
  const buf = ProjectManager.reconstructBuffer(audioEngine.audioContext!, snapshot.audioBuffer);
  if (buf) {
    audioEngine.audioBuffer = buf;
  }
  segmentTrack.segments = snapshot.segments ? snapshot.segments.map((s: Segment) => ({ ...s })) : [];
  if (snapshot.speakers) speakerManager.speakers = snapshot.speakers;
  selectionManager.setCursor(snapshot.cursorTime);
  selectionManager.clearSelection();
  onBufferChanged(false);
}

undoManager.onChange(() => updateUndoButtons());

// ===== File Loading =====
async function loadAudioFile(file: File): Promise<boolean> {
  showLoading('Decoding audio...');
  dom.dropZone.classList.add('hidden');
  cleanupYouTubePlayer();
  cleanupVideoSource();

  try {
    await audioEngine.loadFile(file);
    currentAudioName = file.name;
    onBufferReady();
    hideLoading();
    startSpectrogram();
    return true;
  } catch (err: any) {
    hideLoading();
    dom.dropZone.classList.remove('hidden');
    console.error('Failed to load audio:', err);
    alert('Failed to load audio file: ' + err.message);
    return false;
  }
}

// ===== Open Transcript (STM + audio) =====
const AUDIO_EXT_RE = /\.(wav|mp3|ogg|flac|m4a|aac|webm|opus)$/i;

/**
 * Open an STM transcript, possibly together with audio files. Multi-file STMs
 * prompt for the file id; audio named "<fileId>.<ext>" is matched automatically.
 */
async function openTranscriptFiles(files: File[]): Promise<void> {
  const stmFile = files.find(f => /\.stm$/i.test(f.name));
  if (!stmFile) { alert('No .stm file selected.'); return; }
  const audioCandidates = files.filter(f => f !== stmFile && (f.type.startsWith('audio/') || AUDIO_EXT_RE.test(f.name)));

  let doc;
  try {
    doc = parseStm(await stmFile.text());
  } catch (err: any) {
    alert('Failed to read STM: ' + err.message);
    return;
  }
  const summaries = summarizeStm(doc);
  if (summaries.length === 0) { alert(`No segments found in ${stmFile.name}.`); return; }
  if (doc.badLines.length) {
    const shown = doc.badLines.slice(0, 10).join(', ') + (doc.badLines.length > 10 ? ', …' : '');
    alert(`${doc.badLines.length} line(s) in ${stmFile.name} could not be parsed and were skipped (they are kept as-is when writing back): line ${shown}`);
  }

  const choice = await showStmOpenDialog({
    sourceName: stmFile.name,
    files: summaries,
    audioCandidates,
    currentAudioName: isLoaded ? currentAudioName : null,
  });
  if (!choice) return;

  if (choice.audio) {
    if (!(await loadAudioFile(choice.audio))) return;  // load clears undo history
  } else {
    captureUndoState('Open transcript');
  }

  const records = segmentsForFile(doc, choice.fileId);
  segmentTrack.importStm(records);
  transcriptSource = { format: 'stm', sourceName: stmFile.name, fileId: choice.fileId, timePrecision: doc.timePrecision, doc };
  currentSessionName = null;
  speakerManager.enabled = true;
  updateSpeakerPills();
  redrawAll();

  const beyond = records.filter(r => r.end > viewport.duration + 0.01).length;
  if (beyond) {
    alert(`${beyond} segment(s) of ${choice.fileId} end after the audio (${viewport.duration.toFixed(2)}s). Is this the right audio file?`);
  }
}

dom.transcriptFileInput.addEventListener('change', () => {
  const files = [...(dom.transcriptFileInput.files ?? [])];
  dom.transcriptFileInput.value = '';
  if (files.length) openTranscriptFiles(files);
});

// ===== Session files (JSON, no audio) =====
function isAudioFile(f: File): boolean {
  return f.type.startsWith('audio/') || AUDIO_EXT_RE.test(f.name);
}

function saveSession(): void {
  if (!isLoaded || !audioEngine.audioBuffer) { alert('Load audio first: a session belongs to an audio file.'); return; }
  const orig = audioEngine.originalBuffer;
  if (orig && orig.length !== audioEngine.audioBuffer.length) {
    if (!confirm('The audio was edited (its length changed). A session file does not contain audio, so segment times will not line up with the original file. Export the edited audio too. Save the session anyway?')) return;
  }
  const session = buildSession({
    audio: {
      name: currentAudioName ?? '',
      duration: audioEngine.duration,
      sampleRate: audioEngine.sampleRate,
      channels: audioEngine.channels,
    },
    transcript: transcriptSource ? {
      format: 'stm',
      sourceName: transcriptSource.sourceName,
      fileId: transcriptSource.fileId,
      timePrecision: transcriptSource.timePrecision,
    } : null,
    speakersEnabled: speakerManager.enabled,
    speakers: speakerManager.speakers,
    segments: segmentTrack.segments,
    view: { cursorTime: selectionManager.cursorTime },
  });
  const name = currentSessionName ?? `${stmFileId()}.annota.json`;
  downloadBlob(new Blob([serializeSession(session)], { type: 'application/json' }), name);
  currentSessionName = name;
}

/**
 * Open a session file, optionally with audio files selected/dropped alongside.
 * The audio is matched by name; otherwise the user is asked for it.
 */
async function openSessionFiles(files: File[]): Promise<void> {
  const sessionFile = files.find(f => /\.json$/i.test(f.name));
  if (!sessionFile) { alert('No session (.json) file selected.'); return; }

  let session;
  try {
    session = parseSession(await sessionFile.text());
  } catch (err: any) {
    alert(err.message);
    return;
  }

  const base = expectedAudioBase(session);
  const audioCandidates = files.filter(isAudioFile);
  const savedName = session.audio?.name || null;
  const matchesSession = (name: string) => name === savedName || (base !== null && audioBaseName(name) === base);

  let audio: File | null;  // null = keep the audio already loaded
  const exact = audioCandidates.find(f => f.name === savedName) ?? audioCandidates.find(f => matchesSession(f.name));
  if (exact) {
    audio = exact;
  } else if (isLoaded && currentAudioName && matchesSession(currentAudioName)) {
    audio = null;
  } else {
    const channels = [...new Set(session.segments.map(s => s.channel ?? '1'))];
    const choice = await showStmOpenDialog({
      title: 'Open Session',
      sourceName: sessionFile.name,
      files: [{
        fileId: base ?? audioBaseName(sessionFile.name),
        segments: session.segments.length,
        channels: channels.length ? channels : ['1'],
        speakers: session.speakers.map(s => s.name),
        lastEnd: session.segments.reduce((m, s) => Math.max(m, s.end), 0),
      }],
      audioCandidates,
      currentAudioName: isLoaded ? currentAudioName : null,
    });
    if (!choice) return;
    audio = choice.audio;
  }

  if (audio) {
    if (!(await loadAudioFile(audio))) return;
  } else {
    captureUndoState('Open session');
  }

  speakerManager.setSpeakers(session.speakers);
  speakerManager.enabled = session.speakersEnabled;
  segmentTrack.segments = sessionSegmentsToSegments(session, () => uniqueId('seg'));
  segmentTrack.selectedSegmentId = null;
  segmentTrack.selectedSegmentIds.clear();

  const t = session.transcript;
  if (t) {
    // Keep the parsed source only if it is the same STM already open in this tab
    const sameDoc = transcriptSource && transcriptSource.sourceName === t.sourceName ? transcriptSource.doc : null;
    transcriptSource = { format: 'stm', sourceName: t.sourceName, fileId: t.fileId, timePrecision: t.timePrecision, doc: sameDoc };
  } else {
    transcriptSource = null;
  }
  currentSessionName = sessionFile.name;

  if (session.view?.cursorTime != null) selectionManager.setCursor(session.view.cursorTime);
  updateSpeakerPills();
  redrawAll();

  const want = session.audio?.duration ?? 0;
  if (want > 0 && Math.abs(viewport.duration - want) > 0.5) {
    alert(`The session was saved with ${want.toFixed(2)}s of audio, but the loaded audio is ${viewport.duration.toFixed(2)}s. Is this the right file?`);
  }
}

dom.sessionFileInput.addEventListener('change', () => {
  const files = [...(dom.sessionFileInput.files ?? [])];
  dom.sessionFileInput.value = '';
  if (files.length) openSessionFiles(files);
});

// A newly loaded file opens on its first seconds; the overview shows the whole recording.
const INITIAL_VIEW_SECONDS = 20;

function onBufferReady(): void {
  segmentRowManualHeight = false;
  segmentRowAppliedHeight = -1;
  viewport.setAudioParams(audioEngine.sampleRate, audioEngine.totalSamples);
  viewport.zoomToDuration(INITIAL_VIEW_SECONDS);
  waveformRenderer.clearCache();
  waveformRenderer.buildMipmaps();
  spectrogramRenderer.clear();
  updateTrackMeta();
  isLoaded = true;
  undoManager.clear();
  enableControls();
  redrawAll();
  _autoSaveMark = null;
  projectManager.startAutoSave(getAutoSaveState, 30000);
}

// ===== Spectrogram (computed in a background worker) =====
// It is computed after every load/edit without blocking the UI. Only the
// spectrogram view waits for it, behind an overlay that covers the track area.
let spectrogramWaitToken = 0;
let spectrogramOverlayShown = false;

function spectrogramStatusText(): string {
  return `Computing spectrogram... ${Math.round(spectrogramRenderer.progress * 100)}%`;
}

spectrogramRenderer.onStateChange = () => {
  const el = dom.statusSpectrogram;
  if (spectrogramRenderer.isComputing) {
    el.textContent = `Spectrogram: ${Math.round(spectrogramRenderer.progress * 100)}%`;
    el.style.display = '';
  } else {
    el.style.display = 'none';
  }
  if (spectrogramOverlayShown) {
    const t = dom.trackContainer.querySelector('.loading-text');
    if (t) t.textContent = spectrogramStatusText();
  }
};

/** (Re)start the background computation for the current audio. */
function startSpectrogram(): void {
  spectrogramRenderer.compute().then(done => {
    if (done && viewMode === 'spectrogram') redrawAll();
  });
  if (viewMode === 'spectrogram') showSpectrogramWhenReady();
}

/** Spectrogram view: draw it if ready, otherwise wait behind an overlay. */
async function showSpectrogramWhenReady(): Promise<void> {
  if (spectrogramRenderer.isComputed) { redrawAll(); return; }
  const token = ++spectrogramWaitToken;
  spectrogramOverlayShown = true;
  showLoading(spectrogramStatusText());
  // A job can be superseded (new file, edit) or cancelled; retry once.
  for (let attempt = 0; attempt < 2 && !spectrogramRenderer.isComputed; attempt++) {
    await spectrogramRenderer.ensure();
    if (token !== spectrogramWaitToken) return;  // another wait took over, or view changed
  }
  spectrogramOverlayShown = false;
  hideLoading();
  if (!spectrogramRenderer.isComputed && viewMode === 'spectrogram') {
    alert('The spectrogram could not be computed (see the browser console).');
  }
  redrawAll();
}

function stopWaitingForSpectrogram(): void {
  spectrogramWaitToken++;
  if (spectrogramOverlayShown) {
    spectrogramOverlayShown = false;
    hideLoading();
  }
}

// ===== Video / URL / YouTube Loading =====

function cleanupVideoSource(): void {
  currentAudioName = null;  // every loader calls this first; file loaders set it after decoding
  dom.videoElement.src = '';
  dom.videoElement.load();
  hasVideoSource = false;
  hideVideoPanel();
}

function cleanupYouTubePlayer(): void {
  stopYouTubeAnimLoop();
  if (youtubePlayer) {
    try { youtubePlayer.destroy(); } catch (_) { /* ignore */ }
    youtubePlayer = null;
  }
  isYouTubeMode = false;
  const ytDiv = document.getElementById('yt-player-div');
  if (ytDiv) ytDiv.remove();
  dom.videoElement.style.display = '';
}

async function loadVideoFile(file: File): Promise<void> {
  showLoading('Loading video...');
  dom.dropZone.classList.add('hidden');
  cleanupYouTubePlayer();

  try {
    const objectUrl = URL.createObjectURL(file);
    dom.videoElement.src = objectUrl;

    const arrayBuffer = await file.arrayBuffer();
    await audioEngine.loadArrayBuffer(arrayBuffer);
    currentAudioName = file.name;

    hasVideoSource = true;
    isYouTubeMode = false;
    onBufferReady();
    hideLoading();
    showVideoPanel();
    startSpectrogram();
  } catch (err: any) {
    hideLoading();
    dom.dropZone.classList.remove('hidden');
    console.error('Failed to load video:', err);
    alert('Failed to load video file: ' + err.message);
  }
}

async function loadFromURL(url: string): Promise<void> {
  showLoading('Fetching from URL...');
  dom.dropZone.classList.add('hidden');
  cleanupYouTubePlayer();
  cleanupVideoSource();

  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);

    const contentType = response.headers.get('content-type') || '';
    const isVideo = contentType.startsWith('video/') || /\.(mp4|webm|ogv|mov)(\?|$)/i.test(url);

    // Stream download with progress reporting
    const contentLength = parseInt(response.headers.get('content-length') || '0', 10);
    let arrayBuffer: ArrayBuffer;

    if (contentLength > 0 && response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        const pct = Math.round((received / contentLength) * 100);
        const sizeMB = (received / 1048576).toFixed(1);
        const totalMB = (contentLength / 1048576).toFixed(1);
        const el = dom.trackContainer.querySelector('.loading-text');
        if (el) el.textContent = `Downloading... ${pct}% (${sizeMB} / ${totalMB} MB)`;
      }

      const combined = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.length;
      }
      arrayBuffer = combined.buffer;
    } else {
      arrayBuffer = await response.arrayBuffer();
    }

    showLoading('Decoding audio...');

    if (isVideo) {
      const blob = new Blob([arrayBuffer], { type: contentType || 'video/mp4' });
      dom.videoElement.src = URL.createObjectURL(blob);
      hasVideoSource = true;
    }

    await audioEngine.loadArrayBuffer(arrayBuffer);
    onBufferReady();
    hideLoading();

    if (isVideo) showVideoPanel();
    startSpectrogram();
  } catch (err: any) {
    hideLoading();
    dom.dropZone.classList.remove('hidden');
    console.error('Failed to load from URL:', err);

    if (err.message.includes('Failed to fetch') || err.name === 'TypeError') {
      alert('Failed to load from URL. This may be due to CORS restrictions on the remote server.');
    } else {
      alert('Failed to load from URL: ' + err.message);
    }
  }
}

// ===== Video Panel Management =====

function showVideoPanel(): void {
  if (videoDisplayMode === 'floating' || videoDisplayMode === 'hidden') {
    videoDisplayMode = 'floating';
    dom.videoPanel.style.display = 'flex';
    removeVideoInline();
  } else if (videoDisplayMode === 'inline') {
    dom.videoPanel.style.display = 'none';
    showVideoInline();
  }
}

function hideVideoPanel(): void {
  dom.videoPanel.style.display = 'none';
  removeVideoInline();
}

function toggleVideoDisplayMode(): void {
  if (videoDisplayMode === 'floating') {
    videoDisplayMode = 'inline';
    dom.videoPanel.style.display = 'none';
    showVideoInline();
  } else if (videoDisplayMode === 'inline') {
    videoDisplayMode = 'hidden';
    removeVideoInline();
  } else {
    videoDisplayMode = 'floating';
    if (hasVideoSource || isYouTubeMode) {
      dom.videoPanel.style.display = 'flex';
    }
  }
}

function showVideoInline(): void {
  removeVideoInline();
  const inlineContainer = document.createElement('div');
  inlineContainer.className = 'video-inline-container';
  inlineContainer.id = 'video-inline';
  if (isYouTubeMode) {
    const ytDiv = document.getElementById('yt-player-div');
    if (ytDiv) inlineContainer.appendChild(ytDiv);
  } else {
    inlineContainer.appendChild(dom.videoElement);
  }
  const trackRow = document.getElementById('track-row')!;
  trackRow.parentElement!.insertBefore(inlineContainer, trackRow);
}

function removeVideoInline(): void {
  const inline = document.getElementById('video-inline');
  if (inline) {
    const panelBody = dom.videoPanel.querySelector('.video-panel-body')!;
    if (isYouTubeMode) {
      const ytDiv = document.getElementById('yt-player-div');
      if (ytDiv) panelBody.appendChild(ytDiv);
    } else {
      panelBody.appendChild(dom.videoElement);
    }
    inline.remove();
  }
}

function makeVideoPanelDraggable(): void {
  const header = dom.videoPanel.querySelector('.video-panel-header') as HTMLElement;
  let dragging = false;
  let startX = 0, startY = 0, origLeft = 0, origTop = 0;

  header.addEventListener('mousedown', (e: MouseEvent) => {
    if ((e.target as HTMLElement).tagName === 'BUTTON') return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    const rect = dom.videoPanel.getBoundingClientRect();
    origLeft = rect.left;
    origTop = rect.top;
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e: MouseEvent) => {
    if (!dragging) return;
    dom.videoPanel.style.left = (origLeft + (e.clientX - startX)) + 'px';
    dom.videoPanel.style.top = (origTop + (e.clientY - startY)) + 'px';
    dom.videoPanel.style.right = 'auto';
  });

  document.addEventListener('mouseup', () => { dragging = false; });
}

// ===== YouTube Integration =====

function loadYouTubeApi(): Promise<void> {
  if (youtubeApiLoaded) return Promise.resolve();
  return new Promise((resolve) => {
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(tag);
    (window as any).onYouTubeIframeAPIReady = () => {
      youtubeApiLoaded = true;
      resolve();
    };
  });
}

function extractYouTubeId(input: string): string | null {
  input = input.trim();
  const patterns = [
    // https://www.youtube.com/watch?v=ID  or  ?v=ID&list=...&...
    /(?:youtube\.com\/watch\?.*?v=)([a-zA-Z0-9_-]{11})/,
    // https://www.youtube.com/shorts/ID
    /youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/,
    // https://youtu.be/ID
    /youtu\.be\/([a-zA-Z0-9_-]{11})/,
    // https://www.youtube.com/embed/ID
    /youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/,
    // bare 11-char ID
    /^([a-zA-Z0-9_-]{11})$/
  ];
  for (const re of patterns) {
    const m = input.match(re);
    if (m) return m[1];
  }
  return null;
}

async function loadYouTubeVideo(videoId: string): Promise<void> {
  showLoading('Loading YouTube video...');
  dom.dropZone.classList.add('hidden');
  cleanupYouTubePlayer();
  cleanupVideoSource();

  try {
    await loadYouTubeApi();

    const panelBody = dom.videoPanel.querySelector('.video-panel-body')!;
    dom.videoElement.style.display = 'none';

    let playerDiv = document.getElementById('yt-player-div');
    if (!playerDiv) {
      playerDiv = document.createElement('div');
      playerDiv.id = 'yt-player-div';
      panelBody.appendChild(playerDiv);
    }

    youtubePlayer = new (window as any).YT.Player('yt-player-div', {
      videoId: videoId,
      width: '100%',
      height: 270,
      playerVars: {
        autoplay: 0,
        controls: 1,
        modestbranding: 1,
        rel: 0
      },
      events: {
        onReady: () => {
          isYouTubeMode = true;
          hasVideoSource = false;
          hideLoading();
          showVideoPanel();

          let duration = youtubePlayer.getDuration();
          if (duration > 0) {
            setupYouTubeTimeline(duration);
          } else {
            // Duration not available yet — poll until it is
            const pollDur = setInterval(() => {
              duration = youtubePlayer.getDuration();
              if (duration > 0) {
                clearInterval(pollDur);
                setupYouTubeTimeline(duration);
              }
            }, 500);
          }
          // Start the YouTube animation loop immediately so cursor tracks
          startYouTubeAnimLoop();
        },
        onStateChange: (event: any) => {
          // Keep our UI in sync when user interacts with YT player directly
          // YT.PlayerState: PLAYING=1, PAUSED=2, BUFFERING=3, ENDED=0, UNSTARTED=-1
          const state = event.data;
          if (state === 1) {
            // User started playing via YT controls
            startYouTubeAnimLoop();
          }
          if (state === 0) {
            // Video ended
            selectionManager.setCursor(youtubePlayer.getDuration() || 0);
            redrawAll();
          }
        },
        onError: (event: any) => {
          hideLoading();
          dom.dropZone.classList.remove('hidden');
          alert('Failed to load YouTube video. Error code: ' + event.data);
        }
      }
    });
  } catch (err: any) {
    hideLoading();
    dom.dropZone.classList.remove('hidden');
    alert('Failed to load YouTube API: ' + err.message);
  }
}

function setupYouTubeTimeline(duration: number): void {
  audioEngine._ensureContext();
  const sr = 44100;
  const length = Math.ceil(duration * sr);
  const silentBuffer = audioEngine.audioContext!.createBuffer(1, length, sr);
  audioEngine.audioBuffer = silentBuffer;
  audioEngine.originalBuffer = audioEngine._cloneBuffer(silentBuffer);

  viewport.setAudioParams(sr, length);
  viewport.zoomFit();
  waveformRenderer.clearCache();
  waveformRenderer.buildMipmaps();
  isLoaded = true;
  undoManager.clear();
  enableControls();
  updateTrackMeta();
  redrawAll();
}

// ===== Buffer Changed (after edit/effects) =====
function onBufferChanged(skipSpectrogram?: boolean): void {
  viewport.setAudioParams(audioEngine.sampleRate, audioEngine.totalSamples);
  waveformRenderer.clearCache();
  waveformRenderer.buildMipmaps();
  spectrogramRenderer.clear();
  updateTrackMeta();
  redrawAll();
  if (!skipSpectrogram) {
    startSpectrogram();
  }
}

audioEngine.on('bufferChanged', () => {
  onBufferChanged(false);
});

function refreshAfterEffect(): void {
  waveformRenderer.clearCache();
  waveformRenderer.buildMipmaps();
  spectrogramRenderer.clear();
  redrawAll();
  startSpectrogram();
}

// ===== Undo/Redo =====
dom.btnUndo.addEventListener('click', () => {
  const snapshot = undoManager.undo({
    audioBuffer: audioEngine.audioBuffer,
    segments: segmentTrack.segments.map(s => ({...s})),
    speakers: speakerManager.speakers.map(s => ({...s})),
    cursorTime: selectionManager.cursorTime
  });
  restoreFromSnapshot(snapshot);
});

dom.btnRedo.addEventListener('click', () => {
  const snapshot = undoManager.redo({
    audioBuffer: audioEngine.audioBuffer,
    segments: segmentTrack.segments.map(s => ({...s})),
    speakers: speakerManager.speakers.map(s => ({...s})),
    cursorTime: selectionManager.cursorTime
  });
  restoreFromSnapshot(snapshot);
});

// ===== Clipboard Actions =====
function doCut(): void {
  if (!isLoaded || !selectionManager.hasSelection) return;
  const sel = selectionManager.selectionRange!;
  captureUndoState('Cut');
  audioEngine.stop();
  clipboard.cutAudio(audioEngine, sel.start, sel.end);
  selectionManager.clearSelection();
  selectionManager.setCursor(sel.start);
  updateEditButtons();
}

function doCopy(): void {
  if (!isLoaded || !selectionManager.hasSelection) return;
  const sel = selectionManager.selectionRange!;
  clipboard.copyAudio(audioEngine.audioBuffer!, sel.start, sel.end);
  updateEditButtons();
}

function doPaste(): void {
  if (!isLoaded || !clipboard.hasAudio) return;
  captureUndoState('Paste');
  audioEngine.stop();
  const dur = clipboard.pasteAudio(audioEngine, selectionManager.cursorTime);
  selectionManager.setCursor(selectionManager.cursorTime + dur);
  updateEditButtons();
}

function doDuplicate(): void {
  if (!isLoaded || !selectionManager.hasSelection) return;
  const sel = selectionManager.selectionRange!;
  captureUndoState('Duplicate');
  audioEngine.stop();
  clipboard.duplicateAudio(audioEngine, sel.start, sel.end);
}

function doDelete(): void {
  if (!isLoaded || !selectionManager.hasSelection) return;
  const sel = selectionManager.selectionRange!;
  captureUndoState('Delete segment');
  audioEngine.stop();
  audioEngine.deleteSegment(sel.start, sel.end);
  selectionManager.clearSelection();
  selectionManager.setCursor(sel.start);
}

function doSelectAll(): void {
  if (!isLoaded) return;
  selectionManager.selectionStart = 0;
  selectionManager.selectionEnd = audioEngine.duration;
  redrawAll();
}

dom.btnCut.addEventListener('click', doCut);
dom.btnCopy.addEventListener('click', doCopy);
dom.btnPaste.addEventListener('click', doPaste);
dom.btnDeleteSegment.addEventListener('click', doDelete);

// ===== Export Audio =====
function openExportAudioDialog(): void {
  if (!isLoaded) return;
  const sel = selectionManager.selectionRange;
  if (sel) {
    dom.exportAudioRange.textContent = `Selection: ${formatTime(sel.start, 2)} \u2192 ${formatTime(sel.end, 2)} (${formatTime(sel.end - sel.start, 2)})`;
  } else {
    dom.exportAudioRange.textContent = 'Full audio';
  }
  dom.exportAudioDialog.style.display = 'flex';
}

dom.exportAudioCancel.addEventListener('click', () => {
  dom.exportAudioDialog.style.display = 'none';
});

dom.exportAudioConfirm.addEventListener('click', async () => {
  const fmt = (document.querySelector('input[name="export-audio-fmt"]:checked') as HTMLInputElement).value;
  const sel = selectionManager.selectionRange;

  let segment: AudioBuffer | null;
  if (sel) {
    segment = audioEngine.extractSegment(sel.start, sel.end);
  } else {
    segment = audioEngine.audioBuffer;
  }
  if (!segment) return;

  const targetSR = parseInt(dom.exportSampleRate.value);
  if (targetSR > 0 && targetSR !== segment.sampleRate) {
    segment = Resampler.resample(segment, audioEngine.audioContext!, targetSR);
  }

  if (dom.exportMono.checked && segment.numberOfChannels > 1) {
    const monoLen = segment.length;
    const numCh = segment.numberOfChannels;
    const monoBuf = audioEngine.audioContext!.createBuffer(1, monoLen, segment.sampleRate);
    const dst = monoBuf.getChannelData(0);
    for (let ch = 0; ch < numCh; ch++) {
      const src = segment.getChannelData(ch);
      for (let i = 0; i < monoLen; i++) {
        dst[i] += src[i] / numCh;
      }
    }
    segment = monoBuf;
  }

  if (fmt === 'wav') {
    const blob = AudioEngine.encodeWAV(segment);
    downloadBlob(blob, 'audio.wav');
  } else {
    const encoded = await encodeMP3ViaMediaRecorder(segment);
    if (encoded) {
      downloadBlob(encoded, 'audio.mp3');
    } else {
      const blob = AudioEngine.encodeWAV(segment);
      downloadBlob(blob, 'audio.wav');
      alert('MP3 encoding is not supported in this browser. Exported as WAV instead.');
    }
  }

  dom.exportAudioDialog.style.display = 'none';
});

async function encodeMP3ViaMediaRecorder(audioBuffer: AudioBuffer): Promise<Blob | null> {
  try {
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const src2 = ctx.createBufferSource();
    src2.buffer = audioBuffer;
    src2.connect(dest);

    const mimeType = MediaRecorder.isTypeSupported('audio/mpeg') ? 'audio/mpeg'
      : MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
      : null;

    if (!mimeType) {
      ctx.close();
      return null;
    }

    return new Promise((resolve) => {
      const recorder = new MediaRecorder(dest.stream, { mimeType });
      const chunks: Blob[] = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };

      recorder.onstop = () => {
        ctx.close();
        resolve(new Blob(chunks, { type: mimeType! }));
      };

      recorder.start();
      src2.start(0);

      setTimeout(() => {
        recorder.stop();
        src2.stop();
      }, audioBuffer.duration * 1000 + 200);
    });
  } catch (e) {
    console.warn('MediaRecorder MP3 encoding failed:', e);
    return null;
  }
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ===== Fade Dialog =====
function openFadeDialog(type: string): void {
  if (!isLoaded || !selectionManager.hasSelection) {
    alert('Select a region for fade.');
    return;
  }
  _fadeType = type;
  dom.fadeDialogTitle.textContent = type === 'in' ? 'Fade In' : 'Fade Out';
  (document.querySelector('input[name="fade-curve"][value="linear"]') as HTMLInputElement).checked = true;
  dom.fadeDialog.style.display = 'flex';
}

dom.fadeCancel.addEventListener('click', () => { dom.fadeDialog.style.display = 'none'; });

dom.fadeConfirm.addEventListener('click', () => {
  const curve = (document.querySelector('input[name="fade-curve"]:checked') as HTMLInputElement).value;
  const sel = selectionManager.selectionRange;
  if (!sel) return;
  captureUndoState('Fade ' + _fadeType);
  if (_fadeType === 'in') {
    AudioEffects.fadeIn(audioEngine.audioBuffer!, sel.start, sel.end, curve as any);
  } else {
    AudioEffects.fadeOut(audioEngine.audioBuffer!, sel.start, sel.end, curve as any);
  }
  refreshAfterEffect();
  dom.fadeDialog.style.display = 'none';
});

// ===== Gain Dialog =====
dom.gainCancel.addEventListener('click', () => { dom.gainDialog.style.display = 'none'; });

dom.gainConfirm.addEventListener('click', () => {
  const db = parseFloat(dom.gainDbInput.value);
  if (isNaN(db)) return;
  const sel = selectionManager.selectionRange;
  captureUndoState('Adjust gain');
  AudioEffects.adjustGain(audioEngine.audioBuffer!, db, sel ? sel.start : null, sel ? sel.end : null);
  refreshAfterEffect();
  dom.gainDialog.style.display = 'none';
});

// ===== EQ Dialog =====
function openEQDialog(): void {
  if (!isLoaded) return;
  _eqBands = ParametricEQ.defaultBands();
  renderEQBands();
  drawEQCurve();
  dom.eqDialog.style.display = 'flex';
}

function renderEQBands(): void {
  dom.eqBandsContainer.innerHTML = '';
  _eqBands.forEach((band, i) => {
    const row = document.createElement('div');
    row.className = 'dialog-slider-row';
    row.style.marginBottom = '4px';
    row.innerHTML = `
      <label style="font-size:11px;width:80px">${band.type === 'lowshelf' ? 'Low Shelf' : band.type === 'highshelf' ? 'High Shelf' : 'Peak ' + (i)}</label>
      <label style="font-size:10px">Freq:<input type="number" value="${band.frequency}" min="20" max="20000" step="10" style="width:60px;padding:2px 4px;font-size:11px;border:1px solid var(--border);border-radius:3px" data-band="${i}" data-param="frequency"></label>
      <label style="font-size:10px">Gain:<input type="number" value="${band.gain}" min="-24" max="24" step="0.5" style="width:50px;padding:2px 4px;font-size:11px;border:1px solid var(--border);border-radius:3px" data-band="${i}" data-param="gain"></label>
      <label style="font-size:10px">Q:<input type="number" value="${band.Q}" min="0.1" max="10" step="0.1" style="width:50px;padding:2px 4px;font-size:11px;border:1px solid var(--border);border-radius:3px" data-band="${i}" data-param="Q"></label>
    `;
    dom.eqBandsContainer.appendChild(row);
  });

  dom.eqBandsContainer.addEventListener('input', (e) => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.band == null) return;
    const bandIdx = parseInt(input.dataset.band);
    const param = input.dataset.param as keyof EQBand;
    (_eqBands[bandIdx] as any)[param] = parseFloat(input.value);
    drawEQCurve();
  });
}

function drawEQCurve(): void {
  const canvas = dom.eqCanvas;
  const ctx = canvas.getContext('2d')!;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = themeManager.isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.08)';
  ctx.lineWidth = 1;
  const zeroY = h / 2;
  ctx.beginPath();
  ctx.moveTo(0, zeroY);
  ctx.lineTo(w, zeroY);
  ctx.stroke();
  for (const db of [-12, -6, 6, 12]) {
    const y = zeroY - (db / 24) * h;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  const sr = audioEngine.sampleRate || 44100;
  const { frequencies, magnitudes } = ParametricEQ.frequencyResponse(_eqBands, sr, w);

  ctx.strokeStyle = themeManager.isDark ? '#8178ff' : '#4f46e5';
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let i = 0; i < w; i++) {
    const db = magnitudes[i];
    const y = zeroY - (db / 24) * (h / 2);
    if (i === 0) ctx.moveTo(i, clamp(y, 0, h));
    else ctx.lineTo(i, clamp(y, 0, h));
  }
  ctx.stroke();
}

dom.eqCancel.addEventListener('click', () => { dom.eqDialog.style.display = 'none'; });

dom.eqConfirm.addEventListener('click', () => {
  const sel = selectionManager.selectionRange;
  captureUndoState('Parametric EQ');
  ParametricEQ.apply(audioEngine.audioBuffer!, _eqBands, sel ? sel.start : null, sel ? sel.end : null);
  refreshAfterEffect();
  dom.eqDialog.style.display = 'none';
});

// ===== Compressor Dialog =====
function openCompressorDialog(): void {
  if (!isLoaded) return;
  dom.compressorDialog.style.display = 'flex';
}

function wireSliderDisplay(sliderId: string, displayId: string): void {
  const slider = document.getElementById(sliderId) as HTMLInputElement | null;
  const display = document.getElementById(displayId);
  if (slider && display) {
    slider.addEventListener('input', () => {
      display.textContent = slider.value;
    });
  }
}
wireSliderDisplay('comp-threshold', 'comp-threshold-val');
wireSliderDisplay('comp-ratio', 'comp-ratio-val');
wireSliderDisplay('comp-attack', 'comp-attack-val');
wireSliderDisplay('comp-release', 'comp-release-val');
wireSliderDisplay('comp-knee', 'comp-knee-val');
wireSliderDisplay('comp-makeup', 'comp-makeup-val');
wireSliderDisplay('reverb-room', 'reverb-room-val');
wireSliderDisplay('reverb-damp', 'reverb-damp-val');
wireSliderDisplay('reverb-mix', 'reverb-mix-val');
wireSliderDisplay('noise-sensitivity', 'noise-sens-val');
wireSliderDisplay('speed-ratio', 'speed-ratio-val');
wireSliderDisplay('sat-drive', 'sat-drive-val');

dom.compressorCancel.addEventListener('click', () => { dom.compressorDialog.style.display = 'none'; });

dom.compressorConfirm.addEventListener('click', () => {
  const sel = selectionManager.selectionRange;
  captureUndoState('Compressor');
  Compressor.apply(audioEngine.audioBuffer!, {
    threshold: parseFloat((document.getElementById('comp-threshold') as HTMLInputElement).value),
    ratio: parseFloat((document.getElementById('comp-ratio') as HTMLInputElement).value),
    attack: parseFloat((document.getElementById('comp-attack') as HTMLInputElement).value) / 1000,
    release: parseFloat((document.getElementById('comp-release') as HTMLInputElement).value) / 1000,
    knee: parseFloat((document.getElementById('comp-knee') as HTMLInputElement).value),
    makeupGain: parseFloat((document.getElementById('comp-makeup') as HTMLInputElement).value)
  }, sel ? sel.start : null, sel ? sel.end : null);
  refreshAfterEffect();
  dom.compressorDialog.style.display = 'none';
});

// ===== Reverb Dialog =====
dom.reverbCancel.addEventListener('click', () => { dom.reverbDialog.style.display = 'none'; });

dom.reverbConfirm.addEventListener('click', () => {
  const sel = selectionManager.selectionRange;
  captureUndoState('Reverb');
  Reverb.apply(audioEngine.audioBuffer!, {
    roomSize: parseFloat((document.getElementById('reverb-room') as HTMLInputElement).value),
    damping: parseFloat((document.getElementById('reverb-damp') as HTMLInputElement).value),
    wetDry: parseFloat((document.getElementById('reverb-mix') as HTMLInputElement).value)
  }, sel ? sel.start : null, sel ? sel.end : null);
  refreshAfterEffect();
  dom.reverbDialog.style.display = 'none';
});

// ===== Noise Reduction Dialog =====
dom.noiseProfileBtn.addEventListener('click', () => {
  if (!isLoaded || !selectionManager.hasSelection) {
    alert('Select a noise-only region first.');
    return;
  }
  const sel = selectionManager.selectionRange!;
  _noiseProfile = NoiseReduction.getNoiseProfile(audioEngine.audioBuffer!, sel.start, sel.end);
  dom.noiseProfileStatus.textContent = 'Profile captured (' + formatTime(sel.end - sel.start, 2) + ')';
});

dom.noiseCancel.addEventListener('click', () => { dom.noiseDialog.style.display = 'none'; });

dom.noiseConfirm.addEventListener('click', () => {
  if (!_noiseProfile) {
    alert('Get a noise profile first.');
    return;
  }
  const sel = selectionManager.selectionRange;
  const sensitivity = parseFloat((document.getElementById('noise-sensitivity') as HTMLInputElement).value);
  captureUndoState('Noise Reduction');
  NoiseReduction.apply(audioEngine.audioBuffer!, _noiseProfile, sensitivity, sel ? sel.start : null, sel ? sel.end : null);
  refreshAfterEffect();
  dom.noiseDialog.style.display = 'none';
});

// ===== Speed/Pitch Dialog =====
dom.speedCancel.addEventListener('click', () => { dom.speedDialog.style.display = 'none'; });

dom.speedConfirm.addEventListener('click', () => {
  const ratio = parseFloat((document.getElementById('speed-ratio') as HTMLInputElement).value);
  if (ratio === 1) { dom.speedDialog.style.display = 'none'; return; }
  const sel = selectionManager.selectionRange;
  captureUndoState('Speed change');
  audioEngine._ensureContext();
  const newBuf = TimeStretch.changeSpeed(audioEngine.audioBuffer!, audioEngine.audioContext!, ratio, sel ? sel.start : null, sel ? sel.end : null);
  audioEngine.setBuffer(newBuf);
  dom.speedDialog.style.display = 'none';
});

// ===== Saturation Dialog =====
dom.saturationCancel.addEventListener('click', () => { dom.saturationDialog.style.display = 'none'; });

dom.saturationConfirm.addEventListener('click', () => {
  const drive = parseFloat((document.getElementById('sat-drive') as HTMLInputElement).value);
  const sel = selectionManager.selectionRange;
  captureUndoState('Saturation');
  TimeStretch.saturate(audioEngine.audioBuffer!, drive, sel ? sel.start : null, sel ? sel.end : null);
  refreshAfterEffect();
  dom.saturationDialog.style.display = 'none';
});

// ===== Resample Dialog =====
dom.resampleCancel.addEventListener('click', () => { dom.resampleDialog.style.display = 'none'; });

dom.resampleConfirm.addEventListener('click', () => {
  const newRate = parseInt((document.getElementById('resample-rate') as HTMLInputElement).value);
  if (!isLoaded || newRate === audioEngine.sampleRate) {
    dom.resampleDialog.style.display = 'none';
    return;
  }
  captureUndoState('Resample');
  audioEngine._ensureContext();
  const newBuf = Resampler.resample(audioEngine.audioBuffer!, audioEngine.audioContext!, newRate);
  audioEngine.setBuffer(newBuf);
  dom.resampleDialog.style.display = 'none';
});

// ===== Shortcuts & About Dialogs =====
dom.shortcutsClose.addEventListener('click', () => { dom.shortcutsDialog.style.display = 'none'; });
dom.aboutClose.addEventListener('click', () => { dom.aboutDialog.style.display = 'none'; });

// ===== Speaker Dialog =====
dom.btnAddSpeaker.addEventListener('click', () => {
  const name = prompt('Speaker name:');
  if (name) {
    speakerManager.addSpeaker(name.trim());
    updateSpeakerPills();
    redrawAll();
  }
});

dom.btnManageSpeakers.addEventListener('click', () => {
  renderSpeakerDialog();
  dom.speakerDialog.style.display = 'flex';
});

dom.speakerDialogClose.addEventListener('click', () => {
  dom.speakerDialog.style.display = 'none';
});

dom.btnSpeakerAdd.addEventListener('click', () => {
  const name = dom.newSpeakerName.value.trim();
  if (name) {
    speakerManager.addSpeaker(name);
    dom.newSpeakerName.value = '';
    renderSpeakerDialog();
    updateSpeakerPills();
    redrawAll();
  }
});

const SHOW_SPEAKER_NAMES_KEY = 'annota.showSpeakerNames';
segmentTrack.showSpeakerLabels = localStorage.getItem(SHOW_SPEAKER_NAMES_KEY) !== '0';  // shown by default
dom.speakersShowNames.checked = segmentTrack.showSpeakerLabels;

function setShowSpeakerNames(show: boolean): void {
  segmentTrack.showSpeakerLabels = show;
  dom.speakersShowNames.checked = show;
  localStorage.setItem(SHOW_SPEAKER_NAMES_KEY, show ? '1' : '0');
  segmentTrack.draw();
}

dom.speakersShowNames.addEventListener('change', () => setShowSpeakerNames(dom.speakersShowNames.checked));

dom.speakersEnabled.addEventListener('change', () => {
  speakerManager.enabled = dom.speakersEnabled.checked;
  updateSpeakerPills();
  redrawAll();
});

dom.btnSpeakerMerge.addEventListener('click', () => {
  const sourceId = dom.mergeSource.value;
  const targetId = dom.mergeTarget.value;
  if (sourceId && targetId && sourceId !== targetId) {
    speakerManager.mergeSpeakers(sourceId, targetId, segmentTrack.segments);
    renderSpeakerDialog();
    updateSpeakerPills();
    redrawAll();
  }
});

function renderSpeakerDialog(): void {
  dom.speakersEnabled.checked = speakerManager.enabled;
  const list = dom.speakerList;
  list.innerHTML = '';
  for (const speaker of speakerManager.speakers) {
    const count = speakerManager.getSegmentCount(speaker.id, segmentTrack.segments);
    const row = document.createElement('div');
    row.className = 'speaker-row';
    row.innerHTML = `
      <div class="speaker-color-dot" style="background:${speaker.color}" title="Click to change color"></div>
      <span class="speaker-name">${speaker.name}</span>
      <span class="speaker-count">${count} segments</span>
      <div class="speaker-actions">
        <button data-action="rename" data-id="${speaker.id}">Rename</button>
        <button data-action="delete" data-id="${speaker.id}" class="danger">Delete</button>
      </div>
    `;
    list.appendChild(row);
  }
  list.querySelectorAll('button[data-action]').forEach(btn => {
    btn.addEventListener('click', () => {
      const action = btn.getAttribute('data-action');
      const id = btn.getAttribute('data-id')!;
      if (action === 'rename') {
        const newName = prompt('New name:', speakerManager.getSpeakerById(id)?.name);
        if (newName) { speakerManager.renameSpeaker(id, newName.trim()); renderSpeakerDialog(); updateSpeakerPills(); redrawAll(); }
      } else if (action === 'delete') {
        speakerManager.removeSpeaker(id, segmentTrack.segments);
        renderSpeakerDialog(); updateSpeakerPills(); redrawAll();
      }
    });
  });
  list.querySelectorAll('.speaker-color-dot').forEach((dot, i) => {
    dot.addEventListener('click', () => {
      const speaker = speakerManager.speakers[i];
      const input = document.createElement('input');
      input.type = 'color';
      input.value = speaker.color;
      input.addEventListener('input', () => {
        speakerManager.recolorSpeaker(speaker.id, input.value);
        (dot as HTMLElement).style.background = input.value;
        updateSpeakerPills(); redrawAll();
      });
      input.click();
    });
  });
  dom.mergeSource.innerHTML = speakerManager.speakers.map(s => `<option value="${s.id}">${s.name}</option>`).join('');
  dom.mergeTarget.innerHTML = speakerManager.speakers.map(s => `<option value="${s.id}">${s.name}</option>`).join('');
}

function updateSpeakerPills(): void {
  const pills = dom.speakerPills;
  if (!speakerManager.enabled || speakerManager.speakers.length === 0) {
    pills.innerHTML = '';
    return;
  }
  pills.innerHTML = speakerManager.speakers.map(s =>
    `<span class="speaker-pill" style="background:${s.color}">${s.name}</span>`
  ).join('');
}

// ===== Concatenate File =====
dom.concatInput.addEventListener('change', async (e) => {
  const file = (e.target as HTMLInputElement).files![0];
  if (!file || !isLoaded) return;
  try {
    showLoading('Decoding & appending...');
    captureUndoState('Concatenate');
    const buf = await audioEngine.decodeFile(file);
    if (buf.sampleRate !== audioEngine.sampleRate) {
      hideLoading();
      alert(`Sample rate mismatch: current is ${audioEngine.sampleRate} Hz, appended file is ${buf.sampleRate} Hz.`);
      return;
    }
    audioEngine.concatenate(buf);
    hideLoading();
  } catch (err: any) {
    hideLoading();
    alert('Failed to append audio: ' + err.message);
  }
  dom.concatInput.value = '';
});

// ===== Add Parallel Track =====
dom.addTrackInput.addEventListener('change', async (e) => {
  const file = (e.target as HTMLInputElement).files![0];
  if (!file) return;
  try {
    await addExtraTrack(file);
  } catch (err: any) {
    alert('Failed to add track: ' + err.message);
  }
  dom.addTrackInput.value = '';
});

async function addExtraTrack(file: File): Promise<void> {
  const engine = new AudioEngine();
  engine._ensureContext = audioEngine._ensureContext.bind(audioEngine);
  engine.audioContext = audioEngine.audioContext;
  engine.gainNode = audioEngine.audioContext!.createGain();
  engine.gainNode.connect(audioEngine.audioContext!.destination);

  const arrayBuffer = await file.arrayBuffer();
  engine.audioBuffer = await engine.audioContext!.decodeAudioData(arrayBuffer);

  const id = ++trackIdCounter;

  const row = document.createElement('div');
  row.className = 'track-row-item';
  row.dataset.trackId = String(id);

  const header = document.createElement('div');
  header.className = 'track-header';
  header.innerHTML = `
    <button class="track-close-btn" title="Remove track">&times;</button>
    <div class="track-name">${file.name.replace(/\.[^.]+$/, '').slice(0, 16)}</div>
    <div class="track-meta" style="font-size:10px;color:var(--text-dim);font-family:var(--font-mono)">
      ${engine.audioBuffer!.sampleRate} Hz &middot; ${engine.audioBuffer!.numberOfChannels}ch
    </div>
    <div class="track-controls">
      <div class="track-buttons">
        <button class="track-btn track-mute-btn" title="Mute">M</button>
        <button class="track-btn track-solo-btn" title="Solo">S</button>
      </div>
      <label class="track-slider-label">Vol<input type="range" class="track-vol" min="0" max="1" step="0.01" value="1"></label>
      <label class="track-slider-label">Pan<input type="range" class="track-pan" min="-1" max="1" step="0.01" value="0"></label>
    </div>
  `;

  const canvasContainer = document.createElement('div');
  canvasContainer.className = 'track-canvas-container';
  const canvas = document.createElement('canvas');
  canvasContainer.appendChild(canvas);

  row.appendChild(header);
  row.appendChild(canvasContainer);
  addResizeHandle(row);
  dom.tracksArea.appendChild(row);

  const wf = new WaveformRenderer(canvas, viewport, engine);
  // Force a layout reflow so getElementSize returns correct dimensions
  const sz = getElementSize(canvasContainer);
  wf.resize(sz.width, Math.max(sz.height, 80));
  wf.buildMipmaps();

  let panNode: StereoPannerNode | null = null;
  if (typeof audioEngine.audioContext!.createStereoPanner === 'function') {
    panNode = audioEngine.audioContext!.createStereoPanner();
    engine.gainNode!.disconnect();
    engine.gainNode!.connect(panNode);
    panNode.connect(audioEngine.audioContext!.destination);
  }

  const track: ExtraTrack = {
    id, name: file.name, engine, waveform: wf, canvas, container: canvasContainer, row,
    muted: false, solo: false, pan: 0, volume: 1, panNode
  };
  extraTracks.push(track);

  const vol = header.querySelector('.track-vol') as HTMLInputElement;
  vol.addEventListener('input', () => {
    track.volume = parseFloat(vol.value);
    engine.setVolume(track.muted ? 0 : track.volume);
  });

  const pan = header.querySelector('.track-pan') as HTMLInputElement;
  pan.addEventListener('input', () => {
    track.pan = parseFloat(pan.value);
    if (track.panNode) track.panNode.pan.value = track.pan;
  });

  const muteBtn = header.querySelector('.track-mute-btn') as HTMLButtonElement;
  muteBtn.addEventListener('click', () => {
    track.muted = !track.muted;
    muteBtn.classList.toggle('muted', track.muted);
    engine.setVolume(track.muted ? 0 : track.volume);
  });

  const soloBtn = header.querySelector('.track-solo-btn') as HTMLButtonElement;
  soloBtn.addEventListener('click', () => {
    track.solo = !track.solo;
    soloBtn.classList.toggle('active', track.solo);
    applySoloState();
  });

  header.querySelector('.track-close-btn')!.addEventListener('click', () => {
    engine.stop();
    if (panNode) panNode.disconnect();
    row.remove();
    const idx = extraTracks.findIndex(t => t.id === id);
    if (idx !== -1) extraTracks.splice(idx, 1);
    applySoloState();
    updateSizes();
  });

  const longestDuration = Math.max(audioEngine.duration, ...extraTracks.map(t => t.engine.duration));
  const longestSamples = Math.round(longestDuration * audioEngine.sampleRate);
  if (longestSamples > viewport.totalSamples) {
    viewport.setAudioParams(audioEngine.sampleRate, longestSamples);
  }

  updateSizes();
}

// ===== Main Track Mute/Solo =====
dom.btnMute.addEventListener('click', () => {
  mainTrackMuted = !mainTrackMuted;
  dom.btnMute.classList.toggle('muted', mainTrackMuted);
  audioEngine.setVolume(mainTrackMuted ? 0 : parseFloat(dom.volumeSlider.value));
});

dom.btnSolo.addEventListener('click', () => {
  mainTrackSolo = !mainTrackSolo;
  dom.btnSolo.classList.toggle('active', mainTrackSolo);
  applySoloState();
});

function applySoloState(): void {
  const anySolo = mainTrackSolo || extraTracks.some(t => t.solo);
  if (!anySolo) {
    audioEngine.setVolume(mainTrackMuted ? 0 : parseFloat(dom.volumeSlider.value));
    for (const t of extraTracks) {
      t.engine.setVolume(t.muted ? 0 : t.volume);
    }
  } else {
    audioEngine.setVolume(mainTrackSolo ? parseFloat(dom.volumeSlider.value) : 0);
    for (const t of extraTracks) {
      t.engine.setVolume(t.solo ? t.volume : 0);
    }
  }
}

dom.volumeSlider.addEventListener('input', (e) => {
  const vol = parseFloat((e.target as HTMLInputElement).value);
  if (!mainTrackMuted) audioEngine.setVolume(vol);
});

dom.panSlider.addEventListener('input', (e) => {
  if (!(audioEngine as any)._panNode && audioEngine.audioContext && audioEngine.audioContext.createStereoPanner) {
    (audioEngine as any)._panNode = audioEngine.audioContext.createStereoPanner();
    audioEngine.gainNode!.disconnect();
    audioEngine.gainNode!.connect((audioEngine as any)._panNode);
    (audioEngine as any)._panNode.connect(audioEngine.audioContext.destination);
  }
  if ((audioEngine as any)._panNode) {
    (audioEngine as any)._panNode.pan.value = parseFloat((e.target as HTMLInputElement).value);
  }
});

// ===== Mixdown Export =====
if (dom.mixdownCancel) {
  dom.mixdownCancel.addEventListener('click', () => { dom.mixdownDialog.style.display = 'none'; });
}

if (dom.mixdownConfirm) {
  dom.mixdownConfirm.addEventListener('click', () => {
    if (!isLoaded) return;
    const sr = audioEngine.sampleRate;
    const maxLen = Math.max(
      audioEngine.totalSamples,
      ...extraTracks.map(t => t.engine.totalSamples)
    );
    const numCh = audioEngine.channels;
    const mixBuf = audioEngine.audioContext!.createBuffer(numCh, maxLen, sr);

    const anySolo = mainTrackSolo || extraTracks.some(t => t.solo);
    const includeMain = anySolo ? mainTrackSolo : !mainTrackMuted;
    if (includeMain && audioEngine.audioBuffer) {
      const vol = parseFloat(dom.volumeSlider.value);
      for (let ch = 0; ch < numCh; ch++) {
        const dst = mixBuf.getChannelData(ch);
        if (ch < audioEngine.channels) {
          const src = audioEngine.getChannelData(ch);
          for (let i = 0; i < src.length; i++) {
            dst[i] += src[i] * vol;
          }
        }
      }
    }

    for (const t of extraTracks) {
      const include = anySolo ? t.solo : !t.muted;
      if (!include || !t.engine.audioBuffer) continue;
      const vol = t.volume;
      for (let ch = 0; ch < numCh; ch++) {
        const dst = mixBuf.getChannelData(ch);
        if (ch < t.engine.channels) {
          const src = t.engine.getChannelData(ch);
          for (let i = 0; i < src.length; i++) {
            dst[i] += src[i] * vol;
          }
        }
      }
    }

    for (let ch = 0; ch < numCh; ch++) {
      const data = mixBuf.getChannelData(ch);
      for (let i = 0; i < data.length; i++) {
        data[i] = Math.max(-1, Math.min(1, data[i]));
      }
    }

    const blob = AudioEngine.encodeWAV(mixBuf);
    downloadBlob(blob, 'mixdown.wav');
    dom.mixdownDialog.style.display = 'none';
  });
}

// ===== Project Save/Load =====
function serializeEngineAudio(engine: AudioEngine): SerializedAudioBuffer {
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < engine.channels; ch++) {
    channels.push(new Float32Array(engine.getChannelData(ch)));
  }
  return {
    sampleRate: engine.sampleRate,
    numberOfChannels: engine.channels,
    length: engine.totalSamples,
    channels
  };
}

function getProjectState(): ProjectSaveData | null {
  if (!audioEngine.audioBuffer) return null;
  return {
    timestamp: Date.now(),
    audio: serializeEngineAudio(audioEngine),
    segments: segmentTrack.segments.map(s => ({ ...s })),
    speakers: speakerManager.speakers.map(s => ({ ...s })),
    speakersEnabled: speakerManager.enabled,
    viewport: {
      samplesPerPixel: viewport.samplesPerPixel,
      scrollSamples: viewport.scrollSamples
    },
    cursorTime: selectionManager.cursorTime,
    viewMode: viewMode,
    transcriptSource,
    currentAudioName,
    extraTracks: extraTracks.map(t => ({
      name: t.name,
      volume: t.volume,
      muted: t.muted,
      solo: t.solo,
      pan: t.pan,
      audio: serializeEngineAudio(t.engine)
    }))
  };
}

// Auto-save only when something changed since the last auto-save: copying the
// whole audio into IndexedDB every 30 s would be wasteful for long files.
let _autoSaveMark: { sig: string; buffer: AudioBuffer | null; undoTop: unknown; tracks: number } | null = null;

function getAutoSaveState(): ProjectSaveData | null {
  const mark = {
    sig: JSON.stringify([segmentTrack.segments, speakerManager.speakers, transcriptSource?.fileId ?? null]),
    buffer: audioEngine.audioBuffer,
    undoTop: undoManager.undoStack[undoManager.undoStack.length - 1] ?? null,
    tracks: extraTracks.length,
  };
  const prev = _autoSaveMark;
  if (prev && prev.sig === mark.sig && prev.buffer === mark.buffer &&
      prev.undoTop === mark.undoTop && prev.tracks === mark.tracks) {
    return null;
  }
  _autoSaveMark = mark;
  return getProjectState();
}

async function saveProject(): Promise<void> {
  const state = getProjectState();
  if (!state) { alert('No audio loaded to save.'); return; }
  const name = prompt('Project name:', 'My Project');
  if (!name) return;
  try {
    showLoading('Saving project...');
    await projectManager.save(name, state);
    hideLoading();
    alert('Project saved.');
  } catch (err: any) {
    hideLoading();
    alert('Failed to save project: ' + err.message);
  }
}

dom.btnSaveProject.addEventListener('click', saveProject);

async function loadProject(): Promise<void> {
  try {
    const keys = await projectManager.listKeys();
    const hasAuto = await projectManager.hasAutoSave();
    const options = hasAuto ? ['[Auto-save]', ...keys] : keys;
    if (options.length === 0) { alert('No saved projects.'); return; }

    const choice = prompt('Load project:\n' + options.map((k: string, i: number) => `${i + 1}. ${k}`).join('\n') + '\n\nEnter number:');
    if (!choice) return;
    const idx = parseInt(choice) - 1;
    if (idx < 0 || idx >= options.length) return;

    const key = options[idx] === '[Auto-save]' ? projectManager.AUTOSAVE_KEY : options[idx];
    showLoading('Loading project...');
    const data = await projectManager.load(key);
    if (!data) { hideLoading(); alert('Project not found.'); return; }

    // Projects saved before the fix stored audio under "audioBufferData"
    type LegacyAudio = { audioBufferData?: SerializedAudioBuffer | null };
    const savedAudio = data.audio ?? (data as LegacyAudio).audioBufferData ?? null;
    if (!savedAudio) { hideLoading(); alert('This project contains no audio.'); return; }

    audioEngine._ensureContext();
    audioEngine.stop();
    cleanupYouTubePlayer();
    cleanupVideoSource();
    for (const t of [...extraTracks]) {
      t.engine.stop();
      if (t.panNode) t.panNode.disconnect();
      t.row.remove();
    }
    extraTracks.length = 0;

    audioEngine.audioBuffer = ProjectManager.reconstructBuffer(audioEngine.audioContext!, savedAudio);
    audioEngine.originalBuffer = null;  // "Reset Audio" must not restore a different file
    dom.dropZone.classList.add('hidden');

    // Migration from old labels format
    if (data.labels && !data.segments) {
      data.segments = data.labels.map((l: any) => ({
        id: l.id || uniqueId('seg'),
        start: l.start,
        end: l.end || l.start + 0.01,
        text: l.text || '',
        speakerId: null,
        category: l.category || 'speech'
      }));
    }
    speakerManager.setSpeakers(data.speakers ?? []);
    if (data.speakersEnabled !== undefined) {
      speakerManager.enabled = data.speakersEnabled;
    }
    segmentTrack.segments = data.segments || [];
    segmentTrack.selectedSegmentId = null;
    segmentTrack.selectedSegmentIds.clear();
    transcriptSource = data.transcriptSource ?? null;
    if (transcriptSource && transcriptSource.timePrecision == null) {
      transcriptSource.timePrecision = transcriptSource.doc?.timePrecision ?? 2;
    }
    currentAudioName = data.currentAudioName ?? null;
    currentSessionName = null;

    onBufferReady();  // resets the viewport (zoom-to-fit) and the undo history

    for (const t of data.extraTracks ?? []) {
      const buf = ProjectManager.reconstructBuffer(audioEngine.audioContext!, t.audio ?? (t as LegacyAudio).audioBufferData ?? null);
      if (!buf) continue;
      restoreTrackSettings(addExtraTrackFromBuffer(t.name, buf), t);
    }

    if (data.viewport) {
      viewport.samplesPerPixel = data.viewport.samplesPerPixel;
      viewport.scrollSamples = data.viewport.scrollSamples;
    }
    if (data.cursorTime != null) {
      selectionManager.setCursor(data.cursorTime);
    }
    if (data.viewMode) {
      viewMode = data.viewMode as ViewMode;
      dom.viewModeSelect.value = viewMode;
    }
    updateSpeakerPills();
    updateScrollbar();
    redrawAll();
    hideLoading();
    startSpectrogram();
  } catch (err: any) {
    hideLoading();
    alert('Failed to load project: ' + err.message);
  }
}

/** Apply saved volume/pan/mute/solo through the track's own controls. */
function restoreTrackSettings(track: ExtraTrack, saved: SerializedTrack): void {
  const setInput = (sel: string, value: number) => {
    const input = track.row.querySelector(sel) as HTMLInputElement | null;
    if (input && isFinite(value)) {
      input.value = String(value);
      input.dispatchEvent(new Event('input'));
    }
  };
  setInput('.track-vol', saved.volume);
  setInput('.track-pan', saved.pan);
  if (saved.muted) (track.row.querySelector('.track-mute-btn') as HTMLButtonElement | null)?.click();
  if (saved.solo) (track.row.querySelector('.track-solo-btn') as HTMLButtonElement | null)?.click();
}

// ===== Toolbar Events =====
dom.btnLoad.addEventListener('click', () => dom.fileInput.click());

dom.fileInput.addEventListener('change', (e) => {
  const file = (e.target as HTMLInputElement).files![0];
  if (file) {
    if (file.type.startsWith('video/') || /\.(mp4|webm|ogv|mov)$/i.test(file.name)) {
      loadVideoFile(file);
    } else {
      loadAudioFile(file);
    }
  }
  dom.fileInput.value = '';
});

dom.btnPlay.addEventListener('click', () => {
  if (!isLoaded) return;

  if (isYouTubeMode && youtubePlayer) {
    // YouTube mode: YouTube player is the source of truth
    youtubePlayer.seekTo(selectionManager.cursorTime, true);
    youtubePlayer.playVideo();
    startYouTubeAnimLoop();
    return;
  }

  const sel = selectionManager.selectionRange;
  if (sel) {
    audioEngine.playRange(sel.start, sel.end);
    for (const t of extraTracks) {
      if (t.engine.audioBuffer) t.engine.playRange(sel.start, sel.end);
    }
  } else {
    audioEngine.play(selectionManager.cursorTime);
    for (const t of extraTracks) {
      if (t.engine.audioBuffer) t.engine.play(selectionManager.cursorTime);
    }
  }
  updatePlayPauseButtons();
  startAnimLoop();
  if (hasVideoSource) {
    dom.videoElement.currentTime = selectionManager.cursorTime;
    dom.videoElement.play().catch(() => {});
  }
});

dom.btnPause.addEventListener('click', () => {
  if (isYouTubeMode && youtubePlayer) {
    youtubePlayer.pauseVideo();
    // Don't stop the YT anim loop — it will detect paused state and update buttons
    return;
  }
  audioEngine.pause();
  for (const t of extraTracks) t.engine.pause();
  selectionManager.setCursor(audioEngine.currentTime);
  updatePlayPauseButtons();
  stopAnimLoop();
  redrawAll();
  if (hasVideoSource) dom.videoElement.pause();
});

dom.btnStop.addEventListener('click', () => {
  if (isYouTubeMode && youtubePlayer) {
    youtubePlayer.pauseVideo();
    youtubePlayer.seekTo(0, true);
    selectionManager.setCursor(0);
    redrawAll();
    return;
  }
  audioEngine.stop(selectionManager.cursorTime);
  for (const t of extraTracks) t.engine.stop(selectionManager.cursorTime);
  updatePlayPauseButtons();
  stopAnimLoop();
  redrawAll();
  if (hasVideoSource) { dom.videoElement.pause(); dom.videoElement.currentTime = 0; }
});

dom.btnZoomIn.addEventListener('click', () => { viewport.zoomIn(); redrawAll(); });
dom.btnZoomOut.addEventListener('click', () => { viewport.zoomOut(); redrawAll(); });
dom.btnZoomFit.addEventListener('click', () => { viewport.zoomFit(); redrawAll(); });

dom.viewModeSelect.addEventListener('change', (e) => {
  viewMode = (e.target as HTMLSelectElement).value as ViewMode;
  if (viewMode === 'spectrogram' && isLoaded) {
    showSpectrogramWhenReady();
  } else {
    stopWaitingForSpectrogram();  // the computation keeps running in the background
    redrawAll();
  }
});

// ===== Speed Selector =====
dom.speedSelect.addEventListener('change', (e) => {
  const rate = parseFloat((e.target as HTMLSelectElement).value);
  audioEngine.setPlaybackRate(rate);
  for (const t of extraTracks) t.engine.setPlaybackRate(rate);
  if (isYouTubeMode && youtubePlayer && youtubePlayer.setPlaybackRate) {
    youtubePlayer.setPlaybackRate(rate);
  }
  if (hasVideoSource) {
    dom.videoElement.playbackRate = rate;
  }
});

// ===== Theme Toggle =====
dom.btnTheme.addEventListener('click', () => {
  themeManager.toggle();
});

// ===== Snap Toggle =====
dom.snapToggle.addEventListener('change', (e) => {
  snapEnabled = (e.target as HTMLInputElement).checked;
});

// ===== Segment Search/Filter =====
if (dom.segmentSearch) {
  dom.segmentSearch.addEventListener('input', (e) => {
    segmentTrack.filterText = (e.target as HTMLInputElement).value;
    segmentTrack.draw();
  });
}

if (dom.segmentCategoryFilter) {
  dom.segmentCategoryFilter.addEventListener('change', (e) => {
    segmentTrack.filterCategory = (e.target as HTMLSelectElement).value;
    segmentTrack.draw();
  });
}

// ===== Export Segments =====
function openExportSegmentsDialog(): void {
  if (segmentTrack.segments.length === 0 && !transcriptSource) { alert('No segments to export.'); return; }
  dom.exportFmtStmMerge.style.display = transcriptSource ? '' : 'none';
  if (!transcriptSource && selectedExportFmt === 'stm-merge') {
    dom.exportFormatGrid.querySelector<HTMLElement>('[data-fmt="tsv"]')!.click();
  }
  updateExportStmHint();
  dom.exportDialog.style.display = 'flex';
}

/** File id used for STM output: the opened transcript's, else the audio's base name. */
function stmFileId(): string {
  if (transcriptSource) return transcriptSource.fileId;
  if (currentAudioName) return currentAudioName.replace(/\.[^.]+$/, '');
  return 'audio';
}

function updateExportStmHint(): void {
  const hint = dom.exportStmHint;
  if (selectedExportFmt === 'stm') {
    hint.textContent = `Writes ${stmFileId()}.stm (file id “${stmFileId()}”). Missing channel → 1, missing speaker → ${stmFileId()}_spk1.`;
  } else if (selectedExportFmt === 'stm-merge' && transcriptSource) {
    hint.textContent = `Writes ${transcriptSource.sourceName} with the lines of “${transcriptSource.fileId}” replaced by the current segments; header and other file ids unchanged.` +
      (transcriptSource.doc ? '' : ` You will be asked for the current ${transcriptSource.sourceName} (session files don't keep a copy).`);
  } else {
    hint.textContent = '';
  }
  hint.style.display = hint.textContent ? 'block' : 'none';
}

/**
 * Write the edited file id back into the source STM and download it. The
 * merged result becomes the new in-memory source, so repeated write-backs
 * build on each other. Without a parsed source (session reopened), the user
 * picks the current source STM first.
 */
function exportMergedStm(): void {
  if (!transcriptSource) { alert('Open an STM transcript first (File → Open Transcript).'); return; }
  if (!transcriptSource.doc) {
    dom.stmSourceInput.click();  // continues in the change handler below
    return;
  }
  const { doc, fileId, sourceName } = transcriptSource;
  const text = mergeIntoStm(doc, fileId, segmentTrack.toStmSegments(fileId));
  transcriptSource.doc = parseStm(text);
  downloadBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), sourceName);
}

dom.stmSourceInput.addEventListener('change', async () => {
  const file = dom.stmSourceInput.files?.[0];
  dom.stmSourceInput.value = '';
  if (!file || !transcriptSource) return;
  try {
    const doc = parseStm(await file.text());
    const { fileId } = transcriptSource;
    if (!summarizeStm(doc).some(f => f.fileId === fileId) &&
        !confirm(`${file.name} has no lines for “${fileId}”. Append them at the end?`)) return;
    transcriptSource.doc = doc;
    transcriptSource.sourceName = file.name;
    exportMergedStm();
  } catch (err: any) {
    alert('Failed to read STM: ' + err.message);
  }
});

dom.exportCancel.addEventListener('click', () => { dom.exportDialog.style.display = 'none'; });

let selectedExportFmt = 'tsv';
dom.exportFormatGrid.querySelectorAll('.export-fmt-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    dom.exportFormatGrid.querySelectorAll('.export-fmt-btn').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
    selectedExportFmt = btn.getAttribute('data-fmt')!;
    dom.tsvColumnsPanel.style.display = selectedExportFmt === 'tsv' ? 'block' : 'none';
    updateExportStmHint();
  });
});

dom.exportConfirm.addEventListener('click', () => {
  let content = '';
  let ext = '.txt';
  let filename: string | null = null;
  switch (selectedExportFmt) {
    case 'audacity': content = segmentTrack.exportAudacity(); ext = '.txt'; break;
    case 'json': content = segmentTrack.exportJSON(); ext = '.json'; break;
    case 'srt': content = segmentTrack.exportSRT(); ext = '.srt'; break;
    case 'vtt': content = segmentTrack.exportVTT(); ext = '.vtt'; break;
    case 'elan': content = segmentTrack.exportELAN(); ext = '.xml'; break;
    case 'stm': {
      const fileId = stmFileId();
      content = segmentTrack.exportSTM(fileId, transcriptSource?.timePrecision ?? 2);
      filename = fileId + '.stm';
      break;
    }
    case 'stm-merge':
      dom.exportDialog.style.display = 'none';
      exportMergedStm();
      return;
    case 'tsv': {
      const checks = dom.tsvColumnsPanel.querySelectorAll('input[type="checkbox"]:checked');
      const cols = [...checks].map(c => (c as HTMLInputElement).value);
      content = segmentTrack.exportTSV(cols);
      ext = '.tsv';
      break;
    }
  }
  downloadBlob(new Blob([content], { type: 'text/plain;charset=utf-8' }), filename ?? 'segments' + ext);
  dom.exportDialog.style.display = 'none';
});

// ===== Import Segments =====
function importSegments(): void {
  dom.segmentFileInput.click();
}

dom.segmentFileInput.addEventListener('change', async (e) => {
  const file = (e.target as HTMLInputElement).files![0];
  if (!file) return;
  if (/\.stm$/i.test(file.name)) {
    dom.segmentFileInput.value = '';
    openTranscriptFiles([file]);
    return;
  }
  try {
    const text = await file.text();
    if (isSessionJson(text)) {
      dom.segmentFileInput.value = '';
      openSessionFiles([file]);
      return;
    }
    if (looksLikeStm(text)) {
      alert('This looks like an STM file; rename it to .stm or use File → Open Transcript.');
      dom.segmentFileInput.value = '';
      return;
    }
    captureUndoState('Import segments');
    segmentTrack.importAuto(text);
    updateSpeakerPills();
    segmentTrack.draw();
  } catch (err: any) {
    alert('Failed to import segments: ' + err.message);
  }
  dom.segmentFileInput.value = '';
});

// ===== Add Segment =====
/**
 * Create a segment from the time selection, or at `atTime` (default: the
 * cursor) with a default length that stops at the next segment. Speaker,
 * channel and label are copied from the nearest earlier segment (else the next
 * one), then the text editor opens.
 */
function addSegment(atTime?: number): void {
  if (!isLoaded) return;
  captureUndoState('Add segment');
  const sel = selectionManager.selectionRange;
  const useSel = sel && (atTime === undefined || (atTime >= sel.start && atTime <= sel.end));
  const seg = useSel
    ? segmentTrack.addSegment(sel!.start, sel!.end)
    : segmentTrack.addSegment(atTime ?? selectionManager.cursorTime, atTime ?? selectionManager.cursorTime);
  const others = segmentTrack.segments.filter(s => s !== seg);
  const before = others.filter(s => s.start <= seg.start).sort((a, b) => b.start - a.start)[0];
  const after = others.filter(s => s.start > seg.start).sort((a, b) => a.start - b.start)[0];
  const ref = before ?? after;
  if (ref) {
    seg.speakerId = ref.speakerId;
    if (ref.channel !== undefined) seg.channel = ref.channel;
    if (ref.label !== undefined) seg.label = ref.label;
  }
  selectionManager.clearSelection();
  redrawAll();
  segmentTrack.editSegment(seg.id);
}

function mergeSelectedSegments(): void {
  if (!segmentTrack.selectionIsConsecutive()) {
    alert('Select two or more consecutive segments to merge (click the first, Shift+click the last).');
    return;
  }
  captureUndoState('Merge segments');
  segmentTrack.mergeSelected();
  redrawAll();
}

// ===== Analysis Actions =====
// BUG FIX: Previously used `new FFT(fftSize)` which doesn't exist.
// Now uses the correct `fft(real, imag)` function and `createWindow()`.
function showSpectrogramAnalysis(): void {
  if (!isLoaded) return;
  const sel = selectionManager.selectionRange;
  const startT = sel ? sel.start : 0;
  const endT = sel ? sel.end : audioEngine.duration;
  const segment = audioEngine.extractSegment(startT, endT);
  if (!segment) return;

  const mono = segment.numberOfChannels === 1
    ? segment.getChannelData(0)
    : (() => {
        const m = new Float32Array(segment.length);
        for (let ch = 0; ch < segment.numberOfChannels; ch++) {
          const d = segment.getChannelData(ch);
          for (let i = 0; i < segment.length; i++) m[i] += d[i] / segment.numberOfChannels;
        }
        return m;
      })();

  const fftSize = 1024;
  const hopSize = 256;
  const win = createWindow(fftSize, 'hann');
  const numFrames = Math.floor((mono.length - fftSize) / hopSize) + 1;
  const numBins = fftSize / 2 + 1;
  const data: Float32Array[] = [];

  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);

  for (let f = 0; f < numFrames; f++) {
    const offset = f * hopSize;
    for (let i = 0; i < fftSize; i++) {
      real[i] = (offset + i < mono.length) ? mono[offset + i] * win[i] : 0;
      imag[i] = 0;
    }
    fft(real, imag);

    const magnitudes = new Float32Array(numBins);
    for (let i = 0; i < numBins; i++) {
      magnitudes[i] = 20 * Math.log10(Math.sqrt(real[i] * real[i] + imag[i] * imag[i]) + 1e-10);
    }
    data.push(magnitudes);
  }

  analysisPanel.show('Spectrogram', data, {
    colorMap: 'magma',
    info: `${numFrames} frames \u00d7 ${numBins} bins | ${formatTime(endT - startT, 2)}`
  });
}

function showFilterbankAnalysis(): void {
  if (!isLoaded) return;
  const sel = selectionManager.selectionRange;
  const startT = sel ? sel.start : 0;
  const endT = sel ? sel.end : Math.min(audioEngine.duration, 30);
  const segment = audioEngine.extractSegment(startT, endT);
  if (!segment) return;

  const data = Filterbank.compute(segment, { numFilters: 40, fftSize: 1024, hopSize: 256 });
  analysisPanel.show('Mel Filterbank', data, {
    colorMap: 'magma',
    info: `${data.length} frames \u00d7 40 mel filters | ${formatTime(endT - startT, 2)}`
  });
}

function showMFCCAnalysis(): void {
  if (!isLoaded) return;
  const sel = selectionManager.selectionRange;
  const startT = sel ? sel.start : 0;
  const endT = sel ? sel.end : Math.min(audioEngine.duration, 30);
  const segment = audioEngine.extractSegment(startT, endT);
  if (!segment) return;

  const data = MFCC.compute(segment, { numCoeffs: 13, numFilters: 40, fftSize: 1024, hopSize: 256 });
  analysisPanel.show('MFCC', data, {
    colorMap: 'magma',
    info: `${data.length} frames \u00d7 13 coefficients | ${formatTime(endT - startT, 2)}`
  });
}

function showSpectrumAnalysis(): void {
  const sel = selectionManager.selectionRange;
  if (!sel || !audioEngine.audioBuffer) {
    alert('Select a region first.');
    return;
  }
  const sr = audioEngine.sampleRate;
  const startSample = Math.round(sel.start * sr);
  const endSample = Math.round(sel.end * sr);
  const mono = audioEngine.getMonoData().slice(startSample, endSample);

  const data = spectrumAnalyzer.compute(mono, sr);

  analysisPanel.show('Spectrum', [], { info: `${sr} Hz, ${mono.length} samples` });
  const logScale = true;
  spectrumAnalyzer.render(analysisPanel._canvas, data, logScale, themeManager.colors);
}

// ===== Export Waveform as Image =====
function exportWaveformImage(): void {
  if (!isLoaded) return;
  const link = document.createElement('a');
  link.download = 'waveform.png';
  link.href = dom.waveformCanvas.toDataURL('image/png');
  link.click();
}

// ===== Reset Audio =====
function resetAudio(): void {
  if (!audioEngine.hasOriginal) {
    alert('No original audio to restore.');
    return;
  }
  captureUndoState('Reset to original');
  audioEngine.resetToOriginal();
}

// ===== New Project =====
function newProject(): void {
  if (isLoaded && !confirm('Create a new project? Unsaved changes will be lost.')) return;
  audioEngine.stop();
  audioEngine.audioBuffer = null;
  audioEngine.originalBuffer = null;
  cleanupYouTubePlayer();
  cleanupVideoSource();
  for (const t of [...extraTracks]) {
    t.engine.stop();
    t.row.remove();
  }
  extraTracks.length = 0;
  segmentTrack.segments = [];
  segmentTrack.selectedSegmentId = null;
  segmentTrack.selectedSegmentIds.clear();
  speakerManager.speakers = [];
  transcriptSource = null;
  currentAudioName = null;
  currentSessionName = null;
  spectrogramRenderer.clear();
  stopWaitingForSpectrogram();
  selectionManager.clearSelection();
  selectionManager.setCursor(0);
  undoManager.clear();
  isLoaded = false;
  dom.dropZone.classList.remove('hidden');
  updateTrackMeta();
  redrawAll();
}

// ===== Separate Channels to Tracks =====
function separateChannels(): void {
  if (!isLoaded || audioEngine.channels < 2) {
    alert('Need a stereo or multi-channel file to separate.');
    return;
  }
  audioEngine._ensureContext();
  const numCh = audioEngine.channels;
  const sr = audioEngine.sampleRate;
  const len = audioEngine.totalSamples;

  for (let ch = 0; ch < numCh; ch++) {
    const engine = new AudioEngine();
    engine._ensureContext = audioEngine._ensureContext.bind(audioEngine);
    engine.audioContext = audioEngine.audioContext;
    engine.gainNode = audioEngine.audioContext!.createGain();
    engine.gainNode.connect(audioEngine.audioContext!.destination);

    const monoBuf = audioEngine.audioContext!.createBuffer(1, len, sr);
    monoBuf.getChannelData(0).set(audioEngine.getChannelData(ch));
    engine.audioBuffer = monoBuf;

    const id = ++trackIdCounter;
    const row = document.createElement('div');
    row.className = 'track-row-item';
    row.dataset.trackId = String(id);

    const header = document.createElement('div');
    header.className = 'track-header';
    header.innerHTML = `
      <button class="track-close-btn" title="Remove track">&times;</button>
      <div class="track-name">Ch ${ch + 1}</div>
      <div class="track-meta" style="font-size:10px;color:var(--text-dim);font-family:var(--font-mono)">${sr} Hz &middot; 1ch</div>
      <div class="track-controls">
        <div class="track-buttons">
          <button class="track-btn track-mute-btn" title="Mute">M</button>
          <button class="track-btn track-solo-btn" title="Solo">S</button>
        </div>
        <label class="track-slider-label">Vol<input type="range" class="track-vol" min="0" max="1" step="0.01" value="1"></label>
      </div>
    `;

    const canvasContainer = document.createElement('div');
    canvasContainer.className = 'track-canvas-container';
    const canvas = document.createElement('canvas');
    canvasContainer.appendChild(canvas);

    row.appendChild(header);
    row.appendChild(canvasContainer);
    addResizeHandle(row);
    dom.tracksArea.appendChild(row);

    const wf = new WaveformRenderer(canvas, viewport, engine);
    const sz = getElementSize(canvasContainer);
    wf.resize(sz.width, Math.max(sz.height, 80));
    wf.buildMipmaps();

    const track: ExtraTrack = {
      id, name: 'Ch ' + (ch + 1), engine, waveform: wf, canvas, container: canvasContainer, row,
      muted: false, solo: false, pan: 0, volume: 1, panNode: null
    };
    extraTracks.push(track);

    const vol = header.querySelector('.track-vol') as HTMLInputElement;
    vol.addEventListener('input', () => {
      track.volume = parseFloat(vol.value);
      engine.setVolume(track.muted ? 0 : track.volume);
    });

    const muteBtn = header.querySelector('.track-mute-btn') as HTMLButtonElement;
    muteBtn.addEventListener('click', () => {
      track.muted = !track.muted;
      muteBtn.classList.toggle('muted', track.muted);
      engine.setVolume(track.muted ? 0 : track.volume);
    });

    const soloBtn = header.querySelector('.track-solo-btn') as HTMLButtonElement;
    soloBtn.addEventListener('click', () => {
      track.solo = !track.solo;
      soloBtn.classList.toggle('active', track.solo);
      applySoloState();
    });

    header.querySelector('.track-close-btn')!.addEventListener('click', () => {
      engine.stop();
      row.remove();
      const idx = extraTracks.findIndex(t => t.id === id);
      if (idx !== -1) extraTracks.splice(idx, 1);
      applySoloState();
      updateSizes();
    });

    updateSizes();
  }
}

// ===== Extra Track Helpers =====
function addExtraTrackFromBuffer(name: string, buffer: AudioBuffer): ExtraTrack {
  audioEngine._ensureContext();
  const engine = new AudioEngine();
  engine._ensureContext = audioEngine._ensureContext.bind(audioEngine);
  engine.audioContext = audioEngine.audioContext;
  engine.gainNode = audioEngine.audioContext!.createGain();
  engine.gainNode.connect(audioEngine.audioContext!.destination);
  engine.audioBuffer = buffer;

  const id = ++trackIdCounter;
  const row = document.createElement('div');
  row.className = 'track-row-item';
  row.dataset.trackId = String(id);

  const header = document.createElement('div');
  header.className = 'track-header';
  header.innerHTML = `
    <button class="track-close-btn" title="Remove track">&times;</button>
    <div class="track-name">${name.slice(0, 16)}</div>
    <div class="track-meta" style="font-size:10px;color:var(--text-dim);font-family:var(--font-mono)">
      ${buffer.sampleRate} Hz &middot; ${buffer.numberOfChannels}ch
    </div>
    <div class="track-controls">
      <div class="track-buttons">
        <button class="track-btn track-mute-btn" title="Mute">M</button>
        <button class="track-btn track-solo-btn" title="Solo">S</button>
      </div>
      <label class="track-slider-label">Vol<input type="range" class="track-vol" min="0" max="1" step="0.01" value="1"></label>
      <label class="track-slider-label">Pan<input type="range" class="track-pan" min="-1" max="1" step="0.01" value="0"></label>
    </div>
  `;

  const canvasContainer = document.createElement('div');
  canvasContainer.className = 'track-canvas-container';
  const canvas = document.createElement('canvas');
  canvasContainer.appendChild(canvas);

  row.appendChild(header);
  row.appendChild(canvasContainer);
  addResizeHandle(row);
  dom.tracksArea.appendChild(row);

  const wf = new WaveformRenderer(canvas, viewport, engine);
  const sz = getElementSize(canvasContainer);
  wf.resize(sz.width, Math.max(sz.height, 80));
  wf.buildMipmaps();

  let panNode: StereoPannerNode | null = null;
  if (typeof audioEngine.audioContext!.createStereoPanner === 'function') {
    panNode = audioEngine.audioContext!.createStereoPanner();
    engine.gainNode!.disconnect();
    engine.gainNode!.connect(panNode);
    panNode.connect(audioEngine.audioContext!.destination);
  }

  const track: ExtraTrack = {
    id, name, engine, waveform: wf, canvas, container: canvasContainer, row,
    muted: false, solo: false, pan: 0, volume: 1, panNode
  };
  extraTracks.push(track);

  const vol = header.querySelector('.track-vol') as HTMLInputElement;
  vol.addEventListener('input', () => {
    track.volume = parseFloat(vol.value);
    engine.setVolume(track.muted ? 0 : track.volume);
  });

  const pan = header.querySelector('.track-pan') as HTMLInputElement;
  pan.addEventListener('input', () => {
    track.pan = parseFloat(pan.value);
    if (track.panNode) track.panNode.pan.value = track.pan;
  });

  const muteBtn = header.querySelector('.track-mute-btn') as HTMLButtonElement;
  muteBtn.addEventListener('click', () => {
    track.muted = !track.muted;
    muteBtn.classList.toggle('muted', track.muted);
    engine.setVolume(track.muted ? 0 : track.volume);
  });

  const soloBtn = header.querySelector('.track-solo-btn') as HTMLButtonElement;
  soloBtn.addEventListener('click', () => {
    track.solo = !track.solo;
    soloBtn.classList.toggle('active', track.solo);
    applySoloState();
  });

  header.querySelector('.track-close-btn')!.addEventListener('click', () => {
    engine.stop();
    if (panNode) panNode.disconnect();
    row.remove();
    const idx = extraTracks.findIndex(t => t.id === id);
    if (idx !== -1) extraTracks.splice(idx, 1);
    applySoloState();
    updateSizes();
  });

  const longestDuration = Math.max(audioEngine.duration, ...extraTracks.map(t => t.engine.duration));
  const longestSamples = Math.round(longestDuration * audioEngine.sampleRate);
  if (longestSamples > viewport.totalSamples) {
    viewport.setAudioParams(audioEngine.sampleRate, longestSamples);
  }

  updateSizes();
  return track;
}

function removeExtraTrack(id: number): void {
  const track = extraTracks.find(t => t.id === id);
  if (!track) return;
  track.engine.stop();
  if (track.panNode) track.panNode.disconnect();
  track.row.remove();
  const idx = extraTracks.findIndex(t => t.id === id);
  if (idx !== -1) extraTracks.splice(idx, 1);
  applySoloState();
  updateSizes();
}

// ===== Channel Operations =====
function splitStereoToMono(): void {
  if (!audioEngine.audioBuffer || audioEngine.channels < 2) {
    alert('Track must be stereo to split.');
    return;
  }
  captureUndoState('Split stereo to mono');

  const buf = audioEngine.audioBuffer;
  const sr = buf.sampleRate;
  const len = buf.length;
  audioEngine._ensureContext();

  const leftBuf = audioEngine.audioContext!.createBuffer(1, len, sr);
  leftBuf.getChannelData(0).set(buf.getChannelData(0));
  audioEngine.audioBuffer = leftBuf;

  const rightBuf = audioEngine.audioContext!.createBuffer(1, len, sr);
  rightBuf.getChannelData(0).set(buf.getChannelData(1));

  addExtraTrackFromBuffer('Right', rightBuf);

  document.querySelector('#track-row .track-name')!.textContent = 'Left';

  onBufferChanged(false);
}

function combineMonoToStereo(leftTrackId: number | 'main', rightTrackId: number | 'main'): void {
  captureUndoState('Combine to stereo');
  audioEngine._ensureContext();

  const getBuffer = (id: number | 'main'): AudioBuffer | null => {
    if (id === 'main') return audioEngine.audioBuffer;
    const track = extraTracks.find(t => t.id === id);
    return track ? track.engine.audioBuffer : null;
  };

  const leftBuf = getBuffer(leftTrackId);
  const rightBuf = getBuffer(rightTrackId);
  if (!leftBuf || !rightBuf) { alert('Both tracks must have audio.'); return; }

  const sr = leftBuf.sampleRate;
  const len = Math.max(leftBuf.length, rightBuf.length);
  const stereoBuf = audioEngine.audioContext!.createBuffer(2, len, sr);

  stereoBuf.getChannelData(0).set(leftBuf.getChannelData(0));
  if (rightBuf.length < len) {
    stereoBuf.getChannelData(1).set(rightBuf.getChannelData(0));
  } else {
    stereoBuf.getChannelData(1).set(rightBuf.getChannelData(0).slice(0, len));
  }

  if (leftTrackId !== 'main') removeExtraTrack(leftTrackId as number);
  if (rightTrackId !== 'main') removeExtraTrack(rightTrackId as number);
  audioEngine.audioBuffer = stereoBuf;

  document.querySelector('#track-row .track-name')!.textContent = 'Audio';
  onBufferChanged(false);
}

function mixAndRender(): void {
  if (!audioEngine.audioBuffer) return;
  captureUndoState('Mix and render');
  audioEngine._ensureContext();

  const sr = audioEngine.sampleRate;
  const mainBuf = audioEngine.audioBuffer;
  let maxLen = mainBuf.length;

  const activeTracks: { buffer: AudioBuffer; volume: number }[] = [];
  if (!mainTrackMuted) {
    const vol = parseFloat(dom.volumeSlider.value);
    activeTracks.push({ buffer: mainBuf, volume: vol });
  }

  for (const t of extraTracks) {
    if (!t.muted && t.engine.audioBuffer) {
      maxLen = Math.max(maxLen, t.engine.audioBuffer.length);
      activeTracks.push({ buffer: t.engine.audioBuffer, volume: t.volume });
    }
  }

  const mixBuf = audioEngine.audioContext!.createBuffer(1, maxLen, sr);
  const mixData = mixBuf.getChannelData(0);

  for (const track of activeTracks) {
    const mono = track.buffer.numberOfChannels === 1
      ? track.buffer.getChannelData(0)
      : (() => {
          const m = new Float32Array(track.buffer.length);
          for (let ch = 0; ch < track.buffer.numberOfChannels; ch++) {
            const d = track.buffer.getChannelData(ch);
            for (let i = 0; i < d.length; i++) m[i] += d[i];
          }
          for (let i = 0; i < m.length; i++) m[i] /= track.buffer.numberOfChannels;
          return m;
        })();

    for (let i = 0; i < mono.length; i++) {
      mixData[i] += mono[i] * track.volume;
    }
  }

  for (let i = 0; i < maxLen; i++) {
    mixData[i] = Math.max(-1, Math.min(1, mixData[i]));
  }

  while (extraTracks.length > 0) {
    removeExtraTrack(extraTracks[0].id);
  }

  audioEngine.audioBuffer = mixBuf;
  document.querySelector('#track-row .track-name')!.textContent = 'Audio';
  onBufferChanged(false);
}

function showCombineStereoDialog(): void {
  const monoTracks = [
    ...(audioEngine.channels === 1 ? [{ id: 'main', name: 'Audio (main)' }] : []),
    ...extraTracks.filter(t => t.engine.channels === 1).map(t => ({ id: String(t.id), name: t.name }))
  ];
  if (monoTracks.length < 2) {
    alert('Need at least 2 mono tracks to combine to stereo.');
    return;
  }
  const leftSelect = document.getElementById('stereo-left') as HTMLSelectElement;
  const rightSelect = document.getElementById('stereo-right') as HTMLSelectElement;
  leftSelect.innerHTML = monoTracks.map(t => `<option value="${t.id}">${t.name}</option>`).join('');
  rightSelect.innerHTML = monoTracks.map((t, i) => `<option value="${t.id}" ${i === 1 ? 'selected' : ''}>${t.name}</option>`).join('');

  (document.getElementById('stereo-dialog') as HTMLElement).style.display = 'flex';
}

document.getElementById('stereo-cancel')?.addEventListener('click', () => {
  (document.getElementById('stereo-dialog') as HTMLElement).style.display = 'none';
});

document.getElementById('stereo-confirm')?.addEventListener('click', () => {
  const leftId = (document.getElementById('stereo-left') as HTMLSelectElement).value;
  const rightId = (document.getElementById('stereo-right') as HTMLSelectElement).value;
  const toTrackId = (id: string) => id === 'main' ? 'main' as const : parseInt(id);
  combineMonoToStereo(toTrackId(leftId), toTrackId(rightId));
  (document.getElementById('stereo-dialog') as HTMLElement).style.display = 'none';
});

function showCombineTracksDialog(): void {
  if (extraTracks.length === 0) {
    alert('Add at least one extra track first (Tracks → Add Audio Track).');
    return;
  }

  const trackListEl = dom.combineTrackList;
  trackListEl.innerHTML = '';

  const allTracks = [
    { id: 'main', name: 'Audio (main)', info: `${audioEngine.sampleRate}Hz ${audioEngine.channels}ch`, duration: audioEngine.duration },
    ...extraTracks.map(t => ({
      id: String(t.id), name: t.name,
      info: `${t.engine.sampleRate}Hz ${t.engine.channels}ch`,
      duration: t.engine.duration
    }))
  ];

  for (const t of allTracks) {
    const row = document.createElement('div');
    row.className = 'combine-track-row';
    row.innerHTML = `
      <input type="checkbox" data-track-id="${t.id}" ${t.id === 'main' ? 'checked disabled' : 'checked'}>
      <span class="combine-track-name">${t.name} — ${formatTime(t.duration, 1)}</span>
      <span class="combine-track-info">${t.info}</span>
    `;
    trackListEl.appendChild(row);
  }

  const slidersEl = dom.combineSliders;
  slidersEl.innerHTML = '';
  for (const t of allTracks) {
    const row = document.createElement('div');
    row.className = 'combine-slider-row';
    row.innerHTML = `
      <span>${t.name.length > 15 ? t.name.slice(0, 15) + '...' : t.name}</span>
      <input type="range" min="0" max="100" value="${t.id === 'main' ? 80 : 20}" data-track-id="${t.id}">
      <span class="combine-pct">${t.id === 'main' ? '80' : '20'}%</span>
    `;
    const slider = row.querySelector('input[type="range"]') as HTMLInputElement;
    const pct = row.querySelector('.combine-pct')!;
    slider.addEventListener('input', () => { pct.textContent = slider.value + '%'; });
    slidersEl.appendChild(row);
  }

  dom.combineDialog.style.display = 'flex';
}

// Output mode toggle
document.querySelectorAll('.combine-output-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.combine-output-btn').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
  });
});

dom.combineCancel.addEventListener('click', () => { dom.combineDialog.style.display = 'none'; });

dom.combinePreview.addEventListener('click', () => {
  dom.combineSliders.querySelectorAll('input[type="range"]').forEach(slider => {
    const id = (slider as HTMLInputElement).getAttribute('data-track-id');
    const vol = parseInt((slider as HTMLInputElement).value) / 100;
    if (id === 'main') {
      audioEngine.setVolume(vol);
    } else {
      const track = extraTracks.find(t => String(t.id) === id);
      if (track) track.engine.setVolume(vol);
    }
  });
  audioEngine.play(0);
  for (const t of extraTracks) { if (!t.muted) t.engine.play(0); }
  startAnimLoop();
});

dom.combineConfirm.addEventListener('click', () => {
  captureUndoState('Combine tracks');

  const loopEnabled = dom.combineLoop.checked;
  const outputMode = document.querySelector('.combine-output-btn.selected')?.getAttribute('data-mode') || 'mixdown';

  const checkedIds: string[] = [];
  dom.combineTrackList.querySelectorAll('input[type="checkbox"]:checked').forEach(cb => {
    checkedIds.push((cb as HTMLInputElement).getAttribute('data-track-id')!);
  });

  const volumes: Record<string, number> = {};
  dom.combineSliders.querySelectorAll('input[type="range"]').forEach(slider => {
    const id = (slider as HTMLInputElement).getAttribute('data-track-id')!;
    volumes[id] = parseInt((slider as HTMLInputElement).value) / 100;
  });

  if (outputMode === 'mixdown') {
    audioEngine._ensureContext();
    const sr = audioEngine.sampleRate;
    let maxLen = audioEngine.audioBuffer!.length;

    const buffers: { data: Float32Array; volume: number }[] = [];

    for (const id of checkedIds) {
      let buf: AudioBuffer | null;
      if (id === 'main') buf = audioEngine.audioBuffer;
      else {
        const t = extraTracks.find(t => String(t.id) === id);
        buf = t?.engine.audioBuffer || null;
      }
      if (!buf) continue;

      const mono = buf.numberOfChannels === 1 ? buf.getChannelData(0) : (() => {
        const m = new Float32Array(buf!.length);
        for (let ch = 0; ch < buf!.numberOfChannels; ch++) {
          const d = buf!.getChannelData(ch);
          for (let i = 0; i < d.length; i++) m[i] += d[i] / buf!.numberOfChannels;
        }
        return m;
      })();

      maxLen = Math.max(maxLen, mono.length);
      buffers.push({ data: mono, volume: volumes[id] || 1 });
    }

    const mixData = new Float32Array(maxLen);
    for (const { data, volume } of buffers) {
      for (let i = 0; i < maxLen; i++) {
        const idx = loopEnabled ? i % data.length : i;
        if (idx < data.length) {
          mixData[i] += data[idx] * volume;
        }
      }
    }

    for (let i = 0; i < maxLen; i++) {
      mixData[i] = Math.max(-1, Math.min(1, mixData[i]));
    }

    const mixBuf = audioEngine.audioContext!.createBuffer(1, maxLen, sr);
    mixBuf.getChannelData(0).set(mixData);

    while (extraTracks.length > 0) removeExtraTrack(extraTracks[0].id);
    audioEngine.audioBuffer = mixBuf;
    onBufferChanged(false);
  }

  if (outputMode === 'separate' && loopEnabled) {
    const mainLen = audioEngine.audioBuffer!.length;
    for (const t of extraTracks) {
      if (t.engine.audioBuffer && t.engine.audioBuffer.length < mainLen) {
        const src = t.engine.audioBuffer.getChannelData(0);
        audioEngine._ensureContext();
        const looped = audioEngine.audioContext!.createBuffer(1, mainLen, t.engine.audioBuffer.sampleRate);
        const dst = looped.getChannelData(0);
        for (let i = 0; i < mainLen; i++) {
          dst[i] = src[i % src.length];
        }
        t.engine.audioBuffer = looped;
        t.waveform.clearCache();
        t.waveform.buildMipmaps();
      }
    }
    redrawAll();
  }

  dom.combineDialog.style.display = 'none';
});

// ===== Menu Bar =====
function setupMenuBar(): void {
  menuBar.setMenus([
    {
      label: 'File',
      items: [
        { label: 'New Project', icon: Icons.newFile, action: newProject },
        { label: 'Open Project', icon: Icons.load, action: loadProject },
        { label: 'Import Audio', icon: Icons.importFile, shortcut: 'Ctrl+O', action: () => dom.fileInput.click() },
        { label: 'Load from URL...', icon: Icons.url, shortcut: 'Ctrl+U', action: openURLDialog },
        { label: 'Load YouTube Video...', icon: Icons.youtube, action: openYouTubeDialog },
        { label: 'Import Segments', action: importSegments },
        { label: 'Open Transcript (STM)...', action: () => dom.transcriptFileInput.click() },
        { label: 'Open Session...', action: () => dom.sessionFileInput.click() },
        { separator: true },
        { label: 'Export Audio', icon: Icons.exportFile, action: openExportAudioDialog },
        { label: 'Export Segments', action: openExportSegmentsDialog },
        { label: 'Export STM to Source', action: exportMergedStm },
        { label: 'Export Mixdown', action: () => { if (isLoaded) dom.mixdownDialog.style.display = 'flex'; } },
        { label: 'Export Waveform Image', icon: Icons.image, action: exportWaveformImage },
        { separator: true },
        { label: 'Save Project', icon: Icons.save, shortcut: 'Ctrl+S', action: saveProject },
        { label: 'Save Session (JSON)', shortcut: 'Ctrl+Shift+S', action: saveSession },
      ]
    },
    {
      label: 'Edit',
      items: [
        { label: 'Undo', icon: Icons.undo, shortcut: 'Ctrl+Z', action: () => dom.btnUndo.click() },
        { label: 'Redo', icon: Icons.redo, shortcut: 'Ctrl+Shift+Z', action: () => dom.btnRedo.click() },
        { separator: true },
        { label: 'Cut', icon: Icons.cut, shortcut: 'Ctrl+X', action: doCut },
        { label: 'Copy', icon: Icons.copy, shortcut: 'Ctrl+C', action: doCopy },
        { label: 'Paste', icon: Icons.paste, shortcut: 'Ctrl+V', action: doPaste },
        { label: 'Delete', icon: Icons.trash, shortcut: 'Del', action: doDelete },
        { label: 'Duplicate', icon: Icons.duplicate, shortcut: 'Ctrl+D', action: doDuplicate },
        { separator: true },
        { label: 'Select All', icon: Icons.selectAll, shortcut: 'Ctrl+A', action: doSelectAll },
        { label: 'Deselect', shortcut: 'Esc', action: () => { selectionManager.clearSelection(); redrawAll(); } },
        { separator: true },
        { label: 'Reset Audio', icon: Icons.reset, action: resetAudio },
      ]
    },
    {
      label: 'Tracks',
      items: [
        { label: 'Add Audio Track', icon: Icons.addTrack, action: () => dom.addTrackInput.click() },
        { label: 'Append Audio', action: () => { if (isLoaded) dom.concatInput.click(); } },
        { separator: true },
        { label: 'Separate Channels', action: separateChannels },
        { separator: true },
        { label: 'Split Stereo to Mono', action: splitStereoToMono },
        { label: 'Combine to Stereo...', action: showCombineStereoDialog },
        { label: 'Mix and Render', action: mixAndRender },
        { separator: true },
        { label: 'Combine Tracks...', action: showCombineTracksDialog },
        { label: 'Manage Speakers...', action: () => { renderSpeakerDialog(); dom.speakerDialog.style.display = 'flex'; } },
        { separator: true },
        { label: '+ Create Segment', icon: Icons.label, shortcut: 'Ctrl+B', action: () => addSegment() },
        { label: 'Show/Hide Speaker Names', action: () => setShowSpeakerNames(!segmentTrack.showSpeakerLabels) },
        { label: 'Merge Selected Segments', action: mergeSelectedSegments },
        { separator: true },
        { label: 'Resample Track...', action: () => { if (isLoaded) dom.resampleDialog.style.display = 'flex'; } },
      ]
    },
    {
      label: 'Effects',
      items: [
        { label: 'Fade In', action: () => openFadeDialog('in') },
        { label: 'Fade Out', action: () => openFadeDialog('out') },
        { separator: true },
        { label: 'Normalize', action: () => {
          if (!isLoaded) return;
          const sel = selectionManager.selectionRange;
          captureUndoState('Normalize');
          AudioEffects.normalize(audioEngine.audioBuffer!, -1, sel ? sel.start : null, sel ? sel.end : null);
          refreshAfterEffect();
        }},
        { label: 'Adjust Gain...', action: () => {
          if (!isLoaded) return;
          dom.gainDbInput.value = '0';
          dom.gainDialog.style.display = 'flex';
        }},
        { separator: true },
        { label: 'Noise Reduction...', action: () => { if (isLoaded) dom.noiseDialog.style.display = 'block'; } },
        { label: 'Reverb...', action: () => { if (isLoaded) dom.reverbDialog.style.display = 'flex'; } },
        { label: 'Saturation...', action: () => { if (isLoaded) dom.saturationDialog.style.display = 'flex'; } },
        { separator: true },
        { label: 'Parametric EQ...', icon: Icons.eq, action: openEQDialog },
        { label: 'Compressor / Limiter...', action: openCompressorDialog },
        { separator: true },
        { label: 'Speed / Pitch...', icon: Icons.speed, action: () => { if (isLoaded) dom.speedDialog.style.display = 'flex'; } },
      ]
    },
    {
      label: 'Analysis',
      items: [
        { label: 'Spectrum', icon: Icons.spectrum, action: showSpectrumAnalysis },
        { label: 'Spectrogram', icon: Icons.spectrum, action: showSpectrogramAnalysis },
        { label: 'Filterbank (Mel)', action: showFilterbankAnalysis },
        { label: 'MFCC', action: showMFCCAnalysis },
        { separator: true },
        { label: 'Save Analysis Image', icon: Icons.image, action: () => analysisPanel.saveAsImage() },
      ]
    },
    {
      label: 'Help',
      items: [
        { label: 'Keyboard Shortcuts', icon: Icons.keyboard, action: () => { dom.shortcutsDialog.style.display = 'flex'; } },
        { label: 'About Annota', icon: Icons.help, action: () => { dom.aboutDialog.style.display = 'flex'; } },
      ]
    }
  ]);
}

setupMenuBar();

// ===== Context Menu =====
function getWaveformContextItems(): MenuItem[] {
  const hasSel = selectionManager.hasSelection;

  if (hasSel) {
    return [
      { label: 'Cut', icon: Icons.cut, shortcut: 'Ctrl+X', action: doCut },
      { label: 'Copy', icon: Icons.copy, shortcut: 'Ctrl+C', action: doCopy },
      { label: 'Paste', icon: Icons.paste, shortcut: 'Ctrl+V', action: doPaste, disabled: !clipboard.hasAudio },
      { label: 'Delete', icon: Icons.trash, shortcut: 'Del', action: doDelete },
      { label: 'Duplicate', icon: Icons.duplicate, shortcut: 'Ctrl+D', action: doDuplicate },
      { separator: true },
      { label: 'Export Segment', icon: Icons.exportFile, action: openExportAudioDialog },
      { label: 'Export Waveform Image', icon: Icons.image, action: exportWaveformImage },
      { separator: true },
      { label: '+ Create Segment from Selection', icon: Icons.label, shortcut: 'Ctrl+B', action: () => addSegment() },
      { separator: true },
      { label: 'Analysis', submenu: [
        { label: 'Spectrum', action: showSpectrumAnalysis },
        { label: 'Spectrogram', action: showSpectrogramAnalysis },
        { label: 'Filterbank (Mel)', action: showFilterbankAnalysis },
        { label: 'MFCC', action: showMFCCAnalysis },
      ]},
    ];
  } else {
    return [
      { label: 'Paste', icon: Icons.paste, shortcut: 'Ctrl+V', action: doPaste, disabled: !clipboard.hasAudio },
      { label: 'Select All', icon: Icons.selectAll, shortcut: 'Ctrl+A', action: doSelectAll },
    ];
  }
}

function getSegmentContextItems(hitSeg: Segment | null, clickTime: number): MenuItem[] {
  const selectedSegs = segmentTrack.getSelectedSegments();
  const hasSelectedSegs = selectedSegs.length > 0;

  if (hitSeg) {
    const items: MenuItem[] = [
      { label: 'Copy Segment', icon: Icons.copy, action: () => {
        const segs = hasSelectedSegs ? selectedSegs : [hitSeg!];
        clipboard.copySegments(segs);
      }},
      { label: 'Cut Segment', icon: Icons.cut, action: () => {
        captureUndoState('Cut segments');
        const ids = hasSelectedSegs
          ? [...segmentTrack.selectedSegmentIds]
          : [hitSeg!.id];
        clipboard.cutSegments(segmentTrack, ids);
        segmentTrack.draw();
      }},
      { label: 'Delete Segment', icon: Icons.trash, action: () => {
        captureUndoState('Delete segments');
        segmentTrack.removeSelected();
        segmentTrack.draw();
      }},
      { separator: true },
    ];

    // Split at cursor
    if (segmentTrack.selectedSegmentId) {
      items.push({ label: 'Split at Cursor', shortcut: 'Ctrl+T', action: () => {
        captureUndoState('Split segment');
        segmentTrack.splitAtCursor(segmentTrack.selectedSegmentId!, selectionManager.cursorTime);
        redrawAll();
      }});
    }

    // Merge a consecutive run of selected segments
    const nSel = segmentTrack.selectedSegmentIds.size;
    if (nSel >= 2) {
      const consecutive = segmentTrack.selectionIsConsecutive();
      items.push({
        label: consecutive ? `Merge ${nSel} Segments` : 'Merge (select consecutive segments)',
        disabled: !consecutive,
        action: mergeSelectedSegments,
      });
    }

    items.push({ separator: true });

    // Assign speaker submenu
    if (speakerManager.enabled && segmentTrack.selectedSegmentId) {
      const speakerSubmenu: MenuItem[] = speakerManager.speakers.map(s => ({
        label: s.name,
        action: () => {
          const seg = segmentTrack.getSegmentById(segmentTrack.selectedSegmentId!);
          if (seg) { seg.speakerId = s.id; redrawAll(); }
        }
      }));
      speakerSubmenu.push({ separator: true });
      speakerSubmenu.push({ label: 'No speaker', action: () => {
        const seg = segmentTrack.getSegmentById(segmentTrack.selectedSegmentId!);
        if (seg) { seg.speakerId = null; redrawAll(); }
      }});
      items.push({ label: 'Assign Speaker', submenu: speakerSubmenu });
    }

    items.push({ label: 'Set Category', submenu: Object.entries(segmentTrack.categories).map(([key, cat]) => ({
      label: (cat as any).label,
      action: () => {
        captureUndoState('Set category');
        const segs = hasSelectedSegs ? selectedSegs : [hitSeg!];
        for (const s of segs) {
          s.category = key;
        }
        segmentTrack.draw();
      }
    }))});
    items.push({ separator: true });
    items.push({ label: 'Export Segment Audio', icon: Icons.exportFile, action: () => {
      const seg = hitSeg || selectedSegs[0];
      if (seg) {
        const audioSeg = audioEngine.extractSegment(seg.start, seg.end);
        if (audioSeg) {
          const blob = AudioEngine.encodeWAV(audioSeg);
          downloadBlob(blob, (seg.text || 'segment') + '.wav');
        }
      }
    }});

    return items;
  } else {
    const sel = selectionManager.selectionRange;
    const inSel = sel && clickTime >= sel.start && clickTime <= sel.end;
    return [
      { label: inSel ? '+ Create Segment from Selection' : '+ Create Segment', icon: Icons.label, shortcut: 'Ctrl+B', action: () => addSegment(clickTime) },
      { label: 'Paste Segment', icon: Icons.paste, action: () => {
        if (!clipboard.hasSegments) return;
        captureUndoState('Paste segments');
        clipboard.pasteSegments(segmentTrack, selectionManager.cursorTime);
        segmentTrack.draw();
      }, disabled: !clipboard.hasSegments },
    ];
  }
}

// Right-click on waveform area
dom.trackContainer.addEventListener('contextmenu', (e) => {
  if (!isLoaded) return;
  e.preventDefault();
  contextMenu.show(e.clientX, e.clientY, getWaveformContextItems());
});

// Right-click on segment area
dom.segmentContainer.addEventListener('contextmenu', (e) => {
  if (!isLoaded) return;
  e.preventDefault();
  const rect = dom.segmentContainer.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;
  const hit = segmentTrack.hitTest(px, py);
  if (hit.segment && !segmentTrack.selectedSegmentIds.has(hit.segment.id)) {
    // Act on the right-clicked segment, not on a previous selection
    segmentTrack.selectedSegmentIds.clear();
    segmentTrack.selectedSegmentIds.add(hit.segment.id);
    segmentTrack.selectedSegmentId = hit.segment.id;
    segmentTrack.draw();
  }
  contextMenu.show(e.clientX, e.clientY, getSegmentContextItems(hit.segment, viewport.pixelToTime(px)));
});

// ===== Timeline Click-to-Seek =====
dom.timelineContainer.addEventListener('mousedown', (e) => {
  if (!isLoaded) return;
  const rect = dom.timelineContainer.getBoundingClientRect();
  const px = e.clientX - rect.left;
  let time = viewport.pixelToTime(px);
  time = snapTime(time);
  selectionManager.setCursor(time);
  selectionManager.clearSelection();
  if (isYouTubeMode && youtubePlayer && youtubePlayer.seekTo) {
    youtubePlayer.seekTo(time, true);
  } else if (audioEngine.isPlaying) {
    audioEngine.seek(time);
    for (const t of extraTracks) t.engine.seek(time);
  }
  redrawAll();
});

// ===== Track Canvas Mouse Events (Selection) =====
dom.trackContainer.addEventListener('mousedown', (e) => {
  if (e.button === 2) return;
  if (!isLoaded || (e.target !== dom.cursorCanvas && e.target !== dom.selectionCanvas)) return;
  beginTimeSelection(e);
});

/** Move the cursor / start a time-range drag (waveform and empty segment space). */
// ===== Pointer on the timeline (waveform and empty segment space) =====
// Plain drag pans the view ("grab"); Shift+drag selects a time range; a plain
// click (no movement) moves the cursor / seeks.
const PAN_THRESHOLD_PX = 3;
let panState: { startX: number; startScroll: number; moved: boolean; clickTime: number } | null = null;
// While playing, the view follows the playhead unless the user panned away;
// it resumes once the playhead is back in view (or after a click/seek).
let followPlayheadEnabled = true;

function followPlayhead(t: number): void {
  if (panState?.moved) return;
  if (!followPlayheadEnabled && t >= viewport.scrollTime && t <= viewport.visibleEndTime) {
    followPlayheadEnabled = true;
  }
  if (followPlayheadEnabled) viewport.scrollToTime(t);
}

function beginTimeSelection(e: MouseEvent): void {
  const rect = dom.trackContainer.getBoundingClientRect();
  if (!e.shiftKey) {
    panState = {
      startX: e.clientX,
      startScroll: viewport.scrollSamples,
      moved: false,
      clickTime: viewport.pixelToTime(e.clientX - rect.left),
    };
    return;
  }
  selectionManager.onMouseDown(e, rect);
  if (snapEnabled) {
    selectionManager.cursorTime = snapTime(selectionManager.cursorTime);
    selectionManager.selectionStart = selectionManager.cursorTime;
    selectionManager.selectionEnd = selectionManager.cursorTime;
  }
  seekToCursor();
  redrawAll();
}

/** Move playback (audio, extra tracks, video, YouTube) to the cursor. */
function seekToCursor(): void {
  followPlayheadEnabled = true;
  if (isYouTubeMode && youtubePlayer && youtubePlayer.seekTo) {
    youtubePlayer.seekTo(selectionManager.cursorTime, true);
  } else if (audioEngine.isPlaying) {
    audioEngine.seek(selectionManager.cursorTime);
    for (const t of extraTracks) t.engine.seek(selectionManager.cursorTime);
  }
  if (hasVideoSource && dom.videoElement.readyState >= 2) {
    dom.videoElement.currentTime = selectionManager.cursorTime;
  }
}

function onPanMove(e: MouseEvent): void {
  if (!panState) return;
  const dx = e.clientX - panState.startX;
  if (!panState.moved) {
    if (Math.abs(dx) < PAN_THRESHOLD_PX) return;
    panState.moved = true;
    document.body.classList.add('panning');
  }
  viewport.setScrollSamples(panState.startScroll - dx * viewport.samplesPerPixel);
  requestRedraw();
}

function onPanEnd(): void {
  if (!panState) return;
  const { moved, clickTime } = panState;
  panState = null;
  document.body.classList.remove('panning');
  if (!moved) {
    // Plain click: move the cursor there and drop any time selection
    selectionManager.setCursor(snapTime(clickTime));
    selectionManager.clearSelection();
    seekToCursor();
  } else if (audioEngine.isPlaying || isYouTubeMode) {
    const t = selectionManager.cursorTime;
    if (t < viewport.scrollTime || t > viewport.visibleEndTime) followPlayheadEnabled = false;
  }
  redrawAll();
}

document.addEventListener('mousemove', (e) => {
  if (!isLoaded) return;
  if (panState) onPanMove(e);
  if (selectionManager._isDragging) {
    const rect = dom.trackContainer.getBoundingClientRect();
    selectionManager.onMouseMove(e, rect);
    if (snapEnabled) {
      selectionManager.selectionEnd = snapTime(selectionManager.selectionEnd!);
    }
    selectionManager.drawSelection();
    updateStatusBar();
    updateEditButtons();
  }
  if (segmentTrack._isDragging) {
    const rect = dom.segmentContainer.getBoundingClientRect();
    segmentTrack.onMouseMove(e, rect);
    segmentTrack.draw();
  }
});

document.addEventListener('mouseup', (e) => {
  if (!isLoaded) return;
  if (panState) onPanEnd();
  if (selectionManager._isDragging) {
    const rect = dom.trackContainer.getBoundingClientRect();
    selectionManager.onMouseUp(e, rect);
    if (snapEnabled && selectionManager.hasSelection) {
      selectionManager.selectionStart = snapTime(selectionManager.selectionStart!);
      selectionManager.selectionEnd = snapTime(selectionManager.selectionEnd!);
    }
    redrawAll();
  }
  if (segmentTrack._isDragging) {
    const rect = dom.segmentContainer.getBoundingClientRect();
    segmentTrack.onMouseUp(e, rect);
    segmentTrack.draw();
  }
});

// ===== Segment Canvas Events =====
dom.segmentContainer.addEventListener('mousedown', (e) => {
  if (e.button === 2) return;
  if (!isLoaded) return;
  if (segmentTrack._isEditing) return;  // the editor's blur handler commits the text
  const rect = dom.segmentContainer.getBoundingClientRect();
  if (!segmentTrack.onMouseDown(e, rect)) {
    beginTimeSelection(e);  // empty space: never creates a segment
  }
  segmentTrack.draw();
});

dom.segmentContainer.addEventListener('dblclick', (e) => {
  if (!isLoaded) return;
  const rect = dom.segmentContainer.getBoundingClientRect();
  segmentTrack.onDoubleClick(e, rect);
  segmentTrack.draw();
});

dom.segmentContainer.addEventListener('mousemove', (e) => {
  if (!isLoaded || segmentTrack._isDragging) return;
  const rect = dom.segmentContainer.getBoundingClientRect();
  segmentTrack.onMouseMove(e, rect);
});

// ===== Scroll: Wheel =====
function handleWheel(e: WheelEvent): void {
  if (!isLoaded) return;
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const px = e.clientX - rect.left;
    const isTrackpad = e.deltaMode === 0 && Math.abs(e.deltaY) < 50;
    if (isTrackpad) {
      const dampedDelta = e.deltaY * 0.02;
      viewport.zoomByDelta(dampedDelta, px);
    } else {
      if (e.deltaY < 0) viewport.zoomIn(px);
      else viewport.zoomOut(px);
    }
  } else {
    viewport.scrollByPixels(e.deltaY > 0 ? 50 : -50);
  }
  requestRedraw();
}

dom.trackContainer.addEventListener('wheel', handleWheel, { passive: false });
dom.timelineContainer.addEventListener('wheel', handleWheel, { passive: false });
dom.segmentContainer.addEventListener('wheel', handleWheel, { passive: false });

// ===== Overview strip (replaces the scrollbar) =====
// Drag the box to scroll; click elsewhere to centre the view there (and keep dragging).
let scrollbarDragging = false;
let scrollbarDragStart = 0;
let scrollbarDragScroll = 0;

dom.scrollbarTrack.addEventListener('mousedown', (e) => {
  if (!isLoaded || e.button !== 0) return;
  e.preventDefault();
  if (e.target !== dom.scrollbarThumb) {
    const rect = dom.scrollbarTrack.getBoundingClientRect();
    viewport.centerOnTime(overview.timeAtPixel(e.clientX - rect.left));
    redrawAll();
  }
  scrollbarDragging = true;
  scrollbarDragStart = e.clientX;
  scrollbarDragScroll = viewport.scrollSamples;
});

document.addEventListener('mousemove', (e) => {
  if (!scrollbarDragging) return;
  const W = dom.scrollbarTrack.offsetWidth;
  if (W <= 0) return;
  viewport.setScrollSamples(scrollbarDragScroll + ((e.clientX - scrollbarDragStart) / W) * viewport.totalSamples);
  requestRedraw();
});

document.addEventListener('mouseup', () => { scrollbarDragging = false; });

// ===== Keyboard Shortcuts =====
document.addEventListener('keydown', (e) => {
  if (segmentTrack._isEditing) return;
  if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'TEXTAREA' || (e.target as HTMLElement).tagName === 'SELECT') return;

  const isCtrl = e.ctrlKey || e.metaKey;

  switch (e.key) {
    case ' ':
      e.preventDefault();
      if (isYouTubeMode && youtubePlayer && youtubePlayer.getPlayerState) {
        const ytState = youtubePlayer.getPlayerState();
        if (ytState === 1) dom.btnPause.click();
        else dom.btnPlay.click();
      } else if (audioEngine.isPlaying) {
        dom.btnPause.click();
      } else if (isLoaded) {
        dom.btnPlay.click();
      }
      break;
    case '=': case '+':
      if (isCtrl) { e.preventDefault(); viewport.zoomIn(); redrawAll(); }
      break;
    case '-': case '_':
      if (isCtrl) { e.preventDefault(); viewport.zoomOut(); redrawAll(); }
      break;
    case 'f':
      if (isCtrl) { e.preventDefault(); viewport.zoomFit(); redrawAll(); }
      break;
    case 'o':
      if (isCtrl) { e.preventDefault(); dom.fileInput.click(); }
      break;
    case 'b':
      if (isCtrl) { e.preventDefault(); addSegment(); }
      break;
    case 'x':
      if (isCtrl) { e.preventDefault(); doCut(); }
      break;
    case 'c':
      if (isCtrl) { e.preventDefault(); doCopy(); }
      break;
    case 'v':
      if (isCtrl) { e.preventDefault(); doPaste(); }
      else if (hasVideoSource || isYouTubeMode) { toggleVideoDisplayMode(); }
      break;
    case 'd':
      if (isCtrl) { e.preventDefault(); doDuplicate(); }
      break;
    case 'a':
      if (isCtrl) { e.preventDefault(); doSelectAll(); }
      break;
    case 'z':
    case 'Z':  // e.key is upper-case while Shift (or Caps Lock) is held
      if (isCtrl && e.shiftKey) {
        e.preventDefault();
        dom.btnRedo.click();
      } else if (isCtrl) {
        e.preventDefault();
        dom.btnUndo.click();
      }
      break;
    case 'y':
      if (isCtrl) { e.preventDefault(); dom.btnRedo.click(); }
      break;
    case 'u':
      if (isCtrl) { e.preventDefault(); openURLDialog(); }
      break;
    case 's':
      if (isCtrl) { e.preventDefault(); saveProject(); }
      break;
    case 'S':  // Shift held (or Caps Lock)
      if (isCtrl && e.shiftKey) { e.preventDefault(); saveSession(); }
      else if (isCtrl) { e.preventDefault(); saveProject(); }
      break;
    case 't':
      if (isCtrl && segmentTrack.selectedSegmentId) {
        e.preventDefault();
        captureUndoState('Split segment');
        segmentTrack.splitAtCursor(segmentTrack.selectedSegmentId, selectionManager.cursorTime);
        redrawAll();
      }
      break;
    case 'm':
      if (isLoaded && !isCtrl) {
        dom.btnMute.click();
      }
      break;
    case 'Escape':
      if (dom.fadeDialog.style.display !== 'none') { dom.fadeDialog.style.display = 'none'; break; }
      if (dom.eqDialog.style.display !== 'none') { dom.eqDialog.style.display = 'none'; break; }
      if (dom.compressorDialog.style.display !== 'none') { dom.compressorDialog.style.display = 'none'; break; }
      if (dom.reverbDialog.style.display !== 'none') { dom.reverbDialog.style.display = 'none'; break; }
      if (dom.noiseDialog.style.display !== 'none') { dom.noiseDialog.style.display = 'none'; break; }
      if (dom.speedDialog.style.display !== 'none') { dom.speedDialog.style.display = 'none'; break; }
      if (dom.saturationDialog.style.display !== 'none') { dom.saturationDialog.style.display = 'none'; break; }
      if (dom.resampleDialog.style.display !== 'none') { dom.resampleDialog.style.display = 'none'; break; }
      if (dom.shortcutsDialog.style.display !== 'none') { dom.shortcutsDialog.style.display = 'none'; break; }
      if (dom.aboutDialog.style.display !== 'none') { dom.aboutDialog.style.display = 'none'; break; }
      if (dom.speakerDialog.style.display !== 'none') { dom.speakerDialog.style.display = 'none'; break; }
      if (dom.exportDialog.style.display !== 'none') { dom.exportDialog.style.display = 'none'; break; }
      if (dom.exportAudioDialog.style.display !== 'none') { dom.exportAudioDialog.style.display = 'none'; break; }
      if (dom.gainDialog.style.display !== 'none') { dom.gainDialog.style.display = 'none'; break; }
      if (dom.mixdownDialog.style.display !== 'none') { dom.mixdownDialog.style.display = 'none'; break; }
      if (dom.urlDialog.style.display !== 'none') { dom.urlDialog.style.display = 'none'; break; }
      if (dom.youtubeDialog.style.display !== 'none') { dom.youtubeDialog.style.display = 'none'; break; }
      selectionManager.clearSelection();
      segmentTrack.selectedSegmentId = null;
      segmentTrack.selectedSegmentIds.clear();
      redrawAll();
      break;
    case 'Delete':
      if (segmentTrack.selectedSegmentIds.size > 0 || segmentTrack.selectedSegmentId) {
        captureUndoState('Delete segment');
        segmentTrack.removeSelected();
        segmentTrack.draw();
      } else if (selectionManager.hasSelection && isLoaded) {
        doDelete();
      }
      break;
    case 'Backspace':
      if (segmentTrack.selectedSegmentIds.size > 0 || segmentTrack.selectedSegmentId) {
        captureUndoState('Delete segment');
        segmentTrack.removeSelected();
        segmentTrack.draw();
      }
      break;
    case 'Home':
      if (isLoaded) {
        selectionManager.setCursor(0);
        viewport.setScrollFraction(0);
        redrawAll();
      }
      break;
    case 'End':
      if (isLoaded) {
        selectionManager.setCursor(audioEngine.duration);
        viewport.setScrollFraction(1);
        redrawAll();
      }
      break;
    case 'ArrowLeft':
      if (isLoaded) { viewport.scrollByPixels(-30); redrawAll(); }
      break;
    case 'ArrowRight':
      if (isLoaded) { viewport.scrollByPixels(30); redrawAll(); }
      break;
  }
});

// ===== URL Dialog =====
function openURLDialog(): void {
  dom.urlInput.value = '';
  dom.urlError.style.display = 'none';
  dom.urlDialog.style.display = 'flex';
  dom.urlInput.focus();
}

dom.urlCancel.addEventListener('click', () => {
  dom.urlDialog.style.display = 'none';
});

dom.urlConfirm.addEventListener('click', () => {
  const url = dom.urlInput.value.trim();
  if (!url) {
    dom.urlError.textContent = 'Please enter a URL';
    dom.urlError.style.display = 'block';
    return;
  }
  try {
    new URL(url);
  } catch {
    dom.urlError.textContent = 'Invalid URL format';
    dom.urlError.style.display = 'block';
    return;
  }
  dom.urlError.style.display = 'none';
  dom.urlDialog.style.display = 'none';
  loadFromURL(url);
});

dom.urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') dom.urlConfirm.click();
});

// ===== YouTube Dialog =====
function openYouTubeDialog(): void {
  dom.youtubeInput.value = '';
  dom.youtubeError.style.display = 'none';
  dom.youtubeDialog.style.display = 'flex';
  dom.youtubeInput.focus();
}

dom.youtubeCancel.addEventListener('click', () => {
  dom.youtubeDialog.style.display = 'none';
});

dom.youtubeConfirm.addEventListener('click', () => {
  const input = dom.youtubeInput.value.trim();
  const videoId = extractYouTubeId(input);
  if (!videoId) {
    dom.youtubeError.textContent = 'Could not extract YouTube video ID. Enter a YouTube URL or 11-character video ID.';
    dom.youtubeError.style.display = 'block';
    return;
  }
  dom.youtubeError.style.display = 'none';
  dom.youtubeDialog.style.display = 'none';
  loadYouTubeVideo(videoId);
});

dom.youtubeInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') dom.youtubeConfirm.click();
});

// ===== Video Panel Events =====
dom.videoPanelClose.addEventListener('click', () => {
  videoDisplayMode = 'hidden';
  dom.videoPanel.style.display = 'none';
  removeVideoInline();
});

dom.videoPanelModeBtn.addEventListener('click', toggleVideoDisplayMode);
makeVideoPanelDraggable();

// ===== Drag & Drop =====
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  dom.dropZone.classList.add('drag-over');
});

document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget || e.relatedTarget === document.documentElement) {
    dom.dropZone.classList.remove('drag-over');
  }
});

document.addEventListener('drop', (e) => {
  e.preventDefault();
  dom.dropZone.classList.remove('drag-over');
  const files = e.dataTransfer!.files;
  const dropped = [...files];
  if (dropped.some(f => /\.stm$/i.test(f.name))) {
    openTranscriptFiles(dropped);  // STM + optional audio files dropped together
    return;
  }
  const json = dropped.find(f => /\.json$/i.test(f.name));
  if (json) {
    json.text().then(text => {
      if (isSessionJson(text)) {
        openSessionFiles(dropped);  // session + optional audio
      } else {
        captureUndoState('Import segments');
        segmentTrack.importAuto(text);
        updateSpeakerPills();
        segmentTrack.draw();
      }
    }).catch((err: any) => alert('Failed to import: ' + err.message));
    return;
  }
  if (files.length > 0) {
    const file = files[0];
    if (file.type.startsWith('video/') || /\.(mp4|webm|ogv|mov|mkv)$/i.test(file.name)) {
      loadVideoFile(file);
    } else if (file.type.startsWith('audio/') || /\.(wav|mp3|ogg|flac|m4a|aac|webm)$/i.test(file.name)) {
      loadAudioFile(file);
    } else if (/\.(txt|json|srt|vtt|xml|tsv|stm)$/i.test(file.name)) {
      file.text().then(text => {
        captureUndoState('Import segments');
        segmentTrack.importAuto(text);
        segmentTrack.draw();
      });
    }
  }
});

// ===== Audio Engine Events =====
audioEngine.on('ended', () => {
  for (const t of extraTracks) t.engine.stop();
  stopAnimLoop();
  updatePlayPauseButtons();
  selectionManager.drawCursor();
});

audioEngine.on('stop', () => {
  stopAnimLoop();
  updatePlayPauseButtons();
});

// ===== Window Resize =====
window.addEventListener('resize', debounce(() => { updateSizes(); }, 100));

// ===== Auto-save Recovery =====
async function checkAutoSave(): Promise<void> {
  try {
    await projectManager.hasAutoSave();
  } catch (e) {
    // Ignore
  }
}

// ===== Init =====
function init(): void {
  updateSizes();
  updateStatusBar();
  updateEditButtons();
  updateUndoButtons();
  checkAutoSave();
}

requestAnimationFrame(() => { requestAnimationFrame(() => { init(); }); });
