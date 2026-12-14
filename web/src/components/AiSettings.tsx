import { useEffect, useState, type ReactNode } from 'react';
import { api, type AiSettings, type Voice } from '../api';
import { aiState, useAi } from '../aiState';
import { Icon } from './Icon';
import { T } from '../i18n';

type Patch = Record<string, string | null>;

/** Schlüsselfeld: gespeichert = nur Status mit „Ersetzen“ und Löschen, sonst Eingabe */
function KeyField({ has, placeholder, help, onSave, onDelete, busy }: {
  has: boolean; placeholder: string; help: ReactNode; onSave: (v: string) => Promise<boolean>; onDelete: () => void; busy: boolean;
}) {
  const [v, setV] = useState('');
  const [edit, setEdit] = useState(false);
  if (has && !edit) return (
    <div className="key-saved">
      <span className="key-ok"><Icon name="check" size={16} />{T('Schlüssel gespeichert')}</span>
      <button className="btn small ghost" onClick={() => setEdit(true)}>{T('Ersetzen')}</button>
      <button className="icon-btn danger" title={T('Schlüssel löschen')} onClick={onDelete}><Icon name="trash" size={18} /></button>
    </div>
  );
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row">
        <input className="input" type="password" autoComplete="off" placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} />
        <button className="btn primary" disabled={!v || busy} onClick={async () => { if (await onSave(v.trim())) { setV(''); setEdit(false); } }}>{T('Speichern')}</button>
        {edit && <button className="btn ghost" onClick={() => { setEdit(false); setV(''); }}>{T('Abbrechen')}</button>}
      </div>
      <small className="muted">{help}</small>
    </div>
  );
}

const PROVIDERS: { id: AiSettings['provider']; name: string; sub: string; color: string; letter: string }[] = [
  { id: 'anthropic', name: 'Claude', sub: 'Anthropic', color: '#d97757', letter: 'C' },
  { id: 'openai', name: 'ChatGPT', sub: T('OpenAI oder kompatibel'), color: '#10a37f', letter: 'G' },
  { id: 'mistral', name: 'Mistral', sub: 'Mistral AI', color: '#fa520f', letter: 'M' },
  { id: 'openrouter', name: 'OpenRouter', sub: T('Viele Modelle'), color: '#6467f2', letter: 'R' },
];

/** OpenAI-kompatible Anbieter: welches Feld, wo man den Schlüssel bekommt */
const COMPAT = {
  openai: { key: 'openaiKey', model: 'openaiModel', ph: 'sk-…', url: 'https://platform.openai.com/api-keys', site: 'platform.openai.com', hint: T('anlegen. Ein ChatGPT-Abo reicht dafür nicht, die API wird getrennt nach Nutzung abgerechnet.'), example: 'gpt-5-mini' },
  mistral: { key: 'mistralKey', model: 'mistralModel', ph: T('Mistral-Schlüssel'), url: 'https://console.mistral.ai/api-keys', site: 'console.mistral.ai', hint: T('anlegen. Abrechnung nach Nutzung, es gibt auch einen kostenlosen Testzugang.'), example: 'mistral-medium-latest' },
  openrouter: { key: 'openrouterKey', model: 'openrouterModel', ph: 'sk-or-…', url: 'https://openrouter.ai/settings/keys', site: 'openrouter.ai', hint: T('anlegen. Ein Schlüssel für viele Modelle (Claude, GPT, Mistral, Llama …), Guthaben wird vorab aufgeladen.'), example: 'openrouter/auto' },
} as const;

