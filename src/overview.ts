// ===== Overview strip =====
// The whole recording in miniature under the tracks: waveform (all channels,
// normalized), segment marks along the bottom and the playhead. The visible
// window is a DOM box positioned by the app on top of this canvas.

import { setupHiDPICanvas } from './utils';
import { Viewport } from './viewport';
import { AudioEngine } from './audio-engine';
import { WaveformRenderer } from './waveform';
import type { ThemeColors } from './types';

export interface OverviewMark {
  start: number;
  end: number;
  color: string;
}

const MARK_HEIGHT = 3;
const MAX_GAIN = 8;  // normalization limit, so near-silent files don't become noise walls

export class OverviewRenderer {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null = null;
  width = 0;
  height = 0;
  themeColors: ThemeColors | null = null;

  private _static: HTMLCanvasElement | null = null;
  private _staticKey: unknown[] = [];

  constructor(
    canvas: HTMLCanvasElement,
    private viewport: Viewport,
    private audioEngine: AudioEngine,
    private waveform: WaveformRenderer,
  ) {
    this.canvas = canvas;
  }

  resize(width: number, height: number): void {
    this.width = Math.max(0, Math.floor(width));
    this.height = Math.max(0, Math.floor(height));
    this.ctx = setupHiDPICanvas(this.canvas, this.width, this.height);
  }

  /** Time (s) at an x position (CSS px) in the strip. */
  timeAtPixel(px: number): number {
    if (this.width <= 0) return 0;
    return (Math.max(0, Math.min(this.width, px)) / this.width) * this.viewport.duration;
  }

  draw(cursorTime: number, marks: OverviewMark[]): void {
    const ctx = this.ctx;
    if (!ctx || this.width <= 0 || this.height <= 0) return;
    ctx.clearRect(0, 0, this.width, this.height);
    const duration = this.viewport.duration;
    if (!this.audioEngine.audioBuffer || duration <= 0) return;

    const stat = this._getStatic();
    if (stat) ctx.drawImage(stat, 0, 0, this.width, this.height);

    // Segment marks along the bottom edge
    const k = this.width / duration;
    for (const m of marks) {
      const x = m.start * k;
      ctx.fillStyle = m.color;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(x, this.height - MARK_HEIGHT, Math.max(1, (m.end - m.start) * k), MARK_HEIGHT);
    }
    ctx.globalAlpha = 1;

    // Playhead
    const cx = Math.round(cursorTime * k) + 0.5;
    ctx.strokeStyle = this.themeColors?.cursor ?? '#ef4444';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, this.height);
    ctx.stroke();
  }

  /** Waveform image, rebuilt only when the audio, size or theme changes. */
  private _getStatic(): HTMLCanvasElement | null {
    const dpr = window.devicePixelRatio || 1;
    const key = [this.audioEngine.audioBuffer, this.waveform._mipmaps, this.width, this.height, dpr, this.themeColors];
    if (this._static && key.every((v, i) => v === this._staticKey[i])) return this._static;

    const w = this.width, h = this.height;
    const { mins, maxs } = this._peaks(w);
    let peak = 0;
    for (let x = 0; x < w; x++) peak = Math.max(peak, Math.abs(mins[x]), Math.abs(maxs[x]));
    const gain = peak > 0 ? Math.min(MAX_GAIN, 1 / peak) : 1;

    const off = document.createElement('canvas');
    off.width = Math.max(1, Math.round(w * dpr));
    off.height = Math.max(1, Math.round(h * dpr));
    const ctx = off.getContext('2d')!;
    ctx.scale(dpr, dpr);
    const tc = this.themeColors;
    ctx.fillStyle = tc?.canvasBg ?? '#fafafa';
    ctx.fillRect(0, 0, w, h);

    const waveH = h - MARK_HEIGHT - 2;
    const mid = 1 + waveH / 2;
    const half = (waveH / 2) * 0.95;
    ctx.fillStyle = tc?.waveformStroke ?? '#4f46e5';
    ctx.globalAlpha = 0.55;
    for (let x = 0; x < w; x++) {
      const top = mid - maxs[x] * gain * half;
      const bottom = mid - mins[x] * gain * half;
      ctx.fillRect(x, top, 1, Math.max(1, bottom - top));
    }
    ctx.globalAlpha = 1;

    this._static = off;
    this._staticKey = key;
    return off;
  }

  /** Per-pixel min/max over all channels, from the waveform mipmaps when available. */
  private _peaks(w: number): { mins: Float32Array; maxs: Float32Array } {
    const mins = new Float32Array(w).fill(1);
    const maxs = new Float32Array(w).fill(-1);
    const total = this.audioEngine.totalSamples;
    const spp = total / Math.max(1, w);

    for (let ch = 0; ch < this.audioEngine.channels; ch++) {
      let level = 2;
      while (level * 2 <= spp && level < 65536) level *= 2;
      const lvl = spp >= 2 ? this.waveform._mipmaps[ch]?.[level] : undefined;
      if (lvl) {
        const ratio = spp / level;
        for (let x = 0; x < w; x++) {
          const i0 = Math.floor(x * ratio);
          const i1 = Math.min(lvl.mins.length, Math.max(i0 + 1, Math.floor((x + 1) * ratio)));
          for (let i = i0; i < i1; i++) {
            if (lvl.mins[i] < mins[x]) mins[x] = lvl.mins[i];
            if (lvl.maxs[i] > maxs[x]) maxs[x] = lvl.maxs[i];
          }
        }
      } else {
        const data = this.audioEngine.getChannelData(ch);
        for (let x = 0; x < w; x++) {
          const i0 = Math.floor(x * spp);
          const i1 = Math.min(data.length, Math.max(i0 + 1, Math.floor((x + 1) * spp)));
          for (let i = i0; i < i1; i++) {
            if (data[i] < mins[x]) mins[x] = data[i];
            if (data[i] > maxs[x]) maxs[x] = data[i];
          }
        }
      }
    }
    for (let x = 0; x < w; x++) {
      if (mins[x] > maxs[x]) { mins[x] = 0; maxs[x] = 0; }  // no samples under this pixel
    }
    return { mins, maxs };
  }
}
