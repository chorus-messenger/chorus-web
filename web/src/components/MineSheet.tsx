import { useState } from 'react';
import { api, type Chat, type MediaKind, type Planned } from '../api';
import { usePlanned } from '../plannedState';
import { whenLabel } from './WhenPicker';
import { Avatar } from './Rail';
import { Icon } from './Icon';
import { StatsPage } from './Stats';
import { useLab } from '../labs';
import { undoable, useUndoHidden } from '../undo';
import { T } from '../i18n';
import { bdayWhen, useBirthdays } from './Birthdays';

/**
 * „Meins“: alles, was du selbst angelegt hast, an einem Ort – Gemerktes, Erinnerungen, geplante Nachrichten,
 * Notizen an mich, Medien und die Statistik. Vorher lag das in Galerie, einzelnen Chats und den Einstellungen verteilt.
 */
export function MineSheet({ chats, name, onClose, onGallery, onOpenChat, onOpenPlanned, asPage }: {
  chats: Map<string, Chat>; name: string; onClose: () => void;
  /** Als eigene Seite (Tab „Meins“ am Handy) statt als Fenster */
  asPage?: boolean;
  onGallery: (tab: MediaKind) => void; onOpenChat: (id: string) => void; onOpenPlanned: (p: Planned) => void;
}) {
  const planned = usePlanned();
  const hidden = useUndoHidden();
  const statsOn = useLab('stats');
  const bdays = useBirthdays(30);
  const [stats, setStats] = useState(false);
  const visible = planned.filter((p) => !hidden.has(p.id)).sort((a, b) => a.at - b.at);
  const reminders = visible.filter((p) => p.kind === 'remind');
  const scheduled = visible.filter((p) => p.kind === 'send');
  const notes = [...chats.values()].find((c) => c.network === 'notes');

  const Item = ({ p }: { p: Planned }) => {
    const c = chats.get(p.chatId);
    return (
      <div className={`mine-item${p.error ? ' err' : ''}`}>
        <button className="mine-item-main" onClick={() => onOpenPlanned(p)}>
          <Avatar name={c?.title ?? '?'} src={c?.avatar} size={34} />
          <span><b>{p.error ? T('Nicht gesendet') : whenLabel(p.at)} · {c?.alias || c?.title || T('Chat')}</b><small>{p.note ? `${p.note}: ` : ''}{p.text || '…'}</small></span>
        </button>
        <button className="icon-btn small" aria-label={T('Löschen')} onClick={() => undoable(p.kind === 'remind' ? T('Erinnerung gelöscht') : T('Geplante Nachricht gelöscht'), () => api.unplan(p.id), { hide: [p.id] })}><Icon name="trash" size={16} /></button>
      </div>
    );
  };

  const body = (
        <div className={asPage ? 'tab-scroll' : 'ios-scroll'}>
          {asPage && <>
            {stats && <button className="sp-back" onClick={() => setStats(false)}><Icon name="back" size={20} /><span>{T('Meins')}</span></button>}
            <header className="sp-header"><i className="sp-bar" /><h1>{stats ? T('Statistik') : T('Meins')}</h1>
              {!stats && <p>{T('Gemerktes, Erinnerungen, Geplantes und Notizen')}</p>}</header>
          </>}
          {stats ? <StatsPage name={name} onOpenChat={(id) => { onClose(); onOpenChat(id); }} /> : <>
            <div className="ios-card">
              <MineRow icon="star" color="#ff9500" title={T('Gemerkt')} sub={T('Nachrichten, die du dir gemerkt hast')} onClick={() => onGallery('starred')} />
              <MineRow icon="gallery" color="#34c759" title={T('Medien, Dateien & Links')} sub={T('Aus allen Chats')} onClick={() => onGallery('media')} />
              {notes && <MineRow icon="edit" color="#ca8a04" title={T('Notizen an mich')} sub={T('Nur für dich, auf allen Geräten')} onClick={() => { onClose(); onOpenChat(notes.id); }} />}
              {statsOn && <MineRow icon="chart" color="#ff2d55" title={T('Statistik')} sub={T('Mit wem du schreibst, Jahresrückblick')} onClick={() => setStats(true)} />}
            </div>

            <p className="ios-caption">{T('Erinnerungen')}{reminders.length ? ` · ${reminders.length}` : ''}</p>
            <div className="ios-card">
              {reminders.length ? reminders.map((p) => <Item key={p.id} p={p} />)
                : <p className="mine-empty">{T('Keine Erinnerungen. Lange auf eine Nachricht drücken → „Erinnern …“.')}</p>}
            </div>

            {bdays.length > 0 && <>
              <p className="ios-caption">{T('Geburtstage')} · {T('nächste 30 Tage')}</p>
              <div className="ios-card">
                {bdays.map((b) => (
                  <button key={b.name} className="ios-row" disabled={!b.chatId} onClick={() => b.chatId && (onClose(), onOpenChat(b.chatId))}>
                    <span className="ios-icon" style={{ background: '#f59e0b' }}><b>🎂</b></span>
                    <span className="ios-row-main"><span className="ios-row-text"><span className="ios-title">{b.name}</span><small>{bdayWhen(b)}{b.age ? ` · ${T('wird {0}', b.age)}` : ''}</small></span></span>
                  </button>
                ))}
              </div>
            </>}

            <p className="ios-caption">{T('Geplante Nachrichten')}{scheduled.length ? ` · ${scheduled.length}` : ''}</p>
            <div className="ios-card">
              {scheduled.length ? scheduled.map((p) => <Item key={p.id} p={p} />)
                : <p className="mine-empty">{T('Nichts geplant. Senden-Knopf gedrückt halten → „Später senden“.')}</p>}
            </div>
          </>}
        </div>
  );
  if (asPage) return <div className="tab-page mine-page">{body}</div>;
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal wide ios-settings mine-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={T('Meins')}>
        <header className="ios-head">
          {stats ? <button className="ios-back" onClick={() => setStats(false)}><Icon name="back" size={22} /><span>{T('Meins')}</span></button> : <span />}
          <h2>{stats ? T('Statistik') : T('Meins')}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={T('Schließen')}><Icon name="close" /></button>
        </header>
        {body}
      </div>
    </div>
  );
}

function MineRow({ icon, color, title, sub, onClick }: { icon: string; color: string; title: string; sub: string; onClick: () => void }) {
  return (
    <button className="ios-row" onClick={onClick}>
      <span className="ios-icon" style={{ background: color }}><Icon name={icon as any} size={17} /></span>
      <span className="ios-row-main">
        <span className="ios-row-text"><span className="ios-title">{title}</span><small>{sub}</small></span>
        <Icon name="chevron" size={18} />
      </span>
    </button>
  );
}
