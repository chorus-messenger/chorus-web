import { crc32 } from 'node:zlib';
import type { Adapter, AdapterEvents, DirectTarget, NewPoll, OutgoingFile, Recipient } from '../types.js';
import { cleanSubject } from '../recipient.js';
import { normSubject } from '../mailtext.js';
import type { AdapterFactory } from '../hub.js';
import { deflateSync } from 'node:zlib';

/** Kleines gültiges PDF mit einer leeren Seite (für den Demo-Anhang) */
function demoPdf(): Buffer {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>'];
  let out = '%PDF-1.4\n'; const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Einfarbiges PNG in gewünschter Größe (für Demo-Bilder) */
function demoPng(w: number, h: number, rgb: [number, number, number]): Buffer {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t: string, d: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: w }, () => Buffer.from(rgb)))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

const slug = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

/** Demo-Messenger zum Ausprobieren der Oberfläche ohne echtes Konto (nur mit DEMO=1) */
export class DemoAdapter implements Adapter {
  readonly network = 'demo' as const;
  private n = 1000;
  /** Neue Nachrichten brauchen IDs, die auch nach einem Neustart frei sind (die Startnachrichten zählen ab 1000) */
  private uid() { return `d${Date.now().toString(36)}${(this.n++).toString(36)}`; }
  private timers: NodeJS.Timeout[] = [];
  /** Neu begonnene Chats (name fürs Antworten, sent = es wurde schon etwas gesendet) */
  private fresh = new Map<string, { name: string; peer?: string; subj?: string; sent: boolean }>();
  constructor(private ev: AdapterEvents) {}

  /** Neuen Chat für jede Empfängerart anlegen, damit sich der Ablauf ohne echte Konten vorführen lässt */
  async startDirect(r: Recipient, opts?: { subject?: string }): Promise<DirectTarget> {
    if (r.kind === 'email') {
      const subj = normSubject(cleanSubject(opts?.subject));
      if (!subj) throw Object.assign(new Error('Bitte einen Betreff eingeben.'), { statusCode: 400 });
      const name = r.value.split('@')[0];
      // Gleicher Betreff beim selben Gegenüber: derselbe Chat. Ist die ID von einem umbenannten Chat belegt, eine eindeutige wählen
      const same = this.sameSubject(r.value, subj);
      if (same) return { remoteId: same[0], title: same[1].subj ?? subj, peer: { id: r.value, name: same[1].name } };
      const base = `mail-${slug(r.value)}-${slug(subj)}`;
      let n = 1;
      let remoteId = base;
      while (this.fresh.has(remoteId)) remoteId = `${base}-${++n}`;
      this.fresh.set(remoteId, { name, peer: r.value, subj, sent: false });
      return { remoteId, title: subj, peer: { id: r.value, name } };
    }
    const title = r.kind === 'username' ? '@' + r.value : r.value;
    const remoteId = `${r.kind === 'username' ? 'u' : 'tel'}-${slug(r.value)}`;
    this.fresh.set(remoteId, { name: title, sent: false });
    return { remoteId, title };
  }
  /** Mail-Chat desselben Gegenübers mit gleichem Betreff, auch nach dem Senden (Groß-/Kleinschreibung egal) */
  private sameSubject(peer: string, subj: string, except?: string): [string, { name: string; peer?: string; subj?: string; sent: boolean }] | undefined {
    return [...this.fresh.entries()].find(([id, f]) => id !== except && f.peer === peer && f.subj?.toLowerCase() === subj.toLowerCase());
  }
  /** Betreff eines neuen, noch leeren E-Mail-Chats ändern; die remoteId bleibt gleich */
  async retitle(chat: string, subject: string): Promise<DirectTarget> {
    const f = this.fresh.get(chat);
    if (!f?.peer) throw Object.assign(new Error('Chat nicht gefunden'), { statusCode: 404 });
    if (f.sent) throw Object.assign(new Error('Der Betreff lässt sich nach dem ersten Senden nicht mehr ändern.'), { statusCode: 409 });
    const subj = normSubject(cleanSubject(subject));
    if (!subj) throw Object.assign(new Error('Bitte einen Betreff eingeben.'), { statusCode: 400 });
    if (this.sameSubject(f.peer, subj, chat)) throw Object.assign(new Error('Zu diesem Betreff gibt es mit diesem Kontakt schon einen Chat.'), { statusCode: 409 });
    f.subj = subj;
    return { remoteId: chat, title: subj, peer: { id: f.peer, name: f.name } };
  }

