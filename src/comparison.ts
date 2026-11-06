import { invoke, isTauri } from '@tauri-apps/api/core';
import { modelPresets } from './modelPresets';
import type { Settings, Target } from './settings';

interface Trial {
  translation: { text: string; elapsedSeconds: number; loadSeconds: number | null };
  memoryBytes: number | null;
  vramBytes: number | null;
  warning: string | null;
}

export function setupComparison(host: HTMLElement, read: () => Settings, source: HTMLTextAreaElement,
  lock: (value: boolean) => void) {
  host.innerHTML = `<details class="comparison"><summary>PLaMo 0.8B / 2B を比較</summary>
    <p>原文欄の同じ日本語を、英語・中国語（簡体字）・韓国語へ翻訳します。先にモデル管理から両モデルをダウンロードしてください。</p>
    <p>各翻訳前に両PLaMoを解放し、未ロード状態から計測します。他のOllama利用は停止してください。OSのファイルキャッシュは消去しません。</p>
    <div class="comparison-actions"><button class="secondary" id="compare-start">6件の比較を開始</button>
    <button class="secondary" id="compare-stop" disabled>現在の翻訳後に中止</button>
    <button class="secondary" id="compare-clear">比較結果をクリア</button></div>
    <p id="compare-status" role="status" aria-live="polite"></p>
    <p class="comparison-note">初回待ち時間＝読み込みを含む訳文完成までの時間（最初の文字が出る時間ではありません）。メモリー＝翻訳直後のOllama報告値、VRAMはその内訳。ピーク値・PC全体の使用量ではありません。品質は訳抜け・意味・自然さを見て手動評価してください。結果・評価は保存されません。</p>
    <div id="compare-source"></div><div id="compare-results"></div></details>`;
  const get = <T extends HTMLElement>(id: string) => host.querySelector<T>(`#${id}`)!;
  const start = get<HTMLButtonElement>('compare-start');
  const stop = get<HTMLButtonElement>('compare-stop');
  const clear = get<HTMLButtonElement>('compare-clear');
  const status = get('compare-status');
  const results = get('compare-results');
  const original = get('compare-source');
  let active = false;
  let cancelled = false;
  const choices = modelPresets.slice(0, 2);
  const languages: [Target, string][] = [['english', '英語'], ['chinese', '中国語（簡体字）'], ['korean', '韓国語']];
  const seconds = (value: number | null) => value == null ? '取得不可' : `${value.toFixed(2)} 秒`;
  const mib = (value: number | null) => value == null ? '取得不可' : `${(value / 1024 ** 2).toFixed(0)} MiB`;
  function reset() { results.replaceChildren(); original.replaceChildren(); status.textContent = ''; }
  clear.addEventListener('click', reset);
  stop.addEventListener('click', () => {
    cancelled = true; stop.disabled = true;
    status.textContent = '現在の翻訳とモデル解放が終わったら中止します。';
  });
  start.addEventListener('click', async () => {
    if (start.disabled || active) return;
    if (!isTauri()) { status.textContent = '比較はデスクトップ版で利用できます。'; return; }
    const settings = read();
    if (!Number.isInteger(settings.timeoutSeconds) || settings.timeoutSeconds < 10 || settings.timeoutSeconds > 600) {
      status.textContent = '待機時間は10〜600秒で指定してください。'; return;
    }
    const text = source.value;
    if (new TextEncoder().encode(text).length > 7500 || text.includes('<|plamo:')) {
      status.textContent = '原文はUTF-8で7,500バイト以内にし、PLaMoの制御トークンを取り除いてください。'; return;
    }
    reset(); active = true; cancelled = false; lock(true); stop.disabled = false;
    original.textContent = `比較に使用した原文：\n${text}`;
    let completed = 0;
    let failed = false;
    try {
      status.textContent = 'サーバーとモデルを確認しています…';
      await invoke('start_ollama', { settings });
      const available = await invoke<string[]>('list_models', { settings });
      const missing = choices.filter(choice => !available.includes(choice.id));
      if (missing.length) throw new Error(`モデル管理から先にダウンロードしてください：${missing.map(m => m.label).join(' / ')}`);
      for (const [target, label] of languages) {
        const group = document.createElement('section');
        const title = document.createElement('h3'); title.textContent = label; group.append(title);
        const pair = document.createElement('div'); pair.className = 'comparison-pair'; group.append(pair);
        results.append(group);
        for (let index = 0; index < choices.length; index++) {
          if (cancelled) break;
          const choice = choices[index];
          const card = document.createElement('article'); card.className = 'comparison-card'; pair.append(card);
          const heading = document.createElement('h4'); heading.textContent = index === 0 ? 'PLaMo 0.8B' : 'PLaMo 2B'; card.append(heading);
          const detail = document.createElement('p'); detail.textContent = '解放・翻訳・計測中…'; card.append(detail);
          status.textContent = `${completed + 1} / 6：${heading.textContent} → ${label}`;
          try {
            const trial = await invoke<Trial>('compare_translation', { settings: { ...settings, model: choice.id }, text, target });
            detail.textContent = `初回待ち時間 ${seconds(trial.translation.elapsedSeconds)} ／ 読み込み ${seconds(trial.translation.loadSeconds)}\nモデルメモリー ${mib(trial.memoryBytes)} ／ うちVRAM ${mib(trial.vramBytes)}`;
            const output = document.createElement('p'); output.className = 'comparison-output'; output.textContent = trial.translation.text; card.append(output);
            const rating = document.createElement('label'); rating.textContent = '品質（手動評価）';
            const select = document.createElement('select');
            for (const name of ['未評価', '5：そのまま使える', '4：軽微な修正', '3：修正が必要', '2：大きな誤訳', '1：使えない']) {
              const option = document.createElement('option'); option.textContent = name; select.append(option);
            }
            rating.append(select); card.append(rating);
            const notes = document.createElement('textarea'); notes.placeholder = '訳抜け・意味・自然さなどのメモ'; notes.setAttribute('aria-label', `${heading.textContent} ${label}の評価メモ`); card.append(notes);
            completed++;
            if (trial.warning) { const warning = document.createElement('p'); warning.className = 'error'; warning.textContent = trial.warning; card.append(warning); throw new Error(trial.warning); }
          } catch (error) {
            const message = document.createElement('p'); message.className = 'error'; message.textContent = String(error); card.append(message);
            throw error;
          }
        }
        if (cancelled) break;
      }
    } catch (error) { failed = true; status.textContent = `比較を停止しました：${String(error)}`; }
    finally {
      active = false; stop.disabled = true; lock(false);
      if (!failed) status.textContent = cancelled ? `中止しました（${completed} / 6件完了）。` : '6件の比較が完了しました。訳文を見比べて品質を評価してください。';
    }
  });
  return {
    update(locked: boolean) {
      start.disabled = locked || active || read().provider !== 'ollama' || !source.value.trim() || [...source.value].length > 10000;
      clear.disabled = locked || active;
    },
    clear: reset,
  };
}
