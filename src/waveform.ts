// ===== Waveform Renderer (Mipmap Peak Cache) =====

import { setupHiDPICanvas } from './utils';
import { Viewport } from './viewport';
import { AudioEngine } from './audio-engine';
import type { ThemeColors } from './types';

interface PeakData {
  mins: Float32Array;
  maxs: Float32Array;
}

type MipmapLevels = Record<number, PeakData>;

const DEFAULT_COLORS: Pick<ThemeColors, 'waveformFill' | 'waveformStroke' | 'waveformCenter' | 'channelSep' | 'axisBg' | 'axisTick' | 'axisText'> = {
  waveformFill: 'rgba(79, 70, 229, 0.3)',
  waveformStroke: '#4f46e5',
  waveformCenter: 'rgba(79, 70, 229, 0.12)',
  channelSep: 'rgba(0, 0, 0, 0.12)',
  axisBg: 'rgba(240, 240, 244, 0.85)',
  axisTick: 'rgba(0, 0, 0, 0.1)',
  axisText: '#7a7a8e',
};

export class WaveformRenderer {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null = null;
  viewport: Viewport;
  audioEngine: AudioEngine;
  themeColors: ThemeColors = DEFAULT_COLORS as ThemeColors;
  _mipmaps: Record<number, MipmapLevels> = {};
  private _worker: Worker | null = null;
  private _pendingMipmaps: Set<number> = new Set();

  constructor(canvas: HTMLCanvasElement, viewport: Viewport, audioEngine: AudioEngine) {
    this.canvas = canvas;
    this.viewport = viewport;
    this.audioEngine = audioEngine;
  }

  resize(width: number, height: number): void {
    this.ctx = setupHiDPICanvas(this.canvas, width, height);
  }

  clearCache(): void {
    this._mipmaps = {};
  }

  async buildMipmaps(): Promise<void> {
    if (!this.audioEngine.audioBuffer) return;
    const numCh = this.audioEngine.channels;

    for (let ch = 0; ch < numCh; ch++) {
      const data = this.audioEngine.getChannelData(ch);
      this._buildMipmapForChannel(data, ch);
    }
  }

  // Peak cache: min/max per bucket of MIN_LEVEL, 2*MIN_LEVEL, ... samples.
  // Starting at 16 (not 2) keeps it at ~1/8 of the audio's memory; views
  // zoomed in further read the raw samples, which are few on screen there.
  static readonly MIN_LEVEL = 16;
  static readonly MAX_LEVEL = 65536;

