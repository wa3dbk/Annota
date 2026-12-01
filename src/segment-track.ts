// ===== Segment Track =====
// Region-based annotation segments with speaker assignment, split/merge

import { setupHiDPICanvas, uniqueId } from './utils';
import { Viewport } from './viewport';
import { SpeakerManager } from './speaker-manager';
import type { Segment, ThemeColors, CategoryDefinition } from './types';
import {
  serializeStm, sanitizeToken, defaultSpeakerFor, DEFAULT_CHANNEL,
} from './formats/stm';
import type { StmSegment } from './formats/stm';

interface HitResult {
  segment: Segment | null;
  zone: string | null;
}

export class SegmentTrack {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null = null;
  editorInput: HTMLTextAreaElement;
  viewport: Viewport;
  speakerManager: SpeakerManager;

  segments: Segment[] = [];

  selectedSegmentId: string | null = null;
  selectedSegmentIds: Set<string> = new Set();
  hoveredSegmentId: string | null = null;
  _dragMode: string | null = null;
  _dragSegment: Segment | null = null;
  private _dragOffset: number = 0;
  _isDragging: boolean = false;
  private _mouseDownTime: number = 0;
  private _mouseDownX: number = 0;
  private _dragStarted: boolean = false;   // pointer moved past DRAG_THRESHOLD_PX
  private _anchorId: string | null = null;  // start of a Shift+click range
  static readonly DRAG_THRESHOLD_PX = 3;

  height: number = 80;
  BADGE_Y: number = 6;
  BADGE_PAD_Y: number = 4;
  LINE_HEIGHT: number = 16;
  PAD_X: number = 6;
  TEXT_FONT: string = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", "Noto Sans Arabic", sans-serif';
  private _wrapCache: Map<string, string[]> = new Map();
  HANDLE_WIDTH: number = 6;

  _isEditing: boolean = false;
  _editingSegmentId: string | null = null;

  categories: Record<string, CategoryDefinition> = {
    speech:  { label: 'Speech',  color: '#4f46e5' },
    noise:   { label: 'Noise',   color: '#ef4444' },
    music:   { label: 'Music',   color: '#10b981' },
    silence: { label: 'Silence', color: '#6b7280' },
    other:   { label: 'Other',   color: '#f59e0b' }
  };

  /** Draw each segment's speaker name under its text (never over it). */
  showSpeakerLabels: boolean = true;

  filterText: string = '';
  filterCategory: string = '';
  private _colors: ThemeColors | null = null;

  constructor(canvas: HTMLCanvasElement, editorInput: HTMLTextAreaElement, viewport: Viewport, speakerManager: SpeakerManager) {
    this.canvas = canvas;
    this.editorInput = editorInput;
    this.viewport = viewport;
    this.speakerManager = speakerManager;
  }

  setThemeColors(colors: ThemeColors): void {
    this._colors = colors;
  }

  resize(width: number, height: number): void {
    this.height = height;
    this.ctx = setupHiDPICanvas(this.canvas, width, height);
  }

  // ===== Segment CRUD =====

  addSegment(start: number, end: number, text: string = ''): Segment {
    const s = Math.min(start, end);
    const e = Math.max(start, end);
    if (e - s < 0.01) {
      // Minimum 1-second region
      const minDuration = 1.0;
      const totalDuration = this.viewport.duration;
      let adjustedEnd = s + minDuration;
      if (adjustedEnd > totalDuration) adjustedEnd = totalDuration;
      // Avoid overlapping the next segment
      const sorted = this.segments
        .filter(seg => seg.start > s)
        .sort((a, b) => a.start - b.start);
      if (sorted.length > 0 && sorted[0].start < adjustedEnd) {
        adjustedEnd = sorted[0].start;
      }
      if (adjustedEnd - s < 0.01) adjustedEnd = s + 0.01;
      return this._createSegment(s, adjustedEnd, text);
    }
    return this._createSegment(s, e, text);
  }

  private _createSegment(start: number, end: number, text: string): Segment {
    const segment: Segment = {
      id: uniqueId('seg'),
      start,
      end,
      text,
      speakerId: null,
      category: 'speech'
    };
    this.segments.push(segment);
    return segment;
  }

  removeSegment(id: string): void {
    this.segments = this.segments.filter(s => s.id !== id);
    if (this.selectedSegmentId === id) this.selectedSegmentId = null;
    this.selectedSegmentIds.delete(id);
    if (this.hoveredSegmentId === id) this.hoveredSegmentId = null;
  }

