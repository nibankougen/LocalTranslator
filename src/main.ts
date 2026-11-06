import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { defaults, loadSettings, saveSettings, type Provider, type Settings, type Target } from './settings';
import './style.css';
import { modelPresets, presetSelect } from './modelPresets';
import { setupComparison } from './comparison';

document.querySelector<HTMLDivElement>('#app')!.innerHTML = `
  <header class="header">
    <a class="brand" href="#" aria-label="Kotoba ホーム"><span class="brand-icon">こ</span><span>Kotoba<span class="brand-caption">LOCAL TRANSLATOR</span></span></a>
    <span class="privacy"><span class="dot"></span>ローカルで翻訳</span>
  </header>
  <main>
    <section class="workspace" aria-label="翻訳ワークスペース">
      <div class="language-bar"><span class="source-language"><span class="language-symbol">あ</span>日本語<span class="muted">原文</span></span><span class="direction" aria-hidden="true">→</span><div class="target-picker" role="group" aria-label="翻訳先言語"><button type="button" data-target="english" aria-pressed="true" class="selected">英語</button><button type="button" data-target="chinese" aria-pressed="false">中国語<span>簡体字</span></button><button type="button" data-target="korean" aria-pressed="false">韓国語</button></div></div>
      <div class="editors">
        <div class="editor source"><div class="editor-heading"><label for="source">原文を入力</label><button id="clear" class="text-button" type="button">クリア</button></div><textarea id="source" spellcheck="false" placeholder="日本語を入力" aria-describedby="count"></textarea><div class="editor-footer"><span id="count">0 / 10,000文字</span><span>Ctrl + Enter で翻訳</span></div></div>
        <div class="editor result"><div class="editor-heading"><label for="result" id="result-label">英語の翻訳</label><button id="copy" class="text-button" type="button" disabled>コピー</button></div><textarea id="result" readonly placeholder="翻訳結果" aria-labelledby="result-label"></textarea><div class="editor-footer"><span id="result-meta"></span><span class="result-stats"><span id="translation-duration" role="status" title="モデルの読み込みと通信の待機時間を含みます"></span><span id="result-count"></span></span></div></div>
      </div>
      <div class="action-bar"><span id="active-model" class="model-summary">モデルを設定してください</span><button id="translate" class="primary" type="button" disabled>翻訳する <span aria-hidden="true">↗</span></button></div>
    </section>
    <p id="status" class="status" role="status" aria-live="polite"></p>
    <details class="settings" open><summary><span><span class="settings-icon" aria-hidden="true">⚙</span> 接続とモデルの設定</span></summary><div class="settings-content"><form id="settings-form"><div class="settings-grid"><label>接続方式<select id="provider"><option value="ollama">Ollama</option><option value="openai_compatible">OpenAI互換（LM Studioなど）</option></select></label><label>接続先URL<input id="base-url" type="url" required spellcheck="false" /></label><div class="model-field"><label for="model">モデル名</label>${presetSelect('use-preset', '利用する推奨モデル')}<input id="model" list="models" placeholder="モデル名を選択・入力" spellcheck="false" /><datalist id="models"></datalist></div><label>応答の待機時間（秒）<input id="timeout" type="number" min="10" max="600" step="1" required /></label></div><div class="settings-footer"><span id="connection-status" role="status"></span><div class="settings-actions"><button id="refresh" type="button" class="secondary">接続確認・モデル一覧</button><button class="secondary save" type="submit">設定を保存</button></div></div></form></div></details>
    <section id="model-manager" class="model-manager" aria-label="モデル管理">
      <div class="manager-heading"><h2>モデル管理 <span>Ollama</span></h2><button id="start-server" class="secondary" type="button">サーバー起動</button></div>
      <div class="download-row"><label for="download-name">ダウンロードするモデル</label>${presetSelect('download-preset', 'ダウンロードする推奨モデル')}<div class="download-controls"><input id="download-name" placeholder="例: qwen3:4b" spellcheck="false" /><button id="download" class="secondary save" type="button">ダウンロード</button><button id="cancel-download" class="secondary" type="button" hidden>中止</button></div></div>
      <div id="download-progress" hidden><progress id="pull-progress" max="100" aria-label="モデルのダウンロード進捗"></progress><span id="pull-detail" role="status"></span></div>
      <div class="model-actions"><span id="running-models">実行状態: 未確認</span><div><button id="load-model" class="secondary" type="button">選択モデルを読み込む</button><button id="unload-model" class="secondary" type="button">メモリーから解放</button></div></div>
      <p id="model-status" class="status" role="status"></p>
    </section>
    <section id="comparison-host"></section>
  </main>`;

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}
const source = element<HTMLTextAreaElement>('source');
const result = element<HTMLTextAreaElement>('result');
const translateButton = element<HTMLButtonElement>('translate');
const copyButton = element<HTMLButtonElement>('copy');
const provider = element<HTMLSelectElement>('provider');
const baseUrl = element<HTMLInputElement>('base-url');
const model = element<HTMLInputElement>('model');
const timeout = element<HTMLInputElement>('timeout');
const refresh = element<HTMLButtonElement>('refresh');
const form = element<HTMLFormElement>('settings-form');
const connection = element<HTMLSpanElement>('connection-status');
const targetNames: Record<Target, string> = { english: '英語', chinese: '中国語（簡体字）', korean: '韓国語' };
let target: Target = 'english';
let busy = false;
let managing = false;
let fetching = false;
let modelRequest = 0;
let settingsRevision = 0;
let translatedSource = '';
let translatedTarget: Target | null = null;

