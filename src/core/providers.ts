export type ProviderKind =
  | 'google'
  | 'anthropic'
  | 'openai'
  | 'openrouter'
  | 'xai'
  | 'custom';

export interface ProviderPreset {
  kind: ProviderKind;
  name: string;
  icon: string;
  iconColor: string;
  description: string;
  baseUrl: string;
  envVars: string[];
  requiresApiKey: boolean;
}

export const BUILTIN_PROVIDERS: readonly ProviderPreset[] = [
  {
    kind: 'google',
    name: 'Google AI (Gemini)',
    icon: '✦',
    iconColor: '#60A5FA',
    description: 'Gemini models via generativelanguage.googleapis.com',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    requiresApiKey: true,
  },
  {
    kind: 'anthropic',
    name: 'Anthropic',
    icon: '✻',
    iconColor: '#D97757',
    description: 'Claude models via api.anthropic.com',
    baseUrl: 'https://api.anthropic.com/v1',
    envVars: ['ANTHROPIC_API_KEY'],
    requiresApiKey: true,
  },
  {
    kind: 'openai',
    name: 'OpenAI',
    icon: '❂',
    iconColor: '#10A37F',
    description: 'GPT & o-series models via api.openai.com',
    baseUrl: 'https://api.openai.com/v1',
    envVars: ['OPENAI_API_KEY'],
    requiresApiKey: true,
  },
  {
    kind: 'openrouter',
    name: 'OpenRouter',
    icon: '⇄',
    iconColor: '#A78BFA',
    description: 'Multi-provider gateway via openrouter.ai',
    baseUrl: 'https://openrouter.ai/api/v1',
    envVars: ['OPENROUTER_API_KEY'],
    requiresApiKey: true,
  },
  {
    kind: 'xai',
    name: 'xAI (Grok)',
    icon: '⊘',
    iconColor: '#F8FAFC',
    description: 'Grok models via api.x.ai',
    baseUrl: 'https://api.x.ai/v1',
    envVars: ['XAI_API_KEY'],
    requiresApiKey: true,
  },
  {
    kind: 'custom',
    name: 'Custom (OpenAI-compatible)',
    icon: '⬡',
    iconColor: '#7DD3FC',
    description: 'Any OpenAI-compatible URL (Groq, Ollama, LM Studio, vLLM, etc.)',
    baseUrl: '',
    envVars: [],
    requiresApiKey: false,
  },
] as const;

export function getProviderPreset(kind: ProviderKind): ProviderPreset {
  return BUILTIN_PROVIDERS.find((p) => p.kind === kind) ?? BUILTIN_PROVIDERS[BUILTIN_PROVIDERS.length - 1];
}

/** Return the official-style emblem glyph and hex color for a provider kind. */
export function getProviderEmblem(kind: ProviderKind): { icon: string; color: string } {
  const preset = getProviderPreset(kind);
  return { icon: preset.icon, color: preset.iconColor };
}

/** Check environment variables for a matching API key for a built-in provider. */
export function detectEnvApiKey(
  kind: ProviderKind,
): { key: string; envName: string } | null {
  const preset = getProviderPreset(kind);
  for (const envName of preset.envVars) {
    const val = process.env[envName]?.trim();
    if (val) {
      return { key: val, envName };
    }
  }
  return null;
}

function extractHostTag(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return parsed.host || 'endpoint';
  } catch {
    return baseUrl.replace(/^https?:\/\//i, '').split('/')[0] || 'endpoint';
  }
}

/** Derive a stable config ID for a custom OpenAI-compatible endpoint URL. */
export function makeCustomProviderId(baseUrl: string): string {
  const hostTag = extractHostTag(baseUrl).toLowerCase().replace(/[^a-z0-9.:_-]+/g, '-');
  return `custom:${hostTag}`;
}

/** Derive a readable display name for a custom OpenAI-compatible endpoint URL. */
export function makeCustomProviderName(baseUrl: string): string {
  const hostTag = extractHostTag(baseUrl);
  return `Custom (${hostTag})`;
}