  removeSelected(): void {
    if (this.selectedSegmentIds.size > 0) {
      for (const id of this.selectedSegmentIds) {
        this.segments = this.segments.filter(s => s.id !== id);
      }
      this.selectedSegmentIds.clear();
      this.selectedSegmentId = null;
    } else if (this.selectedSegmentId) {
      this.removeSegment(this.selectedSegmentId);
    }
  }

  getSegmentById(id: string): Segment | undefined {
    return this.segments.find(s => s.id === id);
  }

  getSelectedSegments(): Segment[] {
    if (this.selectedSegmentIds.size > 0) {
      return [...this.selectedSegmentIds].map(id => this.getSegmentById(id)).filter((s): s is Segment => s !== undefined);
    }
    if (this.selectedSegmentId) {
      const s = this.getSegmentById(this.selectedSegmentId);
      return s ? [s] : [];
    }
    return [];
  }

  // ===== Split & Merge =====

  splitAtCursor(segmentId: string, cursorTime: number): [Segment, Segment] | null {
    const seg = this.getSegmentById(segmentId);
    if (!seg) return null;
    if (cursorTime <= seg.start || cursorTime >= seg.end) return null;

    const leftSeg: Segment = {
      id: uniqueId('seg'),
      start: seg.start,
      end: cursorTime,
      text: seg.text,
      speakerId: seg.speakerId,
      category: seg.category,
      channel: seg.channel,
      label: seg.label
    };
    const rightSeg: Segment = {
      id: uniqueId('seg'),
      start: cursorTime,
      end: seg.end,
      text: '',
      speakerId: seg.speakerId,
      category: seg.category,
      channel: seg.channel,
      label: seg.label
    };

    const idx = this.segments.indexOf(seg);
    this.segments.splice(idx, 1, leftSeg, rightSeg);
    this.selectedSegmentId = leftSeg.id;
    this.selectedSegmentIds.clear();
    this.selectedSegmentIds.add(leftSeg.id);
    return [leftSeg, rightSeg];
  }

  /** All segments in time order (start, then end). */
  private _sorted(list: Segment[] = this.segments): Segment[] {
    return [...list].sort((a, b) => a.start - b.start || a.end - b.end);
  }

  /** True when 2+ segments are selected and no unselected segment lies between them. */
  selectionIsConsecutive(): boolean {
    const ids = this.selectedSegmentIds;
    if (ids.size < 2) return false;
    const idx = this._sorted().flatMap((seg, i) => (ids.has(seg.id) ? [i] : []));
    return idx.length === ids.size && idx[idx.length - 1] - idx[0] === idx.length - 1;
  }

  /**
   * Merge the selected consecutive segments into one: earliest start to latest
   * end, texts joined in time order; speaker, channel, label and category come
   * from the first segment. Returns null if the selection is not consecutive.
   */
  mergeSelected(): Segment | null {
    if (!this.selectionIsConsecutive()) return null;
    const run = this._sorted().filter(seg => this.selectedSegmentIds.has(seg.id));
    const first = run[0];
    const merged: Segment = {
      id: uniqueId('seg'),
      start: Math.min(...run.map(r => r.start)),
      end: Math.max(...run.map(r => r.end)),
      text: run.map(r => r.text.trim()).filter(t => t).join(' '),
      speakerId: first.speakerId,
      category: first.category,
      channel: first.channel,
      label: first.label
    };
    const runIds = new Set(run.map(r => r.id));
    this.segments = this.segments.filter(seg => !runIds.has(seg.id));
    this.segments.push(merged);
    this.segments.sort((a, b) => a.start - b.start);
    this.selectedSegmentId = merged.id;
    this.selectedSegmentIds = new Set([merged.id]);
    this._anchorId = merged.id;
    return merged;
  }

  /** Select every visible segment between the anchor and `id`, inclusive, in time order. */
  private _selectRange(id: string): void {
    const visible = this._sorted(this.getFilteredSegments());
    const anchor = this._anchorId ?? this.selectedSegmentId;
    const a = visible.findIndex(seg => seg.id === anchor);
    const b = visible.findIndex(seg => seg.id === id);
    if (a < 0 || b < 0) {
      this.selectedSegmentIds = new Set([id]);
      this._anchorId = id;
    } else {
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      this.selectedSegmentIds = new Set(visible.slice(lo, hi + 1).map(seg => seg.id));
    }
    this.selectedSegmentId = id;
  }

  // ===== Color =====

  _getSegmentColor(segment: Segment): string {
    if (this.speakerManager.enabled && segment.speakerId) {
      return this.speakerManager.getSpeakerColor(segment.speakerId);
    }
    const cat = this.categories[segment.category];
    return cat ? cat.color : '#ea580c';
  }

