import { useMemo, useState } from 'react';
import { api, type Chat, type Planned } from '../api';
import { T, locale } from '../i18n';
import { Avatar } from './Rail';
import { Icon } from './Icon';
import { whenLabel } from './WhenPicker';
import { isSnoozed } from '../snooze';
import { useAi } from '../aiState';
import { bdayWhen, greeting, useBirthdays } from './Birthdays';

/**
 * „Heute“ (G2): steht auf großen Bildschirmen da, wo sonst „Wähle links einen Chat“ stand.
 * Ungelesenes mit KI-Kurzfassung, Anstehendes, Zurückgestellte und Geburtstage auf einen Blick.
 */
export function Today({ chats, planned, name, onOpen, onOpenPlanned, onChats }: {
  chats: Chat[]; planned: Planned[]; name: string;
  onOpen: (id: string) => void; onOpenPlanned: (p: Planned) => void; onChats: (cs: Chat[]) => void;
}) {
  const ai = useAi();
  const now = Date.now();
  const unread = useMemo(() => chats.filter((c) => c.unread > 0 && !c.muted && !c.archived && !isSnoozed(c) && c.network !== 'notes').slice(0, 8), [chats]);
  const quietUnread = useMemo(() => chats.filter((c) => c.unread > 0 && (c.muted || c.archived)).length, [chats]);
  const snoozed = useMemo(() => chats.filter((c) => isSnoozed(c)).sort((a, b) => (a.snoozeUntil ?? 0) - (b.snoozeUntil ?? 0)).slice(0, 5), [chats]);
  const soon = useMemo(() => planned.filter((p) => p.at - now < 7 * 86_400_000 && p.note !== T('Zurückgestellt')).sort((a, b) => a.at - b.at).slice(0, 6), [planned]); // eslint-disable-line react-hooks/exhaustive-deps
  const bdays = useBirthdays(14);
  const byId = useMemo(() => new Map(chats.map((c) => [c.id, c])), [chats]);
  const [sums, setSums] = useState<Record<string, { busy?: boolean; text?: string; err?: string }>>({});
  const summarize = async (c: Chat) => {
    setSums((s) => ({ ...s, [c.id]: { busy: true } }));
    try { const { text } = await api.ai.catchUp(c.id, c.unread); setSums((s) => ({ ...s, [c.id]: { text } })); }
    catch (e: any) { setSums((s) => ({ ...s, [c.id]: { err: e?.message ?? T('Fehler') } })); }
  };
  const h = new Date().getHours();
  const hello = h < 11 ? T('Guten Morgen') : h < 18 ? T('Hallo') : T('Guten Abend');
  const first = name.split(/\s+/)[0];
  const congrats = async (chatId: string, text: string) => {
    const c = byId.get(chatId); if (!c) return;
    const ts = Date.now();
    if (!c.draft?.trim()) { await api.saveDraft(c.id, text, ts).catch(() => {}); onChats([{ ...c, draft: text, draftTs: ts }]); }
    onOpen(c.id);
  };

  return (
    <div className="today">
      <header className="today-head">
        <p className="today-date">{new Date().toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' })}</p>
        <h1>{hello}{first ? ',' : ''}{first && <><br className="today-br" /> <span className="today-name">{first}</span>.</>}</h1>
      </header>

      <div className="today-grid">
        <section className="today-card wide">
          <h3><Icon name="chat" size={16} /> {unread.length ? T('Ungelesen') : T('Alles gelesen')}</h3>
          {!unread.length && <p className="muted">{T('Keine neuen Nachrichten.')}{quietUnread ? ` ${T('{0} stumme oder archivierte Chats haben Ungelesenes.', quietUnread)}` : ''}</p>}
          {unread.map((c) => {
            const s = sums[c.id];
            return (
              <div key={c.id} className="today-chat">
                <button className="today-row" onClick={() => onOpen(c.id)}>
                  <Avatar name={c.alias || c.title} src={c.avatar} network={c.network} size={40} />
                  <span className="today-main"><b>{c.alias || c.title}</b><span>{c.lastText || ' '}</span></span>
                  <span className="badge">{c.unread > 99 ? '99+' : c.unread}</span>
                </button>
                {ai?.features.text && ai.catchUp !== false && c.aiEnabled && c.unread >= 2 && !s?.text && (
                  <button className="today-ai" disabled={s?.busy} onClick={() => summarize(c)} title={T('Was hab ich verpasst?')}>
                    {s?.busy ? <span className="spinner" /> : <Icon name="sparkle" size={14} />}{T('Kurzfassung')}
                  </button>
                )}
                {s?.text && <p className="today-sum"><Icon name="sparkle" size={13} /> {s.text}</p>}
                {s?.err && <p className="error small">{s.err}</p>}
              </div>
            );
          })}
        </section>

        {soon.length > 0 && (
          <section className="today-card">
            <h3><Icon name="alarm" size={16} /> {T('Anstehend')}</h3>
            {soon.map((p) => (
              <button key={p.id} className="today-line" onClick={() => onOpenPlanned(p)}>
                <b>{whenLabel(p.at)}</b>
                <span>{byId.get(p.chatId)?.title ?? ''}{byId.get(p.chatId) ? ' · ' : ''}{p.kind === 'send' ? T('Geplant: {0}', p.text) : p.note ? `${p.note}: ${p.text}` : p.text || T('Erinnerung')}</span>
              </button>
            ))}
          </section>
        )}

        {snoozed.length > 0 && (
          <section className="today-card">
            <h3><Icon name="clock" size={16} /> {T('Zurückgestellt')}</h3>
            {snoozed.map((c) => (
              <button key={c.id} className="today-line" onClick={() => onOpen(c.id)}>
                <b>{c.alias || c.title}</b><span>{T('kommt {0} wieder', whenLabel(c.snoozeUntil!))}</span>
              </button>
            ))}
          </section>
        )}

        {bdays.length > 0 && (
          <section className="today-card">
            <h3>🎂 {T('Geburtstage')}</h3>
            {bdays.slice(0, 6).map((b) => (
              <div key={b.name + b.date} className="today-line static">
                <b>{bdayWhen(b)}</b>
                <span>{b.name}{b.age ? ` (${b.age})` : ''}</span>
                {b.chatId && b.inDays === 0 && <button className="btn small primary" onClick={() => congrats(b.chatId!, greeting(b))}>{T('Gratulieren')}</button>}
              </div>
            ))}
          </section>
        )}
      </div>
      <p className="today-hint muted small">{T('Tipp: Datei auf einen Chat in der Liste ziehen, um sie dort zu senden. ⌘K sucht, ⌘↑/↓ wechselt den Chat.')}</p>
    </div>
  );
}
