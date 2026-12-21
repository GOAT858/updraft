// Who is doing the work, for the bar, the overlays, Safari and the iPhone:
// "Claude", "ChatGPT", or the model you picked in OpenCode ("Gemini", "DeepSeek"...).
const BRANDS = [
  [/claude|anthropic/i, 'Claude'],
  [/gemini|gemma|google/i, 'Gemini'],
  [/gpt|openai|\bo[134]\b|codex/i, 'ChatGPT'],
  [/grok|xai/i, 'Grok'],
  [/deepseek/i, 'DeepSeek'],
  [/llama|meta/i, 'Llama'],
  [/qwen/i, 'Qwen'],
  [/mistral|codestral|pixtral/i, 'Mistral'],
  [/nemotron|nvidia/i, 'Nemotron'],
  [/kimi|moonshot/i, 'Kimi'],
  [/glm|zhipu/i, 'GLM'],
];

export function brandFor(id = '', name = '') {
  const model = String(id).split('/').slice(1).join('/') || String(id);
  for (const [re, brand] of BRANDS) if (re.test(model) || re.test(name)) return brand;
  const first = String(name || model).split(/[\s/:_-]+/).find(Boolean);
  return first ? first.charAt(0).toUpperCase() + first.slice(1) : 'AI';
}

const tidy = (id) => String(id).split('/').pop().replace(/[:~]/g, ' ').replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim()
  .replace(/\b\w/g, (c) => c.toUpperCase());

// { name: 'Gemini', model: 'Gemini 3 Flash Preview', engine: 'opencode' }
export function assistantInfo(settings = {}, models = []) {
  switch (settings.engine) {
    case 'codex':
      return { name: 'ChatGPT', model: 'ChatGPT (Codex)', engine: 'codex' };
    case 'opencode': {
      const id = settings.opencodeModel || '';
      if (!id) return { name: 'AI', model: 'OpenCode default model', engine: 'opencode' };
      const m = models.find((x) => x.id === id);
      return { name: brandFor(id, m?.name), model: m?.name || tidy(id), engine: 'opencode' };
    }
    case 'api': {
      const id = settings.model || 'claude-opus-5-5';
      const label = id.replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/-(\d+)$/, ' $1').replace(/\b\w/g, (c) => c.toUpperCase());
      return { name: 'Claude', model: `Claude ${label}`, engine: 'api' };
    }
    default: {
      const m = settings.ccModel && settings.ccModel !== 'default' ? settings.ccModel : '';
      return { name: 'Claude', model: m ? `Claude ${m.charAt(0).toUpperCase()}${m.slice(1)}` : 'Claude (your plan)', engine: 'subscription' };
    }
  }
}