  async start() {
    this.ev.status({ state: 'connected', self: '+49 170 0000000' });
    const now = Date.now();
    const chats = [
      { remoteId: 'anna', title: 'Anna Berger', kind: 'direct' as const },
      { remoteId: 'familie', title: 'Familie', kind: 'group' as const },
      { remoteId: 'tom', title: 'Tom', kind: 'direct' as const },
      { remoteId: 'verein', title: 'Laufgruppe Sonntag', kind: 'group' as const },
      { remoteId: 'emma', title: 'Emma (London)', kind: 'direct' as const },
      { remoteId: 'bram', title: 'Bram (Utrecht)', kind: 'direct' as const },
      // So sehen E-Mails aus: ein Absender, darin die Betreffe
      { remoteId: 'mail-angebot', title: 'Angebot Küche', kind: 'direct' as const, peer: { id: 'info@kuechen-berger.de', name: 'Küchenstudio Berger' } },
      { remoteId: 'mail-termin', title: 'Aufmaß-Termin', kind: 'direct' as const, peer: { id: 'info@kuechen-berger.de', name: 'Küchenstudio Berger' } },
    ];
    const script: Record<string, [string, string, number][]> = {
      anna: [['Anna', 'Hey! Kommst du heute Abend noch vorbei?', 50], ['me', 'Ja, so gegen 19 Uhr 🙂', 48], ['Anna', 'Super, bring gern was zu trinken mit', 47]],
      familie: [['Mama', 'Wer kommt Sonntag zum Essen?', 300], ['Mama', 'Ich mache Rouladen, wie letztes Mal 😊', 299], ['Papa', 'Ich natürlich 😄', 290],
        ['Lena', 'Bin dabei, bringe Nachtisch mit', 200], ['Lena', 'Soll ich noch jemanden vom Bahnhof abholen?', 199], ['me', 'Ich auch! Komme mit dem Zug um 11:40 an, wäre super 🙏', 120],
        ['Mama', 'Schön, dann sind wir komplett', 100], ['Mama', '❤️', 99]],
      tom: [['Tom', 'Hast du die Unterlagen schon angeschaut?', 1500], ['Tom', 'Und das hier, falls dir langweilig ist 😄 https://youtu.be/dQw4w9WgXcQ', 1490], ['me', 'Kennst du das schon? https://github.com/chorus-messenger/chorus-web', 1480]],
      verein: [['Jonas', 'Treffpunkt wie immer 9 Uhr am Parkplatz', 3000], ['Sarah', '👍', 2900]],
      emma: [['Emma', 'Hi! Are you still coming to London next month?', 4000], ['Emma', 'Let me know your dates, you can stay with us 😊', 3990]],
      'mail-angebot': [['Küchenstudio Berger', 'Hallo Herr von Ometzinski,\n\nanbei wie besprochen unser Angebot für die Küche.', 900], ['me', 'Danke! Ist die Arbeitsplatte in Eiche schon drin?', 800], ['Küchenstudio Berger', 'Ja, Position 4.', 700]],
      'mail-termin': [['Küchenstudio Berger', 'Passt Ihnen Montag um 10 Uhr für das Aufmaß?', 2000]],
      bram: [['me', 'Hoi Bram, stuur me even een berichtje als je tijd hebt 😅', 5]],
    };
    // DEMO_BULK=1: viele Chats und ein langer Verlauf, um zu messen, wie flüssig die Oberfläche bleibt
    if (process.env.DEMO_BULK) {
      const words = ['Klar', 'bis später', 'ich schau mal', 'das klingt gut', 'meld dich einfach', 'wie besprochen', 'haha 😄', 'ok', 'danke dir!', 'passt für mich'];
      const line = (i: number) => Array.from({ length: 1 + (i * 7) % 9 }, (_, k) => words[(i + k * 3) % words.length]).join(', ');
      script.anna = [...Array.from({ length: 600 }, (_, i): [string, string, number] => [i % 3 ? 'Anna' : 'me', line(i), 5000 - i * 8]), ...script.anna];
      for (let i = 0; i < 150; i++) {
        chats.push({ remoteId: `bulk${i}`, title: `Kontakt ${i + 1}`, kind: 'direct' as const });
        script[`bulk${i}`] = [[`Kontakt ${i + 1}`, line(i), 6000 + i * 30]];
      }
    }
    for (const c of chats) {
      const msgs = script[c.remoteId];
      const last = msgs.at(-1)!;
      this.ev.chat({ ...c, lastTs: now - last[2] * 60_000, lastText: last[1], unread: last[0] === 'me' ? 0 : 1 });
      for (const [who, text, minAgo] of msgs) {
        // Im Messmodus trägt jede 15. Nachricht ein Bild (abwechselnd mit und ohne bekannte Größe)
        const k = this.n - 1000;
        const pic = process.env.DEMO_BULK && c.remoteId === 'anna' && k % 15 === 7;
        const [w, h] = k % 2 ? [900, 1200] : [1200, 800];
        this.ev.message({
          chatRemoteId: c.remoteId, remoteId: String(this.n++), senderId: who, senderName: who === 'me' ? 'Ich' : who,
          fromMe: who === 'me', ts: now - minAgo * 60_000, text, edited: false, deleted: false,
          attachments: c.remoteId === 'mail-angebot' && text.startsWith('Hallo') ? [{ fileId: null, name: 'Angebot-2026-114.pdf', mime: 'application/pdf', size: 184_000, kind: 'file', remoteRef: 'pdf' }] : pic ? [{ fileId: null, name: `bild-${k}.png`, mime: 'image/png', size: 0, kind: 'image', ...(k % 30 === 7 ? {} : { width: w, height: h }), remoteRef: `${w}x${h}` }] : [],
          status: who === 'me' ? 'read' : 'received', reactions: c.remoteId === 'familie' && text.startsWith('Bin dabei') ? [{ emoji: '❤️', senderId: 'Mama', fromMe: false }] : [],
        });
      }
    }
    // Beispiel-Umfrage in der Laufgruppe
    this.ev.message({
      chatRemoteId: 'verein', remoteId: 'poll1', senderId: 'Jonas', senderName: 'Jonas', fromMe: false, ts: now - 2950 * 60_000,
      text: '📊 Welche Strecke am Sonntag?', edited: false, deleted: false, attachments: [], status: 'received',
      poll: { question: 'Welche Strecke am Sonntag?', options: ['10 km am Fluss', 'Halbmarathon', 'Intervalle im Park'], multi: false,
        votes: [{ id: 'Jonas', name: 'Jonas', fromMe: false, options: [0] }, { id: 'Sarah', name: 'Sarah', fromMe: false, options: [0] }, { id: 'Mia', name: 'Mia', fromMe: false, options: [2] }] },
    });
  }
  async sendPoll(_chat: string, _p: NewPoll) { return this.uid(); }
  async vote() {}
  async stop() { this.timers.forEach(clearTimeout); }
  async input() {}
  private reply(chat: string, text: string) {
    this.timers.push(setTimeout(() => this.ev.typing(chat, true), 300));
    this.timers.push(setTimeout(() => {
      this.ev.message({
        chatRemoteId: chat, remoteId: this.uid(), senderId: chat, senderName: this.fresh.get(chat)?.name ?? (chat === 'anna' ? 'Anna' : chat === 'tom' ? 'Tom' : chat === 'emma' ? 'Emma' : chat === 'bram' ? 'Bram' : 'Lena'),
        fromMe: false, ts: Date.now(), text, edited: false, deleted: false, attachments: [], status: 'received',
      });
    }, 3000));
  }
  async sendText(chat: string, text: string) {
    const id = this.uid();
    const f = this.fresh.get(chat); if (f) f.sent = true;
    this.reply(chat, chat === 'bram' ? 'Hoi! Alles goed hier, en met jou?' : chat === 'emma' ? (text.includes('?') ? 'Good question, let me check 🤔' : 'Sounds great, see you soon!') : text.includes('?') ? 'Gute Frage, ich schau nach 🤔' : 'Alles klar 👍');
    return id;
  }
  async sendFile(chat: string, f: OutgoingFile) {
    this.reply(chat, f.voice ? 'Danke für die Sprachnachricht!' : 'Danke, hab die Datei bekommen');
    return this.uid();
  }
  async sendForward(chat: string, f: { text: string; files: OutgoingFile[] }) {
    const id = this.uid();
    const fr = this.fresh.get(chat); if (fr) fr.sent = true;
    this.reply(chat, f.files.length ? 'Danke, hab die Dateien bekommen' : 'Alles klar 👍');
    return id;
  }
  async react() {}
  async edit() {}
  async delete() {}
  async markRead() {}
  async loadHistory() {}
  async fetchAttachment(_c: string, _r: string, _i: number, att?: { remoteRef?: string }): Promise<Buffer> {
    if (att?.remoteRef === 'pdf') return demoPdf();
    const m = /^(\d+)x(\d+)$/.exec(att?.remoteRef ?? '');
    if (!m) throw new Error('Keine Datei');
    await new Promise((r) => setTimeout(r, 150));
    return demoPng(Number(m[1]), Number(m[2]), [96 + (Number(m[1]) % 90), 140, 200]);
  }
  async contactInfo(remote: string, kind: string) {
    if (kind !== 'direct') return { description: 'Demo-Gruppe', members: 5 };
    // Ein paar Gruppenmitglieder bekommen ein Profilbild (Farbverlauf), die übrigen zeigen Initialen
    const pic = ({ Mama: [244, 114, 182, 251, 191, 36], Jonas: [56, 189, 248, 99, 102, 241] } as Record<string, number[]>)[remote];
    return { phone: remote === 'bram' ? '+31 6 12345678' : '+49 170 ' + (1000000 + remote.length * 12345), about: 'Hey, ich nutze Chorus', ...(pic ? { avatar: gradientPng(pic) } : {}) };
  }
  async resync() {}
  async logout() {}
}

export const demoFactory: AdapterFactory = ({ events }) => new DemoAdapter(events);

/** Kleines PNG mit diagonalem Farbverlauf (nur für die Demo-Profilbilder) */
function gradientPng([r1, g1, b1, r2, g2, b2]: number[], n = 64): Buffer {
  const raw = Buffer.alloc((n * 3 + 1) * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const t = (x + y) / (2 * n - 2), o = y * (n * 3 + 1) + 1 + x * 3;
    raw[o] = r1 + (r2 - r1) * t; raw[o + 1] = g1 + (g2 - g1) * t; raw[o + 2] = b1 + (b2 - b1) * t;
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(n, 0); ihdr.writeUInt32BE(n, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
