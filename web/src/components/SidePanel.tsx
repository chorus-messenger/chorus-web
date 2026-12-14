import { useEffect, useMemo, useState } from 'react';
import { api, attachmentUrl, type Chat, type Message, type Planned } from '../api';
import { NETWORKS, fileSize } from '../util';
import { T } from '../i18n';
import { Avatar } from './Rail';
import { Icon } from './Icon';
import { MediaThumb, previewOf } from './Message';
import { openLightbox } from './Lightbox';
import { openFile } from './FileViewer';
import { whenLabel } from './WhenPicker';
import { useAi } from '../aiState';

/** Text ins Eingabefeld des offenen Chats geben (ChatView hört darauf) */
export const injectText = (chatId: string, text: string, append = false) =>
  window.dispatchEvent(new CustomEvent('chorus:inject', { detail: { chatId, text, append } }));

const URL_RE = /https?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?]/g;

/**
 * Kontextspalte (G1/G8): alles zum offenen Chat auf einen Blick, ohne Blätter zu öffnen.
 * Person/Gruppe, KI (Kurzfassung, Antwortvorschläge), Anstehendes, Notiz, Medien, Links, Dateien, Gemerkt.
 */
export function SidePanel({ chat, linked, messages, planned, onChat, onGallery, onOpenMessage, onClose }: {
  chat: Chat; linked: Chat[]; messages?: Message[]; planned: Planned[];
  onChat: (c: Chat) => void; onGallery: () => void; onOpenMessage: (m: Message) => void; onClose: () => void;
}) {
  const ai = useAi();
  const ids = useMemo(() => new Set(linked.map((c) => c.id)), [linked]);
  const live = useMemo(() => (messages ?? []).filter((m) => !m.deleted), [messages]);
  const media = useMemo(() => live.flatMap((m) => m.attachments.map((a, i) => ({ m, a, i }))).filter((t) => ['image', 'video'].includes(t.a.kind) && !t.a.gif).slice(-9).reverse(), [live]);
  const files = useMemo(() => live.flatMap((m) => m.attachments.map((a, i) => ({ m, a, i }))).filter((t) => t.a.kind === 'file').slice(-5).reverse(), [live]);
  const links = useMemo(() => {
    const out: { url: string; m: Message }[] = []; const seen = new Set<string>();
    for (const m of [...live].reverse()) for (const u of m.text.match(URL_RE) ?? []) { if (!seen.has(u)) { seen.add(u); out.push({ url: u, m }); } if (out.length >= 5) return out; }
    return out;
  }, [live]);
  const starred = useMemo(() => live.filter((m) => m.starred).slice(-5).reverse(), [live]);
  const upcoming = useMemo(() => planned.filter((p) => ids.has(p.chatId)).sort((a, b) => a.at - b.at).slice(0, 5), [planned, ids]);

  // KI: Kurzfassung und Antwortvorschläge, je Chat neu
  const [summary, setSummary] = useState('');
  const [sugg, setSugg] = useState<string[]>([]);
  const [busy, setBusy] = useState<'' | 'sum' | 'sugg' | 'allow'>('');
  const [err, setErr] = useState('');
  useEffect(() => { setSummary(''); setSugg([]); setErr(''); }, [chat.id]);
  const run = async (k: typeof busy, fn: () => Promise<void>) => { setBusy(k); setErr(''); try { await fn(); } catch (e: any) { setErr(e?.message ?? T('Fehler')); } setBusy(''); };

  // Notiz zum Chat (gilt auf allen Geräten)
  const [note, setNote] = useState(chat.note ?? '');
  useEffect(() => setNote(chat.note ?? ''), [chat.id, chat.note]);
  const saveNote = () => { const v = note.trim() || null; if (v !== (chat.note ?? null)) api.patchChat(chat.id, { note: v }).then(onChat).catch(() => {}); };

  const sub = chat.kind === 'direct'
    ? [chat.info?.phone, chat.info?.username && '@' + chat.info.username].filter(Boolean).join(' · ')
    : chat.info?.members ? T('{0} Mitglieder', chat.info.members) : '';
  const about = chat.info?.about || chat.info?.description || '';
  const textAi = !!ai?.features.text && chat.network !== 'notes';

  return (
    <aside className="side-panel" aria-label={T('Infos zum Chat')}>
      <header className="side-head">
        <button className="icon-btn small side-x" onClick={onClose} title={T('Spalte ausblenden')} aria-label={T('Spalte ausblenden')}><Icon name="close" size={16} /></button>
        <Avatar name={chat.peer?.name ?? chat.title} src={chat.avatar} size={72} />
        <b className="side-title">{chat.alias || chat.title}</b>
        <span className="side-nets">{linked.map((c) => <span key={c.id}><span className="dot" style={{ background: NETWORKS[c.network].color }} />{NETWORKS[c.network].name}</span>)}</span>
        {sub && <small className="muted">{sub}</small>}
        {about && <p className="side-about">{about}</p>}
        <div className="side-acts">
          <button onClick={() => window.dispatchEvent(new CustomEvent('chorus:contact', { detail: chat.id }))}><Icon name="user" size={18} /><span>{chat.kind === 'direct' ? T('Profil') : T('Gruppe')}</span></button>
          <button onClick={() => api.patchChat(chat.id, { muted: !chat.muted }).then(onChat).catch(() => {})}><Icon name={chat.muted ? 'bell' : 'belloff'} size={18} /><span>{chat.muted ? T('Ton an') : T('Stumm')}</span></button>
          <button onClick={() => api.patchChat(chat.id, { pinned: !chat.pinned }).then(onChat).catch(() => {})}><Icon name="pin" size={18} /><span>{chat.pinned ? T('Lösen') : T('Anheften')}</span></button>
          <button onClick={onGallery}><Icon name="gallery" size={18} /><span>{T('Medien')}</span></button>
        </div>
      </header>

      {textAi && (
        <section className="side-sec">
          <h4><Icon name="sparkle" size={14} /> {T('KI')}</h4>
          {!chat.aiEnabled ? <>
            <p className="muted small">{T('Für Kurzfassung und Antwortvorschläge braucht die KI den Verlauf dieses Chats.')}</p>
            <button className="btn small" disabled={!!busy} onClick={() => run('allow', async () => onChat(await api.ai.setChat(chat.id, true)))}>{T('Chatverlauf freigeben')}</button>
          </> : <>
            <div className="side-ai-btns">
              <button className="btn small" disabled={!!busy} onClick={() => run('sum', async () => setSummary((await api.ai.summary(chat.id)).text))}>{busy === 'sum' ? <span className="spinner" /> : null}{T('Kurzfassung')}</button>
              <button className="btn small" disabled={!!busy} onClick={() => run('sugg', async () => setSugg((await api.ai.suggest(chat.id)).suggestions))}>{busy === 'sugg' ? <span className="spinner" /> : null}{T('Antwortvorschläge')}</button>
            </div>
            {summary && <p className="side-summary">{summary}</p>}
            {sugg.length > 0 && <div className="side-sugg">
              {sugg.map((t, i) => <button key={i} onClick={() => injectText(chat.id, t)} title={T('In die Eingabe übernehmen')}>{t}</button>)}
            </div>}
          </>}
          {err && <p className="error small">{err}</p>}
        </section>
      )}

      {upcoming.length > 0 && (
        <section className="side-sec">
          <h4><Icon name="alarm" size={14} /> {T('Anstehend')}</h4>
          {upcoming.map((p) => <div key={p.id} className="side-row"><b>{whenLabel(p.at)}</b><span>{p.kind === 'send' ? T('Geplant: {0}', p.text) : p.note ? `${p.note}: ${p.text}` : p.text || T('Erinnerung')}</span></div>)}
        </section>
      )}

      {chat.network !== 'notes' && (
        <section className="side-sec">
          <h4><Icon name="edit" size={14} /> {T('Notiz')}</h4>
          <textarea className="side-note" rows={2} value={note} placeholder={T('Nur für dich, z. B. Geschenkidee, Kundennummer …')} onChange={(e) => setNote(e.target.value)} onBlur={saveNote} />
        </section>
      )}

      {media.length > 0 && (
        <section className="side-sec">
          <h4><Icon name="photos" size={14} /> {T('Medien')}<button className="side-more" onClick={onGallery}>{T('Alle')}</button></h4>
          <div className="side-media">
            {media.map(({ m, a, i }) => (
              <button key={`${m.id}-${i}`} className="side-tile" onClick={() => a.kind === 'image'
                ? openLightbox({ src: attachmentUrl(m, i), name: a.name, download: attachmentUrl(m, i, true), ref: { m, i } })
                : onOpenMessage(m)}><MediaThumb m={m} a={a} i={i} /></button>
            ))}
          </div>
        </section>
      )}

      {links.length > 0 && (
        <section className="side-sec">
          <h4><Icon name="link" size={14} /> {T('Links')}</h4>
          {links.map(({ url }) => { let host = url; try { const u = new URL(url); host = u.hostname.replace(/^www\./, '') + (u.pathname.length > 1 ? u.pathname : ''); } catch { /* bleibt */ }
            return <a key={url} className="side-link" href={url} target="_blank" rel="noreferrer noopener">{host}</a>; })}
        </section>
      )}

      {files.length > 0 && (
        <section className="side-sec">
          <h4><Icon name="file" size={14} /> {T('Dateien')}</h4>
          {files.map(({ m, a, i }) => <button key={`${m.id}-${i}`} className="side-row file" onClick={() => openFile(m, i)}><b>{a.name}</b><span>{a.size ? fileSize(a.size) : ''}</span></button>)}
        </section>
      )}

      {starred.length > 0 && (
        <section className="side-sec">
          <h4><Icon name="star" size={14} /> {T('Gemerkt')}</h4>
          {starred.map((m) => <button key={m.id} className="side-row" onClick={() => onOpenMessage(m)}><span>{previewOf(m)}</span></button>)}
        </section>
      )}
    </aside>
  );
}
