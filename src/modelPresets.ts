// Ollama tags and download sizes verified against the official library, 2026-10-30.
// Keep quantization explicit so a changing default tag does not select a larger model.
export const modelPresets = [
  { id: 'qwen3:4b-q4_K_M', label: '軽量PC向け · Qwen3 4B · Q4_K_M · 約2.6 GB' },
  { id: 'qwen3:8b-q4_K_M', label: '標準PC向け · Qwen3 8B · Q4_K_M · 約5.2 GB' },
] as const;

export function presetSelect(id: string, label: string): string {
  return `<select id="${id}" aria-label="${label}" class="preset-select">
    <option value="">推奨モデルから入力</option>
    ${modelPresets.map(preset => `<option value="${preset.id}">${preset.label}</option>`).join('')}
  </select>`;
}