  private _buildMipmapForChannel(data: Float32Array, channel: number): void {
    const levels: MipmapLevels = {};
    const L0 = WaveformRenderer.MIN_LEVEL;
    const n0 = Math.ceil(data.length / L0);
    const mins0 = new Float32Array(n0);
    const maxs0 = new Float32Array(n0);
    for (let i = 0, j = 0; i < n0; i++) {
      const end = Math.min(j + L0, data.length);
      let mn = data[j], mx = mn;
      for (j++; j < end; j++) {
        const v = data[j];
        if (v < mn) mn = v; else if (v > mx) mx = v;
      }
      mins0[i] = mn; maxs0[i] = mx;
    }
    levels[L0] = { mins: mins0, maxs: maxs0 };

    for (let spp = L0 * 2; spp <= WaveformRenderer.MAX_LEVEL; spp *= 2) {
      const prev = levels[spp / 2];
      const n = Math.ceil(prev.mins.length / 2);
      const mins = new Float32Array(n);
      const maxs = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const a = i * 2, b = a + 1;
        if (b < prev.mins.length) {
          mins[i] = prev.mins[a] < prev.mins[b] ? prev.mins[a] : prev.mins[b];
          maxs[i] = prev.maxs[a] > prev.maxs[b] ? prev.maxs[a] : prev.maxs[b];
        } else {
          mins[i] = prev.mins[a]; maxs[i] = prev.maxs[a];
        }
      }
      levels[spp] = { mins, maxs };
    }
    this._mipmaps[channel] = levels;
  }

  /**
   * Min/max for `count` pixel columns of `spp` samples each (spp may be
   * fractional), starting at sample `start`. Cost is proportional to `count`,
   * not to the file length. Columns outside the audio are 0.
   */
  columnPeaks(channel: number, start: number, spp: number, count: number): PeakData {
    const data = this.audioEngine.getChannelData(channel);
    const len = data.length;
    const mins = new Float32Array(count);
    const maxs = new Float32Array(count);

    let level = 0;
    if (spp >= WaveformRenderer.MIN_LEVEL) {
      level = WaveformRenderer.MIN_LEVEL;
      while (level * 2 <= spp && level < WaveformRenderer.MAX_LEVEL) level *= 2;
    }
    const lvl = level ? this._mipmaps[channel]?.[level] : undefined;

    for (let x = 0; x < count; x++) {
      const s0 = Math.max(0, start + x * spp);
      const s1 = Math.min(len, start + (x + 1) * spp);
      if (s1 <= s0) continue;
      let mn = 1, mx = -1;
      if (lvl) {
        const i0 = Math.floor(s0 / level);
        const i1 = Math.min(lvl.mins.length, Math.max(i0 + 1, Math.floor(s1 / level)));
        for (let i = i0; i < i1; i++) {
          if (lvl.mins[i] < mn) mn = lvl.mins[i];
          if (lvl.maxs[i] > mx) mx = lvl.maxs[i];
        }
      } else {
        const j0 = Math.floor(s0);
        const j1 = Math.min(len, Math.max(j0 + 1, Math.floor(s1)));
        for (let j = j0; j < j1; j++) {
          const v = data[j];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
      if (mn <= mx) { mins[x] = mn; maxs[x] = mx; }
    }
    return { mins, maxs };
  }

  draw(): void {
    if (!this.ctx) return;
    const { canvasWidth: w, canvasHeight: h, samplesPerPixel: spp, scrollSamples } = this.viewport;
    const numChannels = this.audioEngine.channels;
    if (numChannels === 0) return;

    this.ctx.clearRect(0, 0, w, h);
    const channelHeight = h / numChannels;

    // Only the visible columns: cost depends on the canvas width, not the file length
    const total = this.audioEngine.totalSamples;
    const count = Math.max(0, Math.min(Math.ceil(w) + 1, Math.ceil((total - scrollSamples) / spp)));

    for (let ch = 0; ch < numChannels; ch++) {
      const peaks = this.columnPeaks(ch, scrollSamples, spp, count);
      const yOffset = ch * channelHeight;
      const centerY = yOffset + channelHeight / 2;

      const tc = this.themeColors;
      this.ctx.strokeStyle = tc.waveformCenter;
      this.ctx.lineWidth = 1;
      this.ctx.beginPath();
      this.ctx.moveTo(0, centerY);
      this.ctx.lineTo(w, centerY);
      this.ctx.stroke();

      const startPeak = 0;
      const endPeak = count;
      const subPixelOffset = 0;

      this.ctx.fillStyle = tc.waveformFill;
      this.ctx.beginPath();
      for (let i = startPeak; i < endPeak; i++) {
        const x = (i - startPeak) - subPixelOffset;
        const y = centerY - peaks.maxs[i] * (channelHeight / 2);
        if (i === startPeak) this.ctx.moveTo(x, y);
        else this.ctx.lineTo(x, y);
      }
      for (let i = endPeak - 1; i >= startPeak; i--) {
        const x = (i - startPeak) - subPixelOffset;
        const y = centerY - peaks.mins[i] * (channelHeight / 2);
        this.ctx.lineTo(x, y);
      }
      this.ctx.closePath();
      this.ctx.fill();

      this.ctx.strokeStyle = tc.waveformStroke;
      this.ctx.lineWidth = 0.5;
      this.ctx.beginPath();
      for (let i = startPeak; i < endPeak; i++) {
        const x = (i - startPeak) - subPixelOffset;
        const y = centerY - peaks.maxs[i] * (channelHeight / 2);
        if (i === startPeak) this.ctx.moveTo(x, y);
        else this.ctx.lineTo(x, y);
      }
      this.ctx.stroke();
      this.ctx.beginPath();
      for (let i = startPeak; i < endPeak; i++) {
        const x = (i - startPeak) - subPixelOffset;
        const y = centerY - peaks.mins[i] * (channelHeight / 2);
        if (i === startPeak) this.ctx.moveTo(x, y);
        else this.ctx.lineTo(x, y);
      }
      this.ctx.stroke();

      if (numChannels > 1 && ch < numChannels - 1) {
        this.ctx.strokeStyle = tc.channelSep;
        this.ctx.lineWidth = 1;
        this.ctx.beginPath();
        this.ctx.moveTo(0, yOffset + channelHeight);
        this.ctx.lineTo(w, yOffset + channelHeight);
        this.ctx.stroke();
      }
    }
  }

  drawDbScale(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const numChannels = this.audioEngine.channels || 1;
    const chH = height / numChannels;
    const tc = this.themeColors;

    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = tc.axisBg;
    ctx.fillRect(0, 0, width, height);

    const dbMarks = [0, -6, -12, -24, -48];
    ctx.font = '9px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'right';

    for (let ch = 0; ch < numChannels; ch++) {
      const centerY = ch * chH + chH / 2;
      for (const db of dbMarks) {
        const linear = Math.pow(10, db / 20);
        const yUp = centerY - linear * (chH / 2);
        const yDown = centerY + linear * (chH / 2);

        ctx.strokeStyle = tc.axisTick;
        ctx.lineWidth = 0.5;
        ctx.beginPath(); ctx.moveTo(width - 3, yUp); ctx.lineTo(width, yUp); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(width - 3, yDown); ctx.lineTo(width, yDown); ctx.stroke();

        ctx.fillStyle = tc.axisText;
        if (db === 0) {
          ctx.fillText('0', width - 4, centerY - linear * (chH / 2) + 3);
        } else {
          ctx.fillText(`${db}`, width - 4, yUp + 3);
        }
      }
    }
  }
}
