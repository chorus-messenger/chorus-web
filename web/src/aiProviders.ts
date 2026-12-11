import type { AiProvider, AiSettings } from './api';
import { T } from './i18n';

/** Metadaten der Text-Dienste für die KI-Einstellungen */
export interface ProviderMeta {
  id: AiProvider; name: string; sub: string; color: string; letter: string;
  keyPlaceholder: string; keyHost: string; keyUrl: string; keyHelp: string;
  /** Feldnamen im Patch für PUT /api/ai/settings */
  keyField: 'anthropicKey' | 'openaiKey' | 'openrouterKey' | 'mistralKey';
  modelField: 'model' | 'openaiModel' | 'openrouterModel' | 'mistralModel';
}

export const AI_PROVIDER_IDS: AiProvider[] = ['anthropic', 'openai', 'openrouter', 'mistral'];

export function providerMeta(id: AiProvider): ProviderMeta {
  switch (id) {
    case 'anthropic': return { id, name: 'Claude', sub: 'Anthropic', color: '#d97757', letter: 'C', keyPlaceholder: 'sk-ant-…',
      keyHost: 'console.anthropic.com', keyUrl: 'https://console.anthropic.com/settings/keys',
      keyHelp: T('anlegen. Abrechnung nach Nutzung, eine Zusammenfassung kostet meist unter einem Cent.'), keyField: 'anthropicKey', modelField: 'model' };
    case 'openai': return { id, name: 'ChatGPT', sub: T('OpenAI oder kompatibel'), color: '#10a37f', letter: 'G', keyPlaceholder: 'sk-…',
      keyHost: 'platform.openai.com', keyUrl: 'https://platform.openai.com/api-keys',
      keyHelp: T('anlegen. Ein ChatGPT-Abo reicht dafür nicht, die API wird getrennt nach Nutzung abgerechnet.'), keyField: 'openaiKey', modelField: 'openaiModel' };
    case 'openrouter': return { id, name: 'OpenRouter', sub: T('Viele Modelle, ein Schlüssel'), color: '#6467f2', letter: 'O', keyPlaceholder: 'sk-or-…',
      keyHost: 'openrouter.ai', keyUrl: 'https://openrouter.ai/settings/keys',
      keyHelp: T('anlegen. Ein Konto, viele Modelle verschiedener Hersteller, Abrechnung nach Nutzung.'), keyField: 'openrouterKey', modelField: 'openrouterModel' };
    case 'mistral': return { id, name: 'Mistral', sub: T('Mistral AI, Europa'), color: '#fa520f', letter: 'M', keyPlaceholder: T('Mistral-API-Schlüssel'),
      keyHost: 'console.mistral.ai', keyUrl: 'https://console.mistral.ai/api-keys',
      keyHelp: T('anlegen. Abrechnung nach Nutzung.'), keyField: 'mistralKey', modelField: 'mistralModel' };
  }
}

/** Ist der Dienst eingerichtet (Schlüssel da; bei ChatGPT genügt auch eine eigene Adresse)? */
export function providerReady(ai: AiSettings, id: AiProvider): boolean {
  switch (id) {
    case 'anthropic': return ai.hasAnthropicKey;
    case 'openai': return ai.hasOpenaiKey || !!ai.openaiBase;
    case 'openrouter': return ai.hasOpenrouterKey;
    case 'mistral': return ai.hasMistralKey;
  }
}

/** Ist ein Schlüssel gespeichert? */
export function providerHasKey(ai: AiSettings, id: AiProvider): boolean {
  switch (id) {
    case 'anthropic': return ai.hasAnthropicKey;
    case 'openai': return ai.hasOpenaiKey;
    case 'openrouter': return ai.hasOpenrouterKey;
    case 'mistral': return ai.hasMistralKey;
  }
}

/** Gespeicherte Modell-ID des Dienstes (für Claude die ID, sonst der Name) */
export function providerCurrentModel(ai: AiSettings, id: AiProvider): string {
  switch (id) {
    case 'anthropic': return ai.model;
    case 'openai': return ai.openaiModel;
    case 'openrouter': return ai.openrouterModel;
    case 'mistral': return ai.mistralModel;
  }
}

/** Gewähltes Modell des Dienstes, lesbar */
export function providerModel(ai: AiSettings, id: AiProvider): string {
  switch (id) {
    case 'anthropic': return ai.models.find((m) => m.id === ai.model)?.label.replace(/ \(.*/, '') ?? ai.model;
    case 'openai': return ai.openaiModel;
    case 'openrouter': return ai.openrouterModel;
    case 'mistral': return ai.mistralModel;
  }
}

/** Dienstnamen, wie der Server sie in Fehlermeldungen nennt (ChatGPT heißt dort OpenAI); Claude hat eigene Meldungen */
export const AI_SERVICE_LABELS: string[] = ['OpenAI', ...AI_PROVIDER_IDS.filter((id) => id !== 'anthropic' && id !== 'openai').map((id) => providerMeta(id).name)];
