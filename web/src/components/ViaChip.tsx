import { useEffect, useRef, useState } from 'react';
import { api, serverText, type Account, type Chat } from '../api';
import { NETWORKS } from '../util';
import { Icon } from './Icon';
import { T } from '../i18n';

const MESSENGERS = new Set(['signal', 'whatsapp', 'telegram']);
const accName = (a: Account) => NETWORKS[a.network].name + (a.label !== NETWORKS[a.network].name ? ` · ${a.label}` : '');

/** „Über …“ am Eingabefeld: wählen, über welchen Messenger/welches Konto du der Person schreibst.
 *  Gibt es dort schon einen Chat mit ihr (zusammengeführt), wird nur umgeschaltet; sonst wird er über ihre Nummer angelegt und zusammengeführt. */
export function ViaChip({ chat, linked, sendChat, accounts, onChat, onInfo }: {
  chat: Chat; linked: Chat[]; sendChat: Chat; accounts: Account[]; onChat: (c: Chat) => void; onInfo: (t: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const out = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false); } };
    addEventListener('pointerdown', out); addEventListener('keydown', esc);
    return () => { removeEventListener('pointerdown', out); removeEventListener('keydown', esc); };
  }, [open]);

  const live = accounts.filter((a) => MESSENGERS.has(a.network) && a.status.state === 'connected');
  const haveAcc = new Set(linked.map((c) => c.accountId));
  // Neu anlegen geht nur über die Nummer: bekannt aus den Infos, der WhatsApp-Adresse oder einer Signal-Nummer
  const hasPhone = linked.some((c) => !!c.info?.phone || /^\d{7,15}(:\d+)?@s\.whatsapp\.net$/.test(c.remoteId) || /^\+\d{7,15}$/.test(c.remoteId));
  const others = hasPhone ? live.filter((a) => !haveAcc.has(a.id)) : [];
  const choices = linked.filter((c) => MESSENGERS.has(c.network));
  if (choices.length + others.length < 2) return null;
  const nameOf = (c: Chat) => { const a = accounts.find((x) => x.id === c.accountId); return a ? accName(a) : NETWORKS[c.network].name; };

  const pick = async (c: Chat) => {
    setOpen(false);
    if (c.id === sendChat.id) return;
    try { (await api.setVia(chat.id, c.id)).forEach(onChat); onInfo(T('Du schreibst jetzt über {0}', nameOf(c))); }
    catch (e: any) { onInfo(serverText(e.message ?? T('Fehler'))); }
  };
  const start = async (a: Account) => {
    setBusy(a.id);
    try {
      const c = await api.startChat(a.id, { from: chat.id, linkTo: chat.id });
      onChat(c); setOpen(false); onInfo(T('Du schreibst jetzt über {0}', accName(a)));
    } catch (e: any) { onInfo(serverText(e.message ?? T('Fehler'))); }
    finally { setBusy(''); }
  };

  return (
    <div className="via-chip-row" ref={ref}>
      <button className="via-chip" onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open} title={T('Über welchen Messenger du schreibst')}>
        <span className="dot" style={{ background: NETWORKS[sendChat.network].color }} />{T('Über {0}', nameOf(sendChat))}<Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="via-menu" role="menu">
          {choices.map((c) => (
            <button key={c.id} role="menuitemradio" aria-checked={c.id === sendChat.id} onClick={() => void pick(c)}>
              <span className="dot" style={{ background: NETWORKS[c.network].color }} /><span>{nameOf(c)}</span>{c.id === sendChat.id && <Icon name="check" size={16} />}
            </button>
          ))}
          {others.length > 0 && <small className="via-menu-head">{T('Neu über deren Nummer')}</small>}
          {others.map((a) => (
            <button key={a.id} role="menuitem" disabled={!!busy} onClick={() => void start(a)}>
              <span className="dot" style={{ background: NETWORKS[a.network].color }} /><span>{accName(a)}</span>{busy === a.id ? <span className="spinner" /> : <Icon name="plus" size={16} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