function readSettings(): Settings {
  return { provider: provider.value as Provider, baseUrl: baseUrl.value.trim(), model: model.value.trim(), timeoutSeconds: Number(timeout.value) };
}
function notify(message: string, error = false) {
  const status = element('status');
  status.textContent = message;
  status.classList.toggle('error', error);
}
function update() {
  const count = [...source.value].length;
  element('count').textContent = `${count.toLocaleString()} / 10,000文字`;
  element('count').classList.toggle('error', count > 10000);
  translateButton.disabled = busy || managing || fetching || !source.value.trim() || count > 10000 || !model.value.trim();
  element('active-model').textContent = model.value.trim() ? `${provider.value === 'ollama' ? 'Ollama' : 'OpenAI互換'} · ${model.value.trim()}` : 'モデル未選択';
  updateModelControls();
  comparison.update(busy || managing || fetching);
  if (result.value && (translatedSource !== source.value || translatedTarget !== target)) {
    element('result-meta').textContent = '原文または言語が変更されています。再翻訳してください。';
  }
}
function invalidateConnection() {
  settingsRevision++;
  element('running-models').textContent = '実行状態: 未確認';
  modelRequest++;
  fetching = false;
  refresh.disabled = false;
  refresh.textContent = '接続確認・モデル一覧';
  connection.textContent = '設定が変更されました。接続を確認してください。';
  element<HTMLDataListElement>('models').replaceChildren();
  update();
}
const initial = loadSettings();
provider.value = initial.provider;
baseUrl.value = initial.baseUrl;
model.value = initial.model;
timeout.value = String(initial.timeoutSeconds);
provider.addEventListener('change', () => {
  baseUrl.value = defaults[provider.value as Provider];
  model.value = '';
  invalidateConnection();
});
baseUrl.addEventListener('input', invalidateConnection);
model.addEventListener('input', () => { settingsRevision++; update(); });
timeout.addEventListener('input', () => { settingsRevision++; });
source.addEventListener('input', update);
element('clear').addEventListener('click', () => {
  comparison.clear();
  source.value = '';
  result.value = '';
  translatedSource = '';
  translatedTarget = null;
  copyButton.disabled = true;
  element('result-meta').textContent = '';
  element('result-count').textContent = '';
  element('translation-duration').textContent = '';
  notify('');
  update();
  source.focus();
});
document.querySelectorAll<HTMLButtonElement>('[data-target]').forEach(button => {
  button.addEventListener('click', () => {
    target = button.dataset.target as Target;
    document.querySelectorAll<HTMLButtonElement>('[data-target]').forEach(item => {
      const selected = item === button;
      item.setAttribute('aria-pressed', String(selected));
      item.classList.toggle('selected', selected);
    });
    if (!result.value) element('result-label').textContent = `${targetNames[target]}の翻訳`;
    update();
  });
});
form.addEventListener('submit', event => {
  event.preventDefault();
  try { saveSettings(readSettings()); notify('接続設定を保存しました。'); }
  catch { notify('設定を保存できませんでした。今回の起動中はこの設定を使用できます。', true); }
  update();
});
async function refreshModels() {
  if (!form.reportValidity()) return;
  if (!isTauri()) { notify('接続確認はデスクトップアプリで利用できます。pnpm tauri dev で起動してください。', true); return; }
  const request = ++modelRequest;
  fetching = true;
  refresh.disabled = true;
  refresh.textContent = '接続中…';
  connection.textContent = 'ローカルサーバーに接続しています…';
  update();
  try {
    const names = await invoke<string[]>('list_models', { settings: readSettings() });
    if (request !== modelRequest) return;
    element<HTMLDataListElement>('models').replaceChildren(...names.map(name => {
      const option = document.createElement('option'); option.value = name; return option;
    }));
    if (!model.value && names.length) model.value = names[0];
    if (provider.value === 'ollama') await refreshRunning();
    connection.textContent = names.length ? `接続できました · ${names.length}個のモデル` : '接続済み · モデルなし';
    update();
  } catch (error) {
    if (request === modelRequest) connection.textContent = String(error);
  } finally {
    if (request === modelRequest) { fetching = false; refresh.textContent = '接続確認・モデル一覧'; update(); }
  }
}
refresh.addEventListener('click', () => { void refreshModels(); });

