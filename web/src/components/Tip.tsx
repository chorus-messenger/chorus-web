import { useState, type ReactNode } from 'react';
import { Icon } from './Icon';
import { T } from '../i18n';

/** Einmalige Hinweise auf versteckte Gesten. Weggeklickt bleibt weg (inbox:tips, auf allen Geräten). */
const KEY = 'inbox:tips';
const seen = (): string[] => { try { return JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { return []; } };

export function Tip({ id, children }: { id: string; children: ReactNode }) {
  const [gone, setGone] = useState(() => seen().includes(id));
  if (gone) return null;
  const done = () => { localStorage.setItem(KEY, JSON.stringify([...new Set([...seen(), id])])); setGone(true); };
  return (
    <div className="tip" role="note">
      <Icon name="info" size={16} />
      <div className="tip-text">{children}</div>
      <button className="tip-ok" onClick={done}>{T('Verstanden')}</button>
    </div>
  );
}