/** Einstellungen → KI-Assistent */
export function AiSettingsSection() {
  const ai = useAi();
  const [voices, setVoices] = useState<Voice[] | null>(null);
  const [gptModels, setGptModels] = useState<string[] | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [adv, setAdv] = useState(false);
  const [base, setBase] = useState<string | null>(null);
  const [searchAll, setSearchAll] = useState<boolean | null>(null);

  const save = async (patch: Patch, ok = T('Gespeichert.')) => {
    setBusy(true); setMsg('');
    try { aiState.set(await api.ai.save(patch)); setMsg(ok); return true; }
    catch (e: any) { setMsg(e.message); return false; }
    finally { setBusy(false); }
  };
  const loadVoices = async () => { try { setVoices(await api.ai.voices()); } catch (e: any) { setVoices([]); setMsg(e.message); } };
  const loadGpt = async () => { try { setGptModels(await api.ai.openaiModels()); } catch (e: any) { setGptModels([]); setMsg(e.message); } };
  useEffect(() => { if (ai?.hasElevenKey && !voices) loadVoices(); }, [ai?.hasElevenKey]);
  const hasCompatKey = ai?.provider === 'openai' ? !!(ai.hasOpenaiKey || ai.openaiBase) : ai?.provider === 'mistral' ? !!ai.hasMistralKey : ai?.provider === 'openrouter' ? !!ai.hasOpenrouterKey : false;
  useEffect(() => { setGptModels(null); if (hasCompatKey) loadGpt(); }, [ai?.provider, hasCompatKey, ai?.openaiBase]);
  useEffect(() => { api.aiSearchScope().then((r) => setSearchAll(r.all)).catch(() => {}); }, []);
  useEffect(() => { if (ai && base === null) { setBase(ai.openaiBase); setAdv(!!ai.openaiBase); } }, [ai]);

  if (!ai) return <p className="muted">{T('Lade …')}</p>;
  const prov = PROVIDERS.find((p) => p.id === ai.provider)!;
  const cp = ai.provider === 'anthropic' ? null : COMPAT[ai.provider];
  const cpModel = ai.provider === 'mistral' ? ai.mistralModel ?? '' : ai.provider === 'openrouter' ? ai.openrouterModel ?? '' : ai.openaiModel;
  const cpHasKey = ai.provider === 'mistral' ? !!ai.hasMistralKey : ai.provider === 'openrouter' ? !!ai.hasOpenrouterKey : ai.hasOpenaiKey;
  const modelName = cp ? cpModel : ai.models.find((m) => m.id === ai.model)?.label.replace(/ \(.*/, '') ?? ai.model;
  const pickVoice = (id: string) => {
    const v = voices?.find((x) => x.id === id);
    save({ voiceId: id, voiceName: v?.name ?? '' }, v ? T('Stimme „{0}“ gewählt.', v.name) : T('Stimme entfernt.'));
  };
  const curVoice = voices?.find((v) => v.id === ai.voiceId);
  const gptList = gptModels && cpModel && !gptModels.includes(cpModel) ? [cpModel, ...gptModels] : gptModels;

  return (<>
    <div className="ios-card ai-status">
      <span className={`sync-dot${ai.features.text ? ' ok' : ''}`}><Icon name="sparkle" size={18} /></span>
      <span className="sync-text">
        <b>{ai.features.text ? T('{0} ist bereit', prov.name) : T('KI ist noch nicht eingerichtet')}</b>
        <small>{ai.features.text ? modelName : T('Wähle unten einen Anbieter und trage einen Schlüssel ein.')}</small>
      </span>
    </div>
    <p className="ios-foot" style={{ marginTop: -18 }}>{T('Die KI ist freiwillig. Ein Chat wird nur übertragen, wenn du die KI dort erlaubt hast. Schlüssel liegen verschlüsselt in deinem Tresor.')}</p>
    {msg && <p className="ai-msg" role="status">{msg}</p>}

    <p className="ios-caption">{T('Texte · Zusammenfassen, Vorschläge, Übersetzen, Autobot')}</p>
    <div className="ios-card pad">
      <div className="seg">
        {PROVIDERS.map((p) => (
          <button key={p.id} className={ai.provider === p.id ? 'on' : ''} onClick={() => ai.provider !== p.id && save({ provider: p.id }, T('{0} ist jetzt aktiv.', p.name))}>
            <span className="row" style={{ gap: 8, justifyContent: 'center' }}><span className="ios-icon sm" style={{ background: p.color }}><b>{p.letter}</b></span>{p.name}</span>
            <small>{p.sub}</small>
          </button>
        ))}
      </div>

      {ai.provider === 'anthropic' ? (<>
        <KeyField has={ai.hasAnthropicKey} placeholder="sk-ant-…" busy={busy}
          help={<>{T('Unter')}{' '}<a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">{T('console.anthropic.com')}</a> {T('anlegen. Abrechnung nach Nutzung, eine Zusammenfassung kostet meist unter einem Cent.')}</>}
          onSave={(v) => save({ anthropicKey: v }, T('Claude-Schlüssel gespeichert.'))} onDelete={() => save({ anthropicKey: null }, T('Claude-Schlüssel gelöscht.'))} />
        <label className="field"><span>{T('Modell')}</span>
          <select className="input" value={ai.model} onChange={(e) => save({ model: e.target.value })}>
            {ai.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </label>
      </>) : cp && (<>
        <KeyField key={ai.provider} has={cpHasKey} placeholder={ai.provider === 'openai' && ai.openaiBase ? T('Schlüssel (falls nötig)') : cp.ph} busy={busy}
          help={<>{T('Unter')}{' '}<a href={cp.url} target="_blank" rel="noreferrer">{cp.site}</a> {cp.hint}</>}
          onSave={(v) => save({ [cp.key]: v }, T('{0}-Schlüssel gespeichert.', prov.name))} onDelete={() => save({ [cp.key]: null }, T('{0}-Schlüssel gelöscht.', prov.name))} />
        {hasCompatKey && (
          <label className="field"><span>{T('Modell')}</span>
            {gptList?.length ? (
              <select className="input" value={cpModel} onChange={(e) => save({ [cp.model]: e.target.value })}>
                {gptList.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            ) : (
              <input key={ai.provider} className="input" defaultValue={cpModel} placeholder={gptModels ? T('z. B. {0}', cp.example) : T('Lade Modelle …')}
                onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== cpModel && save({ [cp.model]: e.target.value.trim() })} />
            )}
          </label>
        )}
        {ai.provider === 'openai' && <button className="link-btn" style={{ justifySelf: 'start', textAlign: 'left' }} onClick={() => setAdv(!adv)}>{adv ? T('Eigenen Dienst ausblenden') : T('Eigener Dienst (Ollama, LM Studio …)')}</button>}
        {ai.provider === 'openai' && adv && (
          <div className="stack" style={{ gap: 6 }}>
            <div className="row">
              <input className="input" value={base ?? ''} onChange={(e) => setBase(e.target.value)} placeholder="http://192.168.1.10:11434/v1" inputMode="url" autoCapitalize="off" />
              <button className="btn" disabled={busy || (base ?? '') === ai.openaiBase} onClick={() => save({ openaiBase: base ?? '' }, base ? T('Adresse gespeichert.') : T('Wieder api.openai.com.'))}>{T('Speichern')}</button>
            </div>
            <small className="muted">{T('Leer lassen für OpenAI. Jeder Dienst mit OpenAI-kompatibler Schnittstelle (…/v1/chat/completions) geht, auch lokal ohne Schlüssel. Kleine lokale Modelle liefern schwächere Ergebnisse.')}</small>
          </div>
        )}
      </>)}
    </div>

    <p className="ios-caption">{T('Sprache · ElevenLabs')}</p>
    <div className="ios-card pad">
      <small className="muted">{T('Sprachnachrichten in Text umwandeln, Diktieren und Antworten in deiner eigenen Stimme.')}</small>
      <KeyField has={ai.hasElevenKey} placeholder={T('ElevenLabs-API-Schlüssel')} busy={busy}
        help={<>{T('Unter')}{' '}<a href="https://elevenlabs.io/app/settings/api-keys" target="_blank" rel="noreferrer">{T('elevenlabs.io')}</a> {T('anlegen, mit Rechten für Sprache-zu-Text, Text-zu-Sprache und Stimmen lesen. Deine Stimme legst du dort unter „Voices“ an.')}</>}
        onSave={async (v) => { const ok = await save({ elevenKey: v }, T('ElevenLabs-Schlüssel gespeichert.')); if (ok) { setVoices(null); loadVoices(); } return ok; }}
        onDelete={() => { setVoices(null); save({ elevenKey: null, voiceId: null, voiceName: null }, T('ElevenLabs-Schlüssel gelöscht.')); }} />
      {ai.hasElevenKey && (
        <label className="field"><span>{T('Stimme für Sprachantworten')}</span>
          <span className="row">
            <select className="input" value={ai.voiceId} onChange={(e) => pickVoice(e.target.value)} disabled={!voices}>
              <option value="">{voices ? T('– Stimme wählen –') : T('Lade Stimmen …')}</option>
              {voices?.map((v) => <option key={v.id} value={v.id}>{v.name}{v.category === 'cloned' ? T(' (eigene)') : ''}</option>)}
              {ai.voiceId && voices && !curVoice && <option value={ai.voiceId}>{ai.voiceName || ai.voiceId}</option>}
            </select>
            {curVoice?.previewUrl && <button className="icon-btn" title={T('Probe hören')} onClick={() => new Audio(curVoice.previewUrl!).play().catch(() => {})}><Icon name="play" size={18} /></button>}
          </span>
        </label>
      )}
    </div>

    {ai.features.text && (<>
      <p className="ios-caption">{T('Im Chat')}</p>
      <div className="ios-card pad">
        <label className="toggle">
          <input type="checkbox" checked={ai.quickReplies} disabled={busy} onChange={(e) => save({ quickReplies: e.target.checked ? 'on' : 'off' }, e.target.checked ? T('Antwortvorschläge an.') : T('Antwortvorschläge aus.'))} />
          <span><b>{T('Antwortvorschläge')}</b><small>{T('Drei kurze Antworten über dem Eingabefeld, wenn eine neue Nachricht kommt (nur in Chats mit KI-Freigabe). Aus: keine Vorschläge und keine Anfrage an die KI.')}</small></span>
        </label>
        <label className="toggle">
          <input type="checkbox" checked={ai.catchUp !== false} disabled={busy} onChange={(e) => save({ catchUp: e.target.checked ? 'on' : 'off' }, e.target.checked ? T('„Was hab ich verpasst?“ an.') : T('„Was hab ich verpasst?“ aus.'))} />
          <span><b>{T('Was hab ich verpasst?')}</b><small>{T('Bei vielen neuen Nachrichten oben im Chat ein Knopf, der sie in ein bis drei Sätzen zusammenfasst. Die KI läuft erst beim Antippen.')}</small></span>
        </label>
      </div>
    </>)}

    {ai.features.text && searchAll !== null && (<>
      <p className="ios-caption">{T('Datenschutz')}</p>
      <div className="ios-card pad">
        <label className="toggle">
          <input type="checkbox" checked={searchAll} onChange={async (e) => { const v = e.target.checked; setSearchAll(v); await api.setAiSearchScope(v).catch(() => setSearchAll(!v)); }} />
          <span><b>{T('KI-Suche in allen Chats')}</b><small>{T('Aus: Die KI durchsucht nur Chats, in denen du sie erlaubt hast. An: alle Chats. Übertragen werden nur die Nachrichten, die zu deiner Frage passen.')}</small></span>
        </label>
      </div>
    </>)}
  </>);
}