  // ===== Filtering =====

  getFilteredSegments(): Segment[] {
    let result = this.segments;
    if (this.filterCategory) {
      result = result.filter(s => s.category === this.filterCategory);
    }
    if (this.filterText) {
      const q = this.filterText.toLowerCase();
      result = result.filter(s => s.text.toLowerCase().includes(q));
    }
    return result;
  }

  // ===== Hit Testing =====

  hitTest(px: number, py: number): HitResult {
    const visible = this.getFilteredSegments();
    for (let i = visible.length - 1; i >= 0; i--) {
      const seg = visible[i];
      const x1 = this.viewport.timeToPixel(seg.start);
      const x2 = this.viewport.timeToPixel(seg.end);
      const minX = Math.min(x1, x2);
      const maxX = Math.max(x1, x2);

      if (px < minX - 5 || px > maxX + 5) continue;
      if (py > this.height) continue;

      if (Math.abs(px - minX) <= this.HANDLE_WIDTH) {
        return { segment: seg, zone: 'start-handle' };
      }
      if (Math.abs(px - maxX) <= this.HANDLE_WIDTH) {
        return { segment: seg, zone: 'end-handle' };
      }
      if (px >= minX && px <= maxX) {
        return { segment: seg, zone: 'body' };
      }
    }
    return { segment: null, zone: null };
  }

  // ===== Mouse Interaction =====

  /**
   * Returns true when a segment was hit (select / move / resize). Clicks on
   * empty space only clear the segment selection; segments are created from
   * the context menu or Ctrl+B, never by clicking.
   */
  onMouseDown(e: MouseEvent, canvasRect: DOMRect): boolean {
    if (this._isEditing) return false;
    const px = e.clientX - canvasRect.left;
    const py = e.clientY - canvasRect.top;
    const time = this.viewport.pixelToTime(px);

    this._mouseDownTime = Date.now();
    this._mouseDownX = px;

    const hit = this.hitTest(px, py);

    if (hit.segment) {
      if (e.shiftKey) {
        // Range: everything from the anchor to this segment (no dragging)
        this._selectRange(hit.segment.id);
        return true;
      }
      if (e.ctrlKey || e.metaKey) {
        // Toggle one segment (no dragging)
        if (this.selectedSegmentIds.has(hit.segment.id)) {
          this.selectedSegmentIds.delete(hit.segment.id);
          this.selectedSegmentId = this.selectedSegmentIds.size > 0
            ? [...this.selectedSegmentIds][this.selectedSegmentIds.size - 1]
            : null;
        } else {
          this.selectedSegmentIds.add(hit.segment.id);
          this.selectedSegmentId = hit.segment.id;
        }
        this._anchorId = hit.segment.id;
        return true;
      }
      this.selectedSegmentIds = new Set([hit.segment.id]);
      this.selectedSegmentId = hit.segment.id;
      this._anchorId = hit.segment.id;
      this._dragStarted = false;

      if (hit.zone === 'start-handle') {
        this._dragMode = 'resize-start';
        this._dragSegment = hit.segment;
      } else if (hit.zone === 'end-handle') {
        this._dragMode = 'resize-end';
        this._dragSegment = hit.segment;
      } else {
        this._dragMode = 'move';
        this._dragSegment = hit.segment;
        this._dragOffset = time - hit.segment.start;
      }
      this._isDragging = true;
      return true;
    }
    this.selectedSegmentId = null;
    this.selectedSegmentIds.clear();
    this._anchorId = null;
    return false;
  }

  onMouseMove(e: MouseEvent, canvasRect: DOMRect): void {
    const px = e.clientX - canvasRect.left;
    const time = this.viewport.pixelToTime(px);

    if (this._isDragging && this._dragMode) {
      if (!this._dragStarted) {
        if (Math.abs(px - this._mouseDownX) < SegmentTrack.DRAG_THRESHOLD_PX) return;
        this._dragStarted = true;
      }
      if (this._dragMode === 'move' && this._dragSegment) {
        const duration = this._dragSegment.end - this._dragSegment.start;
        this._dragSegment.start = Math.max(0, Math.min(time - this._dragOffset, this.viewport.duration - duration));
        this._dragSegment.end = this._dragSegment.start + duration;
      } else if (this._dragMode === 'resize-start' && this._dragSegment) {
        this._dragSegment.start = Math.max(0, Math.min(time, this._dragSegment.end - 0.01));
      } else if (this._dragMode === 'resize-end' && this._dragSegment) {
        this._dragSegment.end = Math.max(this._dragSegment.start + 0.01, Math.min(time, this.viewport.duration));
      }
      return;
    }

    const hit = this.hitTest(px, e.clientY - canvasRect.top);
    this.hoveredSegmentId = hit.segment ? hit.segment.id : null;
    this.canvas.title = hit.segment ? this._tooltip(hit.segment) : '';

    if (hit.zone === 'start-handle' || hit.zone === 'end-handle') {
      this.canvas.style.cursor = 'ew-resize';
    } else if (hit.segment) {
      this.canvas.style.cursor = 'pointer';
    } else {
      this.canvas.style.cursor = 'crosshair';
    }
  }

