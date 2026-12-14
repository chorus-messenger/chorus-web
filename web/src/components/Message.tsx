import { haptic } from '../haptics';
import { memo, useEffect, useRef, useState } from 'react';
import { openLightbox } from './Lightbox';
import { openFile, openMail } from './FileViewer';
import { MediaSpin, loaded } from './MediaSpin';
import { attachmentUrl, thumbUrl, type Attachment, type Message } from '../api';
import { NETWORKS, adjLang, duration, fileSize, hue, isOnlyEmoji, msgTime } from '../util';
import type { Network } from '../api';
import { whenLabel } from './WhenPicker';
import { Icon } from './Icon';
import { PollView } from './Poll';
import { Avatar } from './Rail';
import { player, usePlayer } from '../player';
import { T, lang, locale } from '../i18n';
import { BigEmoji } from './AnimEmoji';
import { cachedPreview, linkPreviewsOn, loadPreview, youtubeId } from '../linkPreview';
import type { LinkPreview } from '../api';

const ATT_ICON = { image: '📷', video: '🎬', audio: '🎵', voice: '🎤', file: '📎', sticker: '' } as const;

export function previewOf(m: Message): string {
  if (m.deleted) return T('Nachricht gelöscht');
  const a = m.attachments[0];
  if (m.viewOnce && !m.text) return '⏱ ' + T(a?.kind === 'video' ? 'Video (Einmalansicht)' : a?.kind === 'voice' ? 'Sprachnachricht (Einmalansicht)' : a ? 'Foto (Einmalansicht)' : 'Einmalansicht');
  if (m.text) return (a && a.kind !== 'sticker' ? ATT_ICON[a.kind] + ' ' : '') + m.text;
  if (!a) return '';
  if (a.gif || /^image\/gif/i.test(a.mime)) return 'GIF';
  return { image: '📷 ' + T('Foto'), video: '🎬 ' + T('Video'), audio: '🎵 Audio', voice: '🎤 ' + T('Sprachnachricht'), file: '📎 ' + a.name, sticker: 'Sticker' }[a.kind];
}

/** Wischweg, ab dem eine Blase beim Loslassen auslöst */
const SWIPE = 56;

/** Schnellreaktionen in der Leiste beim Überfahren (Computer, iPad mit Maus) */
const HOVER_REACT = ['❤️', '👍', '😂'];

