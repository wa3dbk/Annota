// ===== Open Transcript (STM) dialog =====
// Pick a file id from a (possibly multi-file) STM and the audio to go with it.

import type { StmFileSummary } from '../formats/stm';
import { formatTime } from '../utils';

export interface StmOpenOptions {
  title?: string;
  sourceName: string;
  files: StmFileSummary[];
  /** Audio files the user supplied alongside the STM (multi-select / drop). */
  audioCandidates: File[];
  /** Name of the audio already loaded in the editor, if any. */
  currentAudioName: string | null;
}

export interface StmOpenChoice {
  fileId: string;
  /** Audio to load, or null to keep the audio already loaded. */
  audio: File | null;
}

const MAX_ROWS = 500;

export function audioBaseName(name: string): string {
  return name.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function showStmOpenDialog(opts: StmOpenOptions): Promise<StmOpenChoice | null> {
  return new Promise(resolve => {
    const byBase = new Map<string, File>();
    for (const f of opts.audioCandidates) byBase.set(audioBaseName(f.name), f);
    const currentBase = opts.currentAudioName ? audioBaseName(opts.currentAudioName) : null;

    const initial =
      opts.files.find(f => byBase.has(f.fileId)) ??
      opts.files.find(f => f.fileId === currentBase) ??
      opts.files[0];
    let selectedId = initial.fileId;
    let manualAudio: File | null = null;

    // ----- DOM -----
    const overlay = el('div', 'dialog-overlay');
    const dialog = el('div', 'dialog stm-open-dialog');
    dialog.appendChild(el('h3', undefined, opts.title ?? 'Open Transcript'));
    const body = el('div', 'dialog-body');
    dialog.appendChild(body);

    const n = opts.files.length;
    body.appendChild(el('div', 'stm-hint',
      `${opts.sourceName} · ${n} file id${n === 1 ? '' : 's'}`));

    const search = el('input', 'stm-search') as HTMLInputElement;
    search.type = 'text';
    search.placeholder = 'Filter file ids…';
    if (n > 1) body.appendChild(search);

    const list = el('div', 'stm-file-list');
    body.appendChild(list);

    const audioBox = el('div', 'stm-audio-box');
    body.appendChild(audioBox);

    const audioInput = el('input') as HTMLInputElement;
    audioInput.type = 'file';
    audioInput.accept = 'audio/*,.wav,.mp3,.flac,.ogg,.m4a,.aac,.webm';
    audioInput.style.display = 'none';
    dialog.appendChild(audioInput);

    const actions = el('div', 'dialog-actions');
    const btnCancel = el('button', 'btn-secondary', 'Cancel');
    const btnOpen = el('button', 'btn-primary', 'Open');
    actions.append(btnCancel, btnOpen);
    dialog.appendChild(actions);
    overlay.appendChild(dialog);

    // ----- Behaviour -----
    type AudioPlan = { kind: 'file'; file: File; matched: boolean } | { kind: 'current' } | { kind: 'none' };

    function audioPlan(): AudioPlan {
      if (manualAudio) return { kind: 'file', file: manualAudio, matched: audioBaseName(manualAudio.name) === selectedId };
      const match = byBase.get(selectedId);
      if (match) return { kind: 'file', file: match, matched: true };
      if (opts.currentAudioName) return { kind: 'current' };
      return { kind: 'none' };
    }

    function renderList(): void {
      const q = search.value.trim().toLowerCase();
      const shown = q ? opts.files.filter(f => f.fileId.toLowerCase().includes(q)) : opts.files;
      list.replaceChildren();
      for (const f of shown.slice(0, MAX_ROWS)) {
        const row = el('div', 'stm-file-row' + (f.fileId === selectedId ? ' selected' : ''));
        row.appendChild(el('span', 'stm-file-id', f.fileId));
        const ch = f.channels.length === 1 ? `ch ${f.channels[0]}` : `${f.channels.length} ch`;
        row.appendChild(el('span', 'stm-file-meta',
          `${f.segments} seg · ${ch} · ${f.speakers.length} spk · ${formatTime(f.lastEnd, 1)}`));
        if (byBase.has(f.fileId) || f.fileId === currentBase) {
          row.appendChild(el('span', 'stm-file-audio', '♪'));
          row.title = 'Matching audio available';
        }
        row.addEventListener('click', () => select(f.fileId));
        row.addEventListener('dblclick', () => { select(f.fileId); confirm(); });
        list.appendChild(row);
      }
      if (shown.length > MAX_ROWS) {
        list.appendChild(el('div', 'stm-hint stm-more', `${shown.length - MAX_ROWS} more — refine the filter`));
      } else if (shown.length === 0) {
        list.appendChild(el('div', 'stm-hint stm-more', 'No matching file id'));
      }
    }

    function renderAudio(): void {
      audioBox.replaceChildren();
      const plan = audioPlan();
      const line = el('div', 'stm-audio-line');
      line.appendChild(el('span', 'stm-audio-label', 'Audio:'));
      if (plan.kind === 'file') {
        line.appendChild(el('span', 'stm-audio-name', plan.file.name));
      } else if (plan.kind === 'current') {
        line.appendChild(el('span', 'stm-audio-name', `keep loaded “${opts.currentAudioName}”`));
      } else {
        line.appendChild(el('span', 'stm-audio-name stm-audio-missing', 'none selected'));
      }
      const btnPick = el('button', 'btn-secondary btn-sm', 'Choose audio…');
      btnPick.addEventListener('click', () => audioInput.click());
      line.appendChild(btnPick);
      audioBox.appendChild(line);

      const mismatch =
        (plan.kind === 'file' && !plan.matched) ||
        (plan.kind === 'current' && currentBase !== selectedId);
      if (mismatch) {
        audioBox.appendChild(el('div', 'stm-hint stm-warn',
          `Audio name does not match “${selectedId}”. Check it is the right recording.`));
      } else if (plan.kind === 'none') {
        audioBox.appendChild(el('div', 'stm-hint',
          `Looking for “${selectedId}.<wav|mp3|…>” — choose it, or select it together with the STM next time.`));
      }
      btnOpen.disabled = plan.kind === 'none';
    }

    function select(id: string): void {
      if (id !== selectedId) manualAudio = null;
      selectedId = id;
      renderList();
      renderAudio();
    }

    function close(result: StmOpenChoice | null): void {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(result);
    }

    function confirm(): void {
      const plan = audioPlan();
      if (plan.kind === 'none') return;
      close({ fileId: selectedId, audio: plan.kind === 'file' ? plan.file : null });
    }

    function onKey(e: KeyboardEvent): void {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); confirm(); }
      else e.stopPropagation(); // keep app shortcuts (space = play, etc.) out while typing
    }

    search.addEventListener('input', renderList);
    audioInput.addEventListener('change', () => {
      const f = audioInput.files?.[0];
      if (f) { manualAudio = f; renderAudio(); }
      audioInput.value = '';
    });
    btnCancel.addEventListener('click', () => close(null));
    btnOpen.addEventListener('click', confirm);
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) close(null); });
    document.addEventListener('keydown', onKey, true);

    renderList();
    renderAudio();
    document.body.appendChild(overlay);
    (n > 1 ? search : btnOpen).focus();
    list.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  });
}