async function translate() {
  if (translateButton.disabled || !form.reportValidity()) return;
  if (!isTauri()) { notify('翻訳はデスクトップアプリで利用できます。pnpm tauri dev で起動してください。', true); return; }
  const input = source.value;
  const language = target;
  const settings = readSettings();
  const revision = settingsRevision;
  busy = true;
  translateButton.textContent = '翻訳しています…';
  source.readOnly = true;
  element<HTMLButtonElement>('clear').disabled = true;
  document.querySelectorAll<HTMLButtonElement>('[data-target]').forEach(button => { button.disabled = true; });
  result.value = '';
  copyButton.disabled = true;
  element('result-label').textContent = `${targetNames[language]}の翻訳`;
  element('result-meta').textContent = '翻訳中…';
  element('result-count').textContent = '';
  element('translation-duration').textContent = '';
  result.setAttribute('aria-busy', 'true');
  notify('翻訳中です。初回はモデルの読み込みに時間がかかることがあります。');
  update();
  const start = performance.now();
  try {
    const output = await invoke<string>('translate', { settings, text: input, target: language });
    const elapsedSeconds = (performance.now() - start) / 1000;
    result.value = output;
    translatedSource = input;
    translatedTarget = language;
    copyButton.disabled = false;
    element('result-meta').textContent = settings.model;
    element('translation-duration').textContent = `翻訳時間: ${elapsedSeconds.toFixed(1)}秒`;
    element('result-count').textContent = `${[...output].length.toLocaleString()}文字`;
    if (settings.provider === 'ollama') void refreshRunning();
    notify(revision === settingsRevision ? '翻訳が完了しました。' : '翻訳が完了しました。変更したモデル設定は次回の翻訳から適用されます。');
  } catch (error) {
    element('result-meta').textContent = '翻訳できませんでした';
    notify(String(error), true);
  } finally {
    busy = false;
    source.readOnly = false;
    element<HTMLButtonElement>('clear').disabled = false;
    document.querySelectorAll<HTMLButtonElement>('[data-target]').forEach(button => { button.disabled = false; });
    result.setAttribute('aria-busy', 'false');
    translateButton.innerHTML = '翻訳する <span aria-hidden="true">↗</span>';
    update();
  }
}
translateButton.addEventListener('click', () => { void translate(); });
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
    event.preventDefault(); void translate();
  }
});
copyButton.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(result.value); notify('翻訳結果をコピーしました。'); }
  catch { result.focus(); result.select(); notify('コピーできませんでした。選択された翻訳結果を Ctrl + C でコピーしてください。', true); }
});
function updateModelControls() {
  const locked = busy || managing || fetching;
  element('model-manager').hidden = provider.value !== 'ollama';
  element('use-preset').hidden = provider.value !== 'ollama';
  for (const [id, inputId] of [['use-preset', 'model'], ['download-preset', 'download-name']]) {
    const select = element<HTMLSelectElement>(id);
    const value = element<HTMLInputElement>(inputId).value.trim();
    select.disabled = locked;
    select.value = modelPresets.some(preset => preset.id === value) ? value : '';
  }
  [provider, baseUrl, model, timeout].forEach(input => { input.disabled = locked; });
  form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled = locked;
  refresh.disabled = locked || fetching;
  element<HTMLButtonElement>('start-server').disabled = locked || fetching;
  element<HTMLInputElement>('download-name').disabled = locked;
  element<HTMLButtonElement>('download').disabled = locked || fetching || !element<HTMLInputElement>('download-name').value.trim();
  for (const id of ['load-model', 'unload-model']) {
    element<HTMLButtonElement>(id).disabled = locked || fetching || !model.value.trim();
  }
}

async function refreshRunning() {
  const revision = settingsRevision;
  try {
    const names = await invoke<string[]>('running_models', { settings: readSettings() });
    if (revision === settingsRevision) element('running-models').textContent = names.length ? `実行中: ${names.join(', ')}` : '実行中のモデルなし';
  } catch {
    if (revision === settingsRevision) element('running-models').textContent = '実行状態: 取得できませんでした';
  }
}