export const MessageBubble = memo(function MessageBubble({ m, album, group, showName, senderAvatar, replied, onAction, onReact, onJump, onSwipe, onReactions, onTranscribe, onSummarize, reminder, trLang, selecting, selected, onSelect }: {
  m: Message; group: boolean; showName: boolean; replied?: Message | null;
  /** Mehrere kurz nacheinander geschickte Foto-Nachrichten desselben Absenders, als eine Blase gezeigt (m = erste) */
  album?: Message[];
  /** Gruppen, eingehend: Profilbild des Absenders (null = Initialen); undefined = keine Bild-Spalte */
  senderAvatar?: string | null;
  /** Live-Übersetzung: Sprache des Chatpartners (für „Übersetzt aus …“) */
  trLang?: string | null;
  /** Bei zusammengeführten Kontakten: über welchen Messenger die Nachricht lief */
  /** Erinnerung an diese Nachricht (Zeitpunkt) */
  reminder?: number;
  onAction: (m: Message, anchor: { x: number; y: number }) => void;
  onReact: (m: Message, emoji: string | null) => void;
  onJump: (remoteId: string) => void;
  /** Blase gewischt: nach rechts = antworten, nach links = Infos (wann zugestellt/gelesen, von wem) */
  onSwipe?: (m: Message, dir: 'reply' | 'info') => void;
  /** Reaktion antippen: Übersicht, wer wie reagiert hat */
  onReactions?: (msgs: Message[]) => void;
  onTranscribe?: (m: Message) => Promise<void>;
  /** Sprachnachricht in einem Satz (transkribiert bei Bedarf vorher) */
  onSummarize?: (m: Message) => Promise<void>;
  /** Dezenter Hinweis „Termin/Aufgabe/Einkauf“ (lokal erkannt), Tipp öffnet das Erkennen */
  /** Mehrfachauswahl läuft: Klick wählt aus statt zu öffnen */
  selecting?: boolean;
  selected?: boolean;
  /** Auswählen per Klick (in der Auswahl) oder Shift-/⌘-Klick; range = Shift (alles bis zur letzten Auswahl) */
  onSelect?: (msgs: Message[], range: boolean) => void;
}) {
  const press = useRef<number | null>(null);
  const [showHist, setShowHist] = useState(false);
  // Vom Gegenüber gelöscht, Inhalt aber behalten
  const kept = m.deleted && !!(m.text || m.attachments.length || m.transcript);
  const hist = !m.deleted && m.edited ? m.history ?? [] : [];
  const big = !m.deleted && !m.attachments.length && isOnlyEmoji(m.text);
  const msgs = album ?? [m];
  const last = msgs[msgs.length - 1];
  // Fotos/Videos aus allen Nachrichten des Albums: ab zwei Stück als Mosaik
  const tiles = msgs.flatMap((x) => x.attachments.map((a, i) => ({ m: x, a, i })).filter((t) => isTile(t.a)));
  const mosaic = tiles.length >= 2;
  const media = mosaic || (m.attachments.length > 0 && ['image', 'video', 'sticker'].includes(effKind(m.attachments[0])));

  const startPress = (e: React.TouchEvent) => {
    const t = e.touches[0];
    press.current = window.setTimeout(() => { haptic(); onAction(m, { x: t.clientX, y: t.clientY }); }, 450);
  };
  const endPress = () => { if (press.current) clearTimeout(press.current); press.current = null; };

  // Wischen: nur waagrecht (sonst scrollt der Verlauf), nicht vom linken Rand (Zurück-Geste von iOS).
  // Bewegt wird die Zeile direkt per style (kein Neuzeichnen je Fingerbewegung), Rückweg mit kurzer Transition.
  const row = useRef<HTMLDivElement>(null);
  const sw = useRef<{ x: number; y: number; dir: 0 | 1 | 2; dx: number } | null>(null);
  const swReset = useRef<number | null>(null);
  const place = (dx: number, anim: boolean) => {
    const el = row.current; if (!el) return;
    if (swReset.current) { clearTimeout(swReset.current); swReset.current = null; }
    el.style.transition = anim ? 'transform .2s cubic-bezier(.2,.8,.2,1)' : 'none';
    el.style.transform = dx ? `translateX(${dx}px)` : '';
    el.style.setProperty('--sw', String(Math.min(1, Math.abs(dx) / SWIPE)));
    el.classList.toggle('sw-r', dx > 0); el.classList.toggle('sw-l', dx < 0); el.classList.toggle('sw-armed', Math.abs(dx) >= SWIPE);
    if (anim && !dx) swReset.current = window.setTimeout(() => { el.style.transition = ''; el.classList.remove('sw-r', 'sw-l', 'sw-armed'); swReset.current = null; }, 220);
  };
  const swStart = (e: React.TouchEvent) => {
    startPress(e);
    const t = e.touches[0];
    const skip = !onSwipe || e.touches.length > 1 || t.clientX < 28 || (e.target as HTMLElement).closest('input, textarea, .no-swipe');
    sw.current = skip ? null : { x: t.clientX, y: t.clientY, dir: 0, dx: 0 };
  };
  const swMove = (e: React.TouchEvent) => {
    endPress();
    const s = sw.current; if (!s) return;
    if (e.touches.length > 1) { sw.current = null; if (s.dir === 1) place(0, true); return; }
    const t = e.touches[0]; const dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (s.dir === 0) { if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.5) s.dir = 1; else if (Math.abs(dy) > 10) s.dir = 2; }
    if (s.dir !== 1) return;
    if (dx > 0 && m.deleted) return; // auf Gelöschtes nicht antworten
    const a = Math.abs(dx);
    s.dx = Math.sign(dx) * Math.min(110, a < SWIPE ? a : SWIPE + (a - SWIPE) * 0.35);
    place(s.dx, false);
  };
  const swEnd = () => {
    endPress();
    const s = sw.current; sw.current = null;
    if (!s || s.dir !== 1) return;
    place(0, true);
    if (s.dx >= SWIPE) { haptic(); onSwipe!(m, 'reply'); }
    else if (s.dx <= -SWIPE) { haptic(); onSwipe!(last, 'info'); }
  };

  // Reaktionen gruppieren
  const groups = new Map<string, { n: number; mine: boolean }>();
  for (const r of msgs.flatMap((x) => x.reactions)) {
    const g = groups.get(r.emoji) ?? { n: 0, mine: false };
    g.n++; g.mine ||= r.fromMe;
    groups.set(r.emoji, g);
  }
  const myReaction = m.reactions.find((r) => r.fromMe)?.emoji ?? null;
  // Übersetzung: darunter (Handy) bzw. auf großen Bildschirmen neben dem Original (zwei Spalten, per CSS)
  const trNode = m.translation ? (() => {
    // Eigene, übersetzt gesendete Nachricht: darunter steht das deutsche Original. Sonst die deutsche Übersetzung.
    const orig = m.fromMe && !m.translationFrom;
    const from = m.translationFrom ? adjLang(m.translationFrom) : trLang;
    return <div className={`translation ${orig ? 'orig' : ''}`}><Icon name="globe" size={13} /> <span>{orig ? <><small>{T('Original')}</small>{m.translation}</> : <>{from && <small>{T('Aus dem')}{' '}{from}</small>}{m.translation}</>}</span></div>;
  })() : null;
  const pair = !!trNode && !!m.text && !big && !m.poll && !m.deleted;

  return (
    <div ref={row} className={`msg ${m.fromMe ? 'out' : 'in'}${showName ? ' first' : ''}${senderAvatar !== undefined ? ' with-av' : ''}${selecting ? ' selecting' : ''}${selected ? ' sel' : ''}`} data-remote={m.remoteId} data-id={m.id}
      onClickCapture={onSelect ? (e) => {
        if (!selecting && !e.shiftKey && !e.metaKey && !e.ctrlKey) return;
        if (!selecting && (e.target as HTMLElement).closest('.hover-actions, .reactions')) return;
        e.preventDefault(); e.stopPropagation();
        if (e.shiftKey) window.getSelection()?.removeAllRanges(); // Shift-Klick markiert sonst Text
        onSelect(msgs, e.shiftKey);
      } : undefined}
      onContextMenu={(e) => { e.preventDefault(); if (selecting && onSelect) { onSelect(msgs, false); return; } onAction(m, { x: e.clientX, y: e.clientY }); }}
      onTouchStart={swStart} onTouchEnd={swEnd} onTouchMove={swMove} onTouchCancel={swEnd}
      onDoubleClick={() => !m.deleted && !selecting && onReact(m, myReaction === '❤️' ? null : '❤️')}>
      {selecting && <span className={`msel-check ${selected ? 'on' : ''}`} aria-hidden="true">{selected && <Icon name="check" size={13} />}</span>}
      {onSwipe && <span className="sw-hint reply" aria-hidden="true"><Icon name="reply" size={18} /></span>}
      {onSwipe && <span className="sw-hint info" aria-hidden="true">{msgTime(last.ts)}</span>}
      {senderAvatar !== undefined && showName && <span className="msg-av"><Avatar name={m.senderName || '?'} src={senderAvatar} size={32} /></span>}
      <div className={`bubble ${m.poll ? 'has-poll' : ''} ${big ? 'big-emoji' : ''} ${media && !m.text ? 'media-only' : ''} ${media && m.text ? 'has-media' : ''} ${m.deleted ? (kept ? 'kept-deleted' : 'deleted') : ''}`}>
        {showName && group && !m.fromMe && <div className="sender" style={{ color: `hsl(${hue(m.senderName)} 50% 42%)` }}>{m.senderName}</div>}
        {replied !== undefined && m.replyToRemoteId && (
          <button className="quote" style={replied ? { ['--q' as string]: replied.fromMe ? 'var(--accent)' : `hsl(${hue(replied.senderName)} 50% 42%)` } : undefined} onClick={() => onJump(m.replyToRemoteId!)}>
            <b>{replied ? (replied.fromMe ? T('Du') : replied.senderName) : T('Nachricht')}</b>
            <span>{replied ? previewOf(replied) : T('Ältere Nachricht')}</span>
          </button>
        )}
        {kept && <div className="del-tag"><Icon name="ban" size={12} /> {T('Gelöscht')}</div>}
        {showHist && hist.length > 0 && (
          <div className="edit-hist">
            {hist.map((h, i) => <div key={i}><small>{i === 0 ? T('Original') : T('Fassung {0}', String(i + 1))}</small>{h.text}</div>)}
          </div>
        )}
        {m.deleted && !kept ? <i>{T('Diese Nachricht wurde gelöscht.')}</i> : <>
          {m.viewOnce && <div className="vo-tag"><Icon name="timer" size={12} /> {T('Einmalansicht')}</div>}
          {m.viewOnce && !m.attachments.length && !m.text && <div className="vo-missing">{T('Foto oder Video zur Einmalansicht. WhatsApp schickt es nur ans Handy, dort kannst du es öffnen.')}</div>}
          {mosaic && <Mosaic tiles={tiles} lead={m} />}
          {m.attachments.map((a, i) => mosaic && isTile(a) ? null : <AttachmentView key={i} m={m} a={a} i={i} />)}
          {hasAudio(m) && <Transcript m={m} onTranscribe={onTranscribe} onSummarize={onSummarize} />}
          {m.poll ? <PollView m={m} /> : <>
            {m.text && (big ? <BigEmoji text={m.text} /> : pair ? <div className="tr-pair"><div className="text">{linkify(m.text)}</div>{trNode}</div> : <div className="text">{linkify(m.text)}</div>)}
            {m.text && !big && !m.attachments.length && !m.html && <LinkCard text={m.text} />}
          </>}
          {m.html && <button className="mail-orig" onClick={() => openMail(m)}><Icon name="file" size={14} />{T('Original-E-Mail ansehen')}</button>}
          {!pair && trNode}
        </>}
        <span className="meta">
          {reminder && <span className="remind-tag" title={T('Erinnerung')}>⏰ {whenLabel(reminder)}</span>}
          {m.edited && !m.deleted && (hist.length
            ? <button className="edited-btn" onClick={(e) => { e.stopPropagation(); setShowHist((v) => !v); }} title={T('Frühere Fassungen zeigen')}>{T('bearbeitet')}</button>
            : <span>{T('bearbeitet')}</span>)}
          {last.expiresAt && <span className="expiry" title={T('Verschwindet von selbst')}>⏳ {leftText(last.expiresAt)}</span>}
          {m.pinnedAt && <span className="mark-tag" title={T('Angeheftet')}><Icon name="pin" size={12} /></span>}
          {m.starred && <span className="mark-tag" title={T('Gemerkt')}><Icon name="star" size={12} /></span>}
          <span>{msgTime(last.ts)}</span>
          {last.fromMe && (last.status === 'failed'
            ? <button className="st failed" title={T('Nicht gesendet – tippen für „Erneut senden“')} aria-label={T('Nicht gesendet, Optionen')} onClick={(e) => { e.stopPropagation(); onAction(last, { x: e.clientX, y: e.clientY }); }}><Icon name="alert" size={14} /></button>
            : <StatusIcon s={last.status} />)}
        </span>
      </div>
      {!m.deleted && !selecting && (
        <div className="hover-actions">
          {HOVER_REACT.map((e) => <button key={e} className={`icon-btn small hover-react${myReaction === e ? ' on' : ''}`} title={myReaction === e ? T('Reaktion entfernen') : T('Mit {0} reagieren', e)} onClick={() => onReact(m, myReaction === e ? null : e)}>{e}</button>)}
          {onSwipe && <button className="icon-btn small" title={T('Antworten')} onClick={() => onSwipe(m, 'reply')}><Icon name="reply" size={18} /></button>}
          <button className="icon-btn small" title={T("Reagieren")} onClick={(e) => onAction(m, { x: e.clientX, y: e.clientY })}><Icon name="smile" size={18} /></button>
          <button className="icon-btn small" title={T('Mehr')} onClick={(e) => onAction(m, { x: e.clientX, y: e.clientY })}><Icon name="more" size={18} /></button>
        </div>
      )}
      {groups.size > 0 && (
        <div className="reactions">
          {[...groups].map(([emoji, g]) => (
            <button key={emoji} className={`reaction ${g.mine ? 'mine' : ''}`} onClick={() => onReactions ? onReactions(msgs) : onReact(m, g.mine ? null : emoji)} title={onReactions ? T('Wer hat reagiert?') : g.mine ? T('Reaktion entfernen') : T('Auch reagieren')}>
              {emoji}{g.n > 1 && <span>{g.n}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
});

function hasAudio(m: Message) { return m.attachments.some((a) => a.kind === 'voice' || effKind(a) === 'audio'); }

function Transcript({ m, onTranscribe, onSummarize }: { m: Message; onTranscribe?: (m: Message) => Promise<void>; onSummarize?: (m: Message) => Promise<void> }) {
  const [busy, setBusy] = useState<'' | 'tr' | 'sum'>('');
  const go = (k: 'tr' | 'sum', fn: (m: Message) => Promise<void>) => async () => { setBusy(k); await fn(m); setBusy(''); };
  // Zusammenfassen lohnt erst bei längeren Sprachnachrichten
  const sumOk = onSummarize && !m.summary && m.status !== 'pending' && (!m.transcript || m.transcript.length > 160);
  return (<>
    {m.summary && <div className="voice-summary"><Icon name="sparkle" size={13} /> <span>{m.summary}</span></div>}
    {m.transcript && <div className="transcript"><Icon name="file" size={14} /> {m.transcript}</div>}
    {((!m.transcript && onTranscribe && m.status !== 'pending') || sumOk) && <div className="transcribe-row">
      {!m.transcript && onTranscribe && m.status !== 'pending' && <button className="transcribe-btn" disabled={!!busy} onClick={go('tr', onTranscribe)}>
        {busy === 'tr' ? <><span className="spinner" /> {T('Wird transkribiert …')}</> : <><Icon name="file" size={14} /> {T('Transkribieren')}</>}
      </button>}
      {sumOk && <button className="transcribe-btn" disabled={!!busy} onClick={go('sum', onSummarize!)}>
        {busy === 'sum' ? <><span className="spinner" /> {T('Wird zusammengefasst …')}</> : <><Icon name="sparkle" size={14} /> {T('Zusammenfassen')}</>}
      </button>}
    </div>}
  </>);
}

export function StatusIcon({ s }: { s: Message['status'] }) {
  if (s === 'pending') return <Icon name="clock" size={14} className="st" />;
  if (s === 'failed') return <span className="st failed" title={T('Nicht gesendet')}><Icon name="alert" size={14} /></span>;
  if (s === 'read') return <Icon name="checks" size={16} className="st read" />;
  if (s === 'delivered') return <Icon name="checks" size={16} className="st" />;
  return <Icon name="check" size={14} className="st" />;
}

/** Kommt ins Mosaik: Foto oder Video (keine Sticker, keine GIF-Animationen) */
function isTile(a: Attachment) { const k = effKind(a); return !a.gif && ((k === 'image' && !/gif/i.test(a.mime)) || k === 'video'); }

/** Ist die Nachricht ein reines Foto/Video ohne Text, Zitat o. ä.? Dann darf sie sich einem Album anschließen. */
export function albumable(m: Message, lead = false) {
  if (m.deleted || m.viewOnce || m.status === 'failed' || !m.attachments.length || !m.attachments.every(isTile)) return false;
  return lead || (!m.text && !m.replyToRemoteId && !m.translation && !m.transcript);
}

/** Mehrere Fotos/Videos als Raster wie bei Signal: 2 nebeneinander, 3 = eins groß + zwei klein, ab 4 als 2×2 mit „+N“ */
function Mosaic({ tiles, lead }: { tiles: { m: Message; a: Attachment; i: number }[]; lead: Message }) {
  const items = tiles.map((t) => ({ src: attachmentUrl(t.m, t.i), name: t.a.name, download: attachmentUrl(t.m, t.i, true), video: effKind(t.a) === 'video', ref: { m: t.m, i: t.i } }));
  const more = tiles.length - 4;
  return (
    <div className={`mosaic n${Math.min(tiles.length, 4)}`}>
      {tiles.slice(0, 4).map((t, k) => {
        const pending = t.m.status === 'pending';
        return (
          <a key={`${t.m.id}:${t.i}`} className="mosaic-tile" style={t.a.ph ? { background: t.a.ph } : undefined} href={pending ? undefined : items[k].src} data-remote={t.m !== lead ? t.m.remoteId : undefined}
            onClick={(e) => { e.preventDefault(); if (!pending) openLightbox(items[k], items, k); }}>
            {!pending && <MediaThumb m={t.m} a={{ ...t.a, kind: effKind(t.a) }} i={t.i} />}
            {k === 3 && more > 0 && <span className="mosaic-more">+{more}</span>}
          </a>
        );
      })}
    </div>
  );
}

/** Bild aus Chorus herausziehen (Schreibtisch, Finder, andere App): Chrome legt per DownloadURL die Originaldatei ab, sonst gibt es den Link */
export const dragOut = (m: Message, i: number) => (e: React.DragEvent) => {
  const a = m.attachments[i]; if (!a) return;
  const url = new URL(attachmentUrl(m, i), location.href).href;
  const name = (a.name || 'bild').replace(/:/g, '_');
  e.dataTransfer.setData('DownloadURL', `${a.mime || 'application/octet-stream'}:${name}:${url}`);
  e.dataTransfer.setData('text/uri-list', url);
  e.dataTransfer.setData('text/plain', url);
  e.dataTransfer.effectAllowed = 'copy';
};

/** Kleine Vorschau vom Server (?thumb=1); falls es keine gibt, das Original */
export function MediaThumb({ m, a, i }: { m: Message; a: Attachment; i: number }) {
  const [failed, setFailed] = useState(false);
  if (failed && a.kind === 'video') return <><video src={`${attachmentUrl(m, i)}#t=0.1`} muted playsInline preload="metadata" onLoadedData={loaded} onLoadedMetadata={loaded} onError={loaded} /><MediaSpin /><span className="gallery-play"><Icon name="play" size={18} /></span></>;
  return <>
    <img src={failed ? attachmentUrl(m, i) : thumbUrl(m, i)} alt="" loading="lazy" decoding="async" draggable onDragStart={dragOut(m, i)} onLoad={loaded} onError={(e) => failed ? loaded(e) : setFailed(true)} />
    <MediaSpin />
    {a.kind === 'video' && <span className="gallery-play"><Icon name="play" size={18} /></span>}
  </>;
}

/** Als Datei geschickte Fotos/Videos trotzdem als Bild/Video zeigen (auch bei älteren Nachrichten) */
function effKind(a: Attachment): Attachment['kind'] {
  if (a.kind !== 'file') return a.kind;
  if (/^image\/(jpeg|png|webp|gif|heic|heif|avif)/i.test(a.mime) || /\.(jpe?g|png|webp|gif|heic|avif)$/i.test(a.name)) return 'image';
  if (/^video\/(mp4|quicktime|webm)/i.test(a.mime) || /\.(mp4|mov|m4v|webm)$/i.test(a.name)) return 'video';
  if (/^audio\//i.test(a.mime)) return 'audio';
  return 'file';
}

export function AttachmentView({ m, a: raw, i }: { m: Message; a: Attachment; i: number }) {
  const a = { ...raw, kind: effKind(raw) };
  const url = attachmentUrl(m, i);
  const [failed, setFailed] = useState(false);
  const pending = m.status === 'pending';
  if (failed) return <FileCard m={m} a={a} i={i} note={T('Vorschau nicht verfügbar')} />;
  if (a.kind === 'image' || a.kind === 'sticker') {
    // Größe bekannt: Breite und Seitenverhältnis fest vorgeben, damit beim Laden nichts springt
    const sized = a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}`, width: a.width, background: a.ph } : a.ph ? { background: a.ph } : undefined;
    return (
      <a className={`att-img ${a.kind}`} href={pending ? undefined : url} style={sized}
        onClick={(e) => { e.preventDefault(); if (!pending) openLightbox({ src: url, name: a.name, download: attachmentUrl(m, i, true), ref: { m, i } }); }}>
        {!pending && <><img src={/^image\/gif/i.test(a.mime) ? url : thumbUrl(m, i)} alt={a.name} loading="lazy" decoding="async" draggable onDragStart={dragOut(m, i)} onLoad={loaded} onError={() => setFailed(true)} /><MediaSpin /></>}
      </a>
    );
  }
  // GIF als Video (WhatsApp, Telegram): stumm in Schleife wie ein Bild, Tippen öffnet die Großansicht
  if (a.kind === 'video' && a.gif) return <GifVideo url={pending ? undefined : url} a={a} onOpen={() => !pending && openLightbox({ src: url, name: a.name, download: attachmentUrl(m, i, true), video: true, ref: { m, i } })} />;
  // Video: nur Standbild mit Play-Symbol; Tippen spielt es im Vollbild ab (Lightbox startet es noch in der Tipp-Geste, also mit Ton)
  if (a.kind === 'video') return (
    <a className="att-img att-vid" href={pending ? undefined : url}
      style={a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}`, width: a.width, background: a.ph } : a.ph ? { background: a.ph } : undefined}
      onClick={(e) => { e.preventDefault(); if (!pending) openLightbox({ src: url, name: a.name, download: attachmentUrl(m, i, true), video: true, ref: { m, i } }); }}>
      {!pending && <MediaThumb m={m} a={a} i={i} />}
      <span className="att-vid-play"><Icon name="play" size={26} /></span>
      {a.durationSec ? <span className="att-vid-dur">{duration(a.durationSec)}</span> : null}
    </a>
  );
  if (a.kind === 'voice' || a.kind === 'audio') return <VoicePlayer m={m} i={i} url={pending ? null : `${url}&play=2`} dur={a.durationSec} voice={a.kind === 'voice'} name={a.name} />;
  return <FileCard m={m} a={a} i={i} />;
}

/** Läuft nur, solange es sichtbar ist (spart Akku und Speicher in langen Chats) */
function GifVideo({ url, a, onOpen }: { url?: string; a: Attachment; onOpen: () => void }) {
  const v = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = v.current; if (!el || !url) return;
    const io = new IntersectionObserver((e) => { if (e[0].isIntersecting) el.play().catch(() => {}); else el.pause(); }, { rootMargin: '100px' });
    io.observe(el); return () => io.disconnect();
  }, [url]);
  return <video ref={v} className="att-video att-gif" src={url} muted loop playsInline preload="metadata" disableRemotePlayback onClick={onOpen}
    style={a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}`, width: a.width } : undefined} />;
}

function FileCard({ m, a, i, note }: { m: Message; a: Attachment; i: number; note?: string }) {
  return (
    <a className="att-file" href={attachmentUrl(m, i, true)} onClick={(e) => { e.preventDefault(); if (m.status !== 'pending') openFile(m, i); }}>
      <span className="att-file-icon"><Icon name="file" /></span>
      <span className="att-file-main"><b>{a.name}</b><small>{note ?? fileSize(a.size)}</small></span>
      <Icon name="back" size={18} className="rot-180" />
    </a>
  );
}

function VoicePlayer({ m, i, url, dur, voice, name }: { m: Message; i: number; url: string | null; dur?: number; voice: boolean; name: string }) {
  const p = usePlayer();
  const key = `${m.id}:${i}`;
  const mine = p.track?.key === key;
  const total = mine ? p.total || dur || 0 : dur ?? 0;
  const pos = mine ? p.pos : 0;
  const start = () => url && player.play({ key, url, chatId: m.chatId, sender: m.fromMe ? T('Du') : m.senderName, voice, dur });
  return (
    <div className="voice">
      <button className="voice-play" onClick={start} disabled={!url} aria-label={mine && p.playing ? T('Pause') : T('Abspielen')}><Icon name={mine && p.playing ? 'pause' : 'play'} size={18} /></button>
      <div className="voice-track" onClick={(e) => {
        if (!mine || !total) return start();
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        player.seek(((e.clientX - r.left) / r.width) * total);
      }}>
        <div className="voice-bar" style={{ width: total ? `${(pos / total) * 100}%` : '0%' }} />
      </div>
      <span className="voice-time">{duration(mine && (p.playing || pos) ? pos : total)}</span>
      {voice && mine && <button className="voice-rate" onClick={() => player.cycleRate()}>{p.rate}×</button>}
      {!voice && <small className="voice-name">{name}</small>}
    </div>
  );
}

const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;

/** Vorschau-Karte unter dem Text für den ersten Link der Nachricht. Feste Höhe von Anfang an
 *  (auch solange geladen wird oder wenn es keine Vorschau gibt), damit der Chat beim Nachladen nicht springt. */
function LinkCard({ text }: { text: string }) {
  const u = text.match(URL_RE)?.[0];
  const on = !!u && linkPreviewsOn();
  const [p, setP] = useState<LinkPreview | null | undefined>(() => (u ? cachedPreview(u) : undefined));
  const [img, setImg] = useState<'wait' | 'ok' | 'fail'>('wait');
  useEffect(() => {
    if (!u || !on) return;
    let off = false;
    void loadPreview(u).then((r) => { if (!off) setP(r); });
    return () => { off = true; };
  }, [u, on]);
  if (!u || !on) return null;
  let host = u; try { host = new URL(u).hostname.replace(/^www\./, ''); } catch { /* bleibt */ }
  const yt = youtubeId(u);
  const src = p?.image ?? (yt ? `/api/linkpreview/image?url=${encodeURIComponent(`https://i.ytimg.com/vi/${yt}/mqdefault.jpg`)}` : null);
  const title = p?.title && p.title !== host ? p.title : null;
  const pic = src && img !== 'fail'
    ? <img src={src} alt="" loading="lazy" decoding="async" className={img === 'ok' ? 'on' : ''} onLoad={() => setImg('ok')} onError={() => setImg('fail')} />
    : null;
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  if (yt) return (
    <a className="lp yt" href={u} target="_blank" rel="noreferrer noopener" onDoubleClick={stop}>
      <span className="lp-img">{pic}<span className="lp-play"><Icon name="play" size={20} /></span></span>
      <span className="lp-body">
        <b className="lp-title two">{title ?? (p === undefined ? '' : 'YouTube')}</b>
        <small className="lp-site">{p?.author ? `YouTube · ${p.author}` : 'YouTube'}</small>
      </span>
    </a>
  );
  return (
    <a className="lp" href={u} target="_blank" rel="noreferrer noopener" onDoubleClick={stop}>
      <span className="lp-thumb">{pic ?? <Icon name="link" size={18} />}</span>
      <span className="lp-body">
        <b className="lp-title">{title ?? (p === undefined ? '' : u.replace(/^https?:\/\/(www\.)?/, '').slice(0, 120))}</b>
        <span className="lp-desc">{p?.description ?? ''}</span>
        <small className="lp-site">{p?.site && p.site !== title ? `${p.site} · ${host}` : host}</small>
      </span>
    </a>
  );
}
function linkify(text: string) {
  const parts = text.split(URL_RE);
  return parts.map((p, i) => (i % 2 ? <a key={i} href={p} target="_blank" rel="noreferrer noopener">{p}</a> : p));
}

/** Restzeit einer selbstzerstörenden Notiz, grob: 5 Min., 3 Std., 2 T. */
function leftText(at: number): string {
  const s = Math.max(0, (at - Date.now()) / 1000);
  if (s < 3600) return T('{0} Min.', Math.max(1, Math.round(s / 60)));
  if (s < 86400) return T('{0} Std.', Math.round(s / 3600));
  return T('{0} T.', Math.round(s / 86400));
}
