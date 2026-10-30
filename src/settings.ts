export type Provider = 'ollama' | 'openai_compatible';
export type Target = 'english' | 'chinese' | 'korean';
export interface Settings {
  provider: Provider;
  baseUrl: string;
  model: string;
  timeoutSeconds: number;
}

export const defaults: Record<Provider, string> = {
  ollama: 'http://127.0.0.1:11434',
  openai_compatible: 'http://127.0.0.1:1234/v1',
};
const storageKey = 'kotoba.settings.v1';

export function loadSettings(): Settings {
  const fallback: Settings = { provider: 'ollama', baseUrl: defaults.ollama, model: '', timeoutSeconds: 180 };
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (!saved || typeof saved !== 'object') return fallback;
    const s = saved as Partial<Settings>;
    if (s.provider !== 'ollama' && s.provider !== 'openai_compatible') return fallback;
    return {
      provider: s.provider,
      baseUrl: typeof s.baseUrl === 'string' ? s.baseUrl : defaults[s.provider],
      model: typeof s.model === 'string' ? s.model : '',
      timeoutSeconds: typeof s.timeoutSeconds === 'number' && Number.isInteger(s.timeoutSeconds) && s.timeoutSeconds >= 10 && s.timeoutSeconds <= 600 ? s.timeoutSeconds : 180,
    };
  } catch { return fallback; }
}

export function saveSettings(settings: Settings): void {
  // Persist only connection settings, even if a caller passes extra runtime fields.
  const { provider, baseUrl, model, timeoutSeconds } = settings;
  localStorage.setItem(storageKey, JSON.stringify({ provider, baseUrl, model, timeoutSeconds }));
}