  onMouseUp(_e: MouseEvent, _canvasRect: DOMRect): void {
    if (!this._isDragging) return;
    this._isDragging = false;
    this._dragMode = null;
    this._dragSegment = null;
  }

  onDoubleClick(e: MouseEvent, canvasRect: DOMRect): void {
    const px = e.clientX - canvasRect.left;
    const py = e.clientY - canvasRect.top;
    const hit = this.hitTest(px, py);
    if (hit.segment) {
      this._startEditing(hit.segment, px);
    }
  }

  private _tooltip(seg: Segment): string {
    const spk = seg.speakerId ? this.speakerManager.getSpeakerById(seg.speakerId)?.name : null;
    const meta = [spk, seg.channel ? `ch ${seg.channel}` : null].filter(Boolean).join(' · ');
    return (meta ? `[${meta}] ` : '') + (seg.text || '(no text)');
  }

  /** Select a segment and open its text editor. */
  editSegment(id: string): void {
    const seg = this.getSegmentById(id);
    if (!seg) return;
    this.selectedSegmentIds.clear();
    this.selectedSegmentIds.add(id);
    this._startEditing(seg, (this.viewport.timeToPixel(seg.start) + this.viewport.timeToPixel(seg.end)) / 2);
  }

  private _startEditing(segment: Segment, px: number): void {
    this._isEditing = true;
    this._editingSegmentId = segment.id;
    this.selectedSegmentId = segment.id;

    // Textarea laid over the badge: same width (at least 240px), grows with the text
    const input = this.editorInput;
    input.value = segment.text;
    input.style.display = 'block';

    const x1 = this.viewport.timeToPixel(segment.start);
    const x2 = this.viewport.timeToPixel(segment.end);
    const width = Math.max(240, x2 - x1);
    const maxLeft = Math.max(2, this.viewport.canvasWidth - width - 2);
    input.style.left = Math.min(Math.max(2, x1), maxLeft) + 'px';
    input.style.top = this.BADGE_Y + 'px';
    input.style.width = width + 'px';
    const autosize = () => {
      // Grow with the text, but scroll inside if it would leave the track
      const maxH = Math.max(this.LINE_HEIGHT + 10, this.height - this.BADGE_Y - 2);
      input.style.height = 'auto';
      const need = input.scrollHeight;
      input.style.height = Math.min(need, maxH) + 'px';
      input.style.overflowY = need > maxH ? 'auto' : 'hidden';
    };
    autosize();
    input.addEventListener('input', autosize);

    input.focus();
    input.select();

    const finish = () => {
      segment.text = input.value.replace(/\s+/g, ' ').trim();  // empty text is valid (e.g. STM non-speech)
      input.style.display = 'none';
      this._isEditing = false;
      this._editingSegmentId = null;
      input.removeEventListener('blur', finish);
      input.removeEventListener('keydown', onKey);
      input.removeEventListener('input', autosize);
    };

    // Enter saves (segment text is one line; it only wraps for display)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(); }
      else if (e.key === 'Escape') { e.preventDefault(); input.value = segment.text; finish(); }
    };