async function manage(message: string, action: () => Promise<void>) {
  if (busy || managing || fetching || !form.reportValidity()) return;
  const status = element('model-status');
  if (!isTauri()) { status.textContent = 'デスクトップ版で利用できます。'; return; }
  managing = true;
  status.classList.remove('error');
  status.textContent = message;
  update();
  try { await action(); }
  catch (error) { status.textContent = String(error); status.classList.add('error'); }
  finally { managing = false; update(); }
}

element('start-server').addEventListener('click', () => {
  void manage('サーバーを起動中…', async () => {
    await invoke('start_ollama', { settings: readSettings() });
    element('model-status').textContent = 'サーバー起動済み';
    await refreshModels();
  });
});
element('download-name').addEventListener('input', updateModelControls);
for (const [id, inputId] of [['use-preset', 'model'], ['download-preset', 'download-name']]) {
  element(id).addEventListener('change', () => {
    if (busy || managing || fetching || provider.value !== 'ollama') return;
    const selected = element<HTMLSelectElement>(id).value;
    if (!modelPresets.some(preset => preset.id === selected)) return;
    element<HTMLInputElement>(inputId).value = selected;
    if (inputId === 'model') {
      settingsRevision++;
      notify('モデル名を入力しました。未取得の場合はダウンロードしてください。');
    }
    update();
  });
}
element('download').addEventListener('click', () => {
  const name = element<HTMLInputElement>('download-name').value.trim();
  if (!name) return;
  void manage('ダウンロードを準備中…', async () => {
    const settings = { ...readSettings(), model: name };
    const cancel = element<HTMLButtonElement>('cancel-download');
    const progress = element<HTMLProgressElement>('pull-progress');
    element('download-progress').hidden = false;
    progress.removeAttribute('value');
    element('pull-detail').textContent = '';
    cancel.hidden = false;
    cancel.disabled = true;
    let active = true;
    const channel = new Channel<{ status: string; total?: number; completed?: number; digest?: string }>();
    channel.onmessage = event => {
      if (!active) return;
      cancel.disabled = false;
      const labels: Record<string, string> = { starting: '開始中', 'pulling manifest': 'モデル情報を取得中', 'verifying sha256 digest': 'ファイルを検証中', 'writing manifest': 'モデル情報を保存中', success: '完了' };
      let detail = labels[event.status] ?? event.status;
      if (event.total && event.completed != null) {
        const percent = Math.min(100, Math.floor(event.completed / event.total * 100));
        progress.value = percent;
        detail = `ファイル取得中 ${percent}% · ${(event.completed / 1024 ** 2).toFixed(0)} / ${(event.total / 1024 ** 2).toFixed(0)} MB`;
      } else { progress.removeAttribute('value'); }
      element('pull-detail').textContent = detail;
      element('model-status').textContent = `${name} をダウンロード中…`;
    };
    try {
      await invoke('start_ollama', { settings });
      await invoke('pull_model', { settings, progress: channel });
      active = false;
      model.value = name;
      settingsRevision++;
      progress.value = 100;
      element('pull-detail').textContent = 'ダウンロード完了';
      element('model-status').textContent = `${name} を選択しました。`;
      await refreshModels();
    } catch (error) {
      element('download-progress').hidden = true;
      throw error;
    } finally { active = false; cancel.hidden = true; }
  });
});
element('cancel-download').addEventListener('click', async () => {
  element<HTMLButtonElement>('cancel-download').disabled = true;
  try { await invoke('cancel_model_download'); }
  catch (error) { element('model-status').textContent = String(error); }
});
for (const [id, loaded] of [['load-model', true], ['unload-model', false]] as const) {
  element(id).addEventListener('click', () => {
    void manage(loaded ? 'モデルを読み込み中…' : 'モデルを解放中…', async () => {
      const settings = readSettings();
      if (loaded) await invoke('start_ollama', { settings });
      await invoke('set_model_loaded', { settings, loaded });
      element('model-status').textContent = loaded ? `${settings.model} 読み込み完了` : `${settings.model} 解放完了`;
      await refreshRunning();
    });
  });
}
const comparison = setupComparison(element('comparison-host'), readSettings, source, locked => {
  managing = locked;
  source.readOnly = locked;
  element<HTMLButtonElement>('clear').disabled = locked;
  document.querySelectorAll<HTMLButtonElement>('[data-target]').forEach(button => { button.disabled = locked; });
  update();
  if (!locked) void refreshRunning();
});
if (!isTauri()) notify('翻訳・モデル管理はデスクトップ版で利用できます。');
update();