    input.addEventListener('blur', finish);
    input.addEventListener('keydown', onKey);
  }

  // ===== Drawing =====

  draw(): void {
    if (!this.ctx) return;
    const { canvasWidth: w } = this.viewport;
    const h = this.height;

    this.ctx.clearRect(0, 0, w, h);

    const bgColor = this._colors ? this._colors.segmentBg : '#fafafa';
    this.ctx.fillStyle = bgColor;
    this.ctx.fillRect(0, 0, w, h);

    const filteredIds = new Set(this.getFilteredSegments().map(s => s.id));

    for (const seg of this.segments) {
      const isVisible = filteredIds.has(seg.id);
      const isSelected = this.selectedSegmentIds.has(seg.id) || seg.id === this.selectedSegmentId;
      const isHovered = seg.id === this.hoveredSegmentId;
      const isEditing = seg.id === this._editingSegmentId;

      if (!isVisible && (this.filterText || this.filterCategory)) {
        this.ctx.globalAlpha = 0.15;
      }

      this._drawSegment(seg, isSelected, isHovered, isEditing);
      this.ctx.globalAlpha = 1;
    }
  }

  // ----- Text layout (multi-line, wrapped to the segment width) -----

  /** Badge geometry for a segment at the current zoom. */
  private _layout(seg: Segment): { minX: number; maxX: number; textX0: number; textW: number; lines: string[]; rtl: boolean } {
    const x1 = this.viewport.timeToPixel(seg.start);
    const x2 = this.viewport.timeToPixel(seg.end);
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    let textX0 = minX + this.PAD_X;
    if (!this.speakerManager.enabled && this.categories[seg.category] && seg.category !== 'other') {
      textX0 += 12;  // category dot
    }
    const textW = maxX - this.PAD_X - textX0;
    const lines = textW > 10 ? this._wrap(seg.text, textW) : [];
    return { minX, maxX, textX0, textW, lines, rtl: SegmentTrack.isRtl(seg.text) };
  }

  /** Direction of the first strong character (Hebrew/Arabic ranges = RTL). */
  static isRtl(text: string): boolean {
    const m = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]|[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.exec(text);
    return !!m && /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(m[0]);
  }

  /** Greedy word wrap (long words are broken by character); cached per text and width. */
  private _wrap(text: string, width: number): string[] {
    const w = Math.floor(width);
    const key = w + '\u0000' + text;
    const hit = this._wrapCache.get(key);
    if (hit) return hit;
    const ctx = this.ctx;
    if (!ctx) return text ? [text] : [];
    ctx.font = this.TEXT_FONT;
    const fits = (t: string) => ctx.measureText(t).width <= w;
    const lines: string[] = [];
    let line = '';
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const candidate = line ? line + ' ' + word : word;
      if (fits(candidate)) { line = candidate; continue; }
      if (line) lines.push(line);
      if (fits(word)) { line = word; continue; }
      // Word wider than the badge: break it by characters
      let chunk = '';
      for (const ch of word) {
        if (chunk && !fits(chunk + ch)) { lines.push(chunk); chunk = ''; }
        chunk += ch;
      }
      line = chunk;
    }
    if (line) lines.push(line);
    if (this._wrapCache.size > 20000) this._wrapCache.clear();
    this._wrapCache.set(key, lines);
    return lines;
  }

  private _badgeHeight(lineCount: number): number {
    return Math.max(1, lineCount) * this.LINE_HEIGHT + 2 * this.BADGE_PAD_Y;
  }

  /** Space under the badge: speaker name line (if shown) plus a margin. */
  private _belowBadge(): number {
    return (this.showSpeakerLabels && this.speakerManager.enabled ? 16 : 0) + 8;
  }

  /** Lines that fit in the track's current height. */
  private _maxLines(): number {
    const avail = this.height - this.BADGE_Y - 2 * this.BADGE_PAD_Y - this._belowBadge();
    return Math.max(1, Math.floor(avail / this.LINE_HEIGHT));
  }

  /**
   * Track height needed to show every segment's full text at the current zoom
   * (independent of scroll position, so it does not change while scrolling).
   */
  requiredHeight(): number {
    if (!this.ctx) return this.height;
    let maxLines = 1;
    for (const seg of this.segments) {
      const n = this._layout(seg).lines.length;
      if (n > maxLines) maxLines = n;
    }
    return this.BADGE_Y + this._badgeHeight(maxLines) + 2 + this._belowBadge();
  }

  private _drawSegment(seg: Segment, isSelected: boolean, isHovered: boolean, isEditing: boolean): void {
    const { canvasWidth: w } = this.viewport;
    const lay = this._layout(seg);
    const { minX, maxX } = lay;
    if (maxX < -10 || minX > w + 10) return;

    const h = this.height;
    const color = this._getSegmentColor(seg);
    const baseAlpha = this.ctx!.globalAlpha;
    const alpha = isHovered ? 0.9 : 0.7;

    // Lines that fit; the last visible one gets an ellipsis if text is cut
    let lines = lay.lines;
    const maxLines = this._maxLines();
    if (lines.length > maxLines) {
      lines = lines.slice(0, maxLines);
      lines[maxLines - 1] = this._ellipsize(lines[maxLines - 1], lay.textW);
    }
    const bh = this._badgeHeight(lines.length);
    const regionTop = this.BADGE_Y + bh + 2;

    // Region fill
    this.ctx!.globalAlpha = baseAlpha * alpha * 0.15;
    this.ctx!.fillStyle = color;
    this.ctx!.fillRect(minX, regionTop, maxX - minX, h - regionTop);

    // Region border
    this.ctx!.globalAlpha = baseAlpha * alpha * 0.8;
    this.ctx!.strokeStyle = color;
    this.ctx!.lineWidth = isSelected ? 2 : 1;
    this.ctx!.strokeRect(minX, regionTop, maxX - minX, h - regionTop);

    // Resize handles
    if (isSelected || isHovered) {
      this.ctx!.globalAlpha = baseAlpha * 0.9;
      this.ctx!.fillStyle = color;
      this.ctx!.fillRect(minX - 2, regionTop, 4, h - regionTop);
      this.ctx!.fillRect(maxX - 2, regionTop, 4, h - regionTop);
    }

    this.ctx!.globalAlpha = baseAlpha;

    // Badge with the full text, speaker name underneath
    if (!isEditing) {
      this._drawSegmentBadge(seg, lay, lines, bh, color, isSelected);
    }
    if (this.showSpeakerLabels && this.speakerManager.enabled && seg.speakerId) {
      this._drawSpeakerName(seg.speakerId, minX, maxX, regionTop);
    }
  }

  private _ellipsize(line: string, width: number): string {
    const ctx = this.ctx!;
    ctx.font = this.TEXT_FONT;
    let t = line;
    while (t && ctx.measureText(t + '…').width > width) t = t.slice(0, -1);
    return t + '…';
  }

  private _drawSpeakerName(speakerId: string, minX: number, maxX: number, regionTop: number): void {
    const ctx = this.ctx!;
    const padX = this.PAD_X;
    const avail = maxX - minX - 2 * padX;
    if (avail < 12 || this.height - regionTop < 14) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(minX + padX, regionTop, avail, this.height - regionTop);
    ctx.clip();
    ctx.font = '600 9px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillStyle = this.speakerManager.getSpeakerColor(speakerId);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(this.speakerManager.getSpeakerName(speakerId), minX + padX, regionTop + 4);
    ctx.restore();
  }

  private _drawSegmentBadge(
    seg: Segment,
    lay: { minX: number; maxX: number; textX0: number; textW: number; rtl: boolean },
    lines: string[], bh: number, color: string, isSelected: boolean,
  ): void {
    const ctx = this.ctx!;
    const { minX, maxX } = lay;
    if (maxX - minX < 8) return;
    const y = this.BADGE_Y;

    // Badge background
    const prevAlpha = ctx.globalAlpha;
    ctx.globalAlpha = Math.min(prevAlpha, 0.95);
    ctx.fillStyle = this._colors
      ? (isSelected ? this._colors.segmentBadgeBgSelected : this._colors.segmentBadgeBg)
      : (isSelected ? '#fff7ed' : '#ffffff');
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(minX, y, maxX - minX, bh, 4);
    ctx.fill();
    ctx.stroke();

    // Category dot when speakers are disabled
    if (lay.textX0 > minX + this.PAD_X) {
      const cat = this.categories[seg.category];
      ctx.fillStyle = cat.color;
      ctx.beginPath();
      ctx.arc(minX + this.PAD_X + 4, y + this.BADGE_PAD_Y + this.LINE_HEIGHT / 2, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    // Text, one wrapped line per row; RTL text is right-aligned
    if (lines.length && lay.textW > 10) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(lay.textX0, y, lay.textW, bh);
      ctx.clip();
      ctx.font = this.TEXT_FONT;
      ctx.fillStyle = this._colors ? this._colors.segmentText : color;
      ctx.textBaseline = 'middle';
      ctx.direction = lay.rtl ? 'rtl' : 'ltr';
      ctx.textAlign = lay.rtl ? 'right' : 'left';
      const x = lay.rtl ? lay.textX0 + lay.textW : lay.textX0;
      lines.forEach((line, i) => {
        ctx.fillText(line, x, y + this.BADGE_PAD_Y + i * this.LINE_HEIGHT + this.LINE_HEIGHT / 2);
      });
      ctx.restore();
    }

    ctx.textBaseline = 'alphabetic';
    ctx.globalAlpha = prevAlpha;
  }

  // ===== Import / Export =====

  exportAudacity(): string {
    const sorted = [...this.segments].sort((a, b) => a.start - b.start);
    return sorted.map(s => `${s.start.toFixed(6)}\t${s.end.toFixed(6)}\t${s.text}`).join('\n');
  }

  exportJSON(): string {
    const sorted = [...this.segments].sort((a, b) => a.start - b.start);
    return JSON.stringify(sorted.map(s => ({
      start: s.start, end: s.end, text: s.text,
      speaker: s.speakerId ? this.speakerManager.getSpeakerById(s.speakerId)?.name ?? null : null,
      channel: s.channel ?? null,
      label: s.label ?? null,
      category: s.category
    })), null, 2);
  }

  exportSRT(): string {
    const sorted = [...this.segments].sort((a, b) => a.start - b.start);
    return sorted.map((s, i) => {
      const startStr = this._formatSRTTime(s.start);
      const endStr = this._formatSRTTime(s.end);
      return `${i + 1}\n${startStr} --> ${endStr}\n${s.text}\n`;
    }).join('\n');
  }

  exportVTT(): string {
    const sorted = [...this.segments].sort((a, b) => a.start - b.start);
    const cues = sorted.map(s => {
      const startStr = this._formatVTTTime(s.start);
      const endStr = this._formatVTTTime(s.end);
      return `${startStr} --> ${endStr}\n${s.text}`;
    });
    return 'WEBVTT\n\n' + cues.join('\n\n');
  }

  /**
   * Segments as STM records. Missing metadata gets defaults:
   * channel "1", speaker "<fileId>_spk1", no label.
   */
  toStmSegments(fileId: string): StmSegment[] {
    const fallbackSpk = defaultSpeakerFor(fileId);
    return this.segments.map(s => {
      const spk = s.speakerId ? this.speakerManager.getSpeakerById(s.speakerId) : undefined;
      return {
        fileId,
        channel: sanitizeToken(s.channel ?? '', DEFAULT_CHANNEL),
        speaker: spk ? sanitizeToken(spk.name, fallbackSpk) : fallbackSpk,
        start: s.start,
        end: s.end,
        label: s.label ?? null,
        text: s.text,
      };
    });
  }

  exportSTM(fileId: string = 'audio', precision: number = 2): string {
    return serializeStm(this.toStmSegments(fileId), precision);
  }

  /** Replace all segments and speakers with the given STM records. */
  importStm(records: StmSegment[]): void {
    this.speakerManager.clear();
    this.segments = records.map(r => ({
      id: uniqueId('seg'),
      start: r.start,
      end: r.end,
      text: r.text,
      speakerId: this.speakerManager.getOrAddByName(r.speaker).id,
      category: 'speech',
      channel: r.channel,
      label: r.label,
    }));
    this.selectedSegmentId = null;
    this.selectedSegmentIds.clear();
  }

  exportTSV(columns: string[]): string {
    const sorted = [...this.segments].sort((a, b) => a.start - b.start);
    const header = columns.join('\t');
    const rows = sorted.map(s => {
      return columns.map(col => {
        switch (col) {
          case 'start': return s.start.toFixed(6);
          case 'end': return s.end.toFixed(6);
          case 'speaker': return s.speakerId ? this.speakerManager.getSpeakerName(s.speakerId) : '';
          case 'text': return s.text;
          case 'category': return s.category;
          case 'duration': return (s.end - s.start).toFixed(6);
          default: return '';
        }
      }).join('\t');
    });
    return header + '\n' + rows.join('\n');
  }

  exportELAN(): string {
    const sorted = [...this.segments].sort((a, b) => a.start - b.start);
    const annotations = sorted.map((s, i) =>
      `        <ANNOTATION>
            <ALIGNABLE_ANNOTATION ANNOTATION_ID="a${i + 1}" TIME_SLOT_REF1="ts${i * 2 + 1}" TIME_SLOT_REF2="ts${i * 2 + 2}">
                <ANNOTATION_VALUE>${this._escapeXml(s.text)}</ANNOTATION_VALUE>
            </ALIGNABLE_ANNOTATION>
        </ANNOTATION>`
    );
    const timeSlots = sorted.map((s, i) => {
      const startMs = Math.round(s.start * 1000);
      const endMs = Math.round(s.end * 1000);
      return `        <TIME_SLOT TIME_SLOT_ID="ts${i * 2 + 1}" TIME_VALUE="${startMs}"/>\n        <TIME_SLOT TIME_SLOT_ID="ts${i * 2 + 2}" TIME_VALUE="${endMs}"/>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?>
<ANNOTATION_DOCUMENT>
    <HEADER MEDIA_FILE="" TIME_UNITS="milliseconds"/>
    <TIME_ORDER>
${timeSlots.join('\n')}
    </TIME_ORDER>
    <TIER LINGUISTIC_TYPE_REF="default-lt" TIER_ID="Segments">
${annotations.join('\n')}
    </TIER>
    <LINGUISTIC_TYPE LINGUISTIC_TYPE_ID="default-lt" TIME_ALIGNABLE="true"/>
</ANNOTATION_DOCUMENT>`;
  }

  // ===== Import =====

  importAudacity(text: string): void {
    const lines = text.trim().split('\n').filter(l => l.trim());
    const imported: Segment[] = [];
    for (const line of lines) {
      const parts = line.split('\t');
      if (parts.length >= 2) {
        const start = parseFloat(parts[0]);
        const end = parseFloat(parts[1]);
        const segText = parts[2] || '';
        if (!isNaN(start) && !isNaN(end)) {
          imported.push({
            id: uniqueId('seg'), start, end: Math.max(start + 0.01, end),
            text: segText, speakerId: null, category: 'speech'
          });
        }
      }
    }
    this.segments = imported;
    this.selectedSegmentId = null;
    this.selectedSegmentIds.clear();
  }

  importJSON(text: string): void {
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) throw new Error('Expected array');
    this.segments = arr.map((item: Record<string, unknown>) => {
      // "speaker" (name) is what exportJSON writes; "speakerId" is the legacy field
      let speakerId = (item.speakerId as string) || null;
      if (typeof item.speaker === 'string' && item.speaker) {
        speakerId = this.speakerManager.getOrAddByName(item.speaker).id;
      }
      const seg: Segment = {
        id: uniqueId('seg'),
        start: (item.start as number) || 0,
        end: (item.end as number) || (item.start as number) || 0,
        text: (item.text as string) || '',
        speakerId,
        category: (item.category as string) || 'speech'
      };
      if (item.channel != null) seg.channel = String(item.channel);
      if (typeof item.label === 'string') seg.label = item.label;
      return seg;
    });
    this.selectedSegmentId = null;
    this.selectedSegmentIds.clear();
  }

  importSRT(text: string): void {
    const blocks = text.trim().split(/\n\n+/);
    const imported: Segment[] = [];
    for (const block of blocks) {
      const lines = block.split('\n');
      if (lines.length >= 3) {
        const timeLine = lines[1];
        const match = timeLine.match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
        if (match) {
          const start = parseInt(match[1]) * 3600 + parseInt(match[2]) * 60 + parseInt(match[3]) + parseInt(match[4]) / 1000;
          const end = parseInt(match[5]) * 3600 + parseInt(match[6]) * 60 + parseInt(match[7]) + parseInt(match[8]) / 1000;
          const segText = lines.slice(2).join('\n');
          imported.push({
            id: uniqueId('seg'), start, end,
            text: segText, speakerId: null, category: 'speech'
          });
        }
      }
    }
    this.segments = imported;
    this.selectedSegmentId = null;
    this.selectedSegmentIds.clear();
  }

  importVTT(text: string): void {
    const lines = text.replace(/^WEBVTT.*\n?/, '').trim().split(/\n\n+/);
    const imported: Segment[] = [];
    for (const block of lines) {
      const blockLines = block.split('\n');
      for (let i = 0; i < blockLines.length; i++) {
        const match = blockLines[i].match(/(\d{2}):(\d{2}):(\d{2})\.(\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})\.(\d{3})/);
        if (match) {
          const start = parseInt(match[1]) * 3600 + parseInt(match[2]) * 60 + parseInt(match[3]) + parseInt(match[4]) / 1000;
          const end = parseInt(match[5]) * 3600 + parseInt(match[6]) * 60 + parseInt(match[7]) + parseInt(match[8]) / 1000;
          const segText = blockLines.slice(i + 1).join('\n');
          imported.push({
            id: uniqueId('seg'), start, end,
            text: segText, speakerId: null, category: 'speech'
          });
          break;
        }
      }
    }
    this.segments = imported;
    this.selectedSegmentId = null;
    this.selectedSegmentIds.clear();
  }

  importAuto(text: string): void {
    text = text.trim();
    if (text.startsWith('[') || text.startsWith('{')) {
      this.importJSON(text);
    } else if (text.startsWith('WEBVTT')) {
      this.importVTT(text);
    } else if (text.includes('-->') && /^\d+\s*\n/.test(text)) {
      this.importSRT(text);
    } else {
      this.importAudacity(text);
    }
  }

  // ===== Time Format Helpers =====

  private _formatSRTTime(seconds: number): string {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const ms = Math.round((seconds % 1) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  }

  private _formatVTTTime(seconds: number): string {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const ms = Math.round((seconds % 1) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  private _escapeXml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
}
