/**
 * Anmelden mit Passkey (Face ID / Touch ID), wie bei anderen Apps: Der Passkey liegt im Passwort-Manager
 * (iCloud-Schlüsselbund „Passwörter“) und gilt damit auf allen Geräten, auf denen er synchronisiert ist.
 *
 * Chorus verschlüsselt alles mit einem Schlüssel, der normalerweise aus dem Passwort kommt. Damit ein Passkey
 * reicht, liefert er über die WebAuthn-Erweiterung PRF ein Geheimnis, das nur er nach Face ID berechnen kann.
 * Daraus wird hier ein Schlüssel, mit dem der Server den Datenschlüssel verpackt hat. Ohne PRF geht es nicht,
 * deshalb meldet addPasskey „kein-prf“, wenn der Anbieter (z. B. ein fremder Passwort-Manager) das nicht kann.
 */
import { api } from './api';

const b64 = (u: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(u as ArrayBuffer)));
const b64url = (u: ArrayBuffer) => b64(u).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const rnd = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n));
/** Fester PRF-Eingabewert: Beim Anmelden ist noch nicht bekannt, welcher Passkey gewählt wird. Das Ergebnis ist trotzdem je Passkey anders. */
const SALT = new TextEncoder().encode('chorus-passkey-unlock-v1');

export function passkeySupported(): boolean {
  return window.isSecureContext && !!window.PublicKeyCredential && !!crypto?.subtle;
}

async function keyFrom(secret: ArrayBuffer): Promise<string> {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('chorus-passkey'), info: new Uint8Array() }, base, 256);
  return b64(bits);
}

function mapErr(e: any): Error {
  if (e?.message === 'kein-prf' || e?.message === 'abgebrochen' || e?.message === 'unbekannt') return e;
  if (e?.name === 'NotAllowedError' || e?.name === 'AbortError') return new Error('abgebrochen');
  if (e?.name === 'InvalidStateError') return new Error('schon-da');
  return new Error(e?.name && e.name !== 'Error' ? `${e.name}: ${e.message}` : e?.message ?? String(e));
}

/** Passkey sagen, dass Chorus ihn nicht kennt: der Passwort-Manager kann ihn dann entfernen (Safari 26, Chrome 132+) */
function forget(credentialId: string) {
  try { void (PublicKeyCredential as any).signalUnknownCredential?.({ rpId: location.hostname, credentialId }).catch(() => {}); } catch { /* egal */ }
}

async function assertion(allow?: string): Promise<{ id: string; secret?: ArrayBuffer }> {
  const a = await navigator.credentials.get({
    publicKey: {
      challenge: rnd(32), rpId: location.hostname, userVerification: 'required', timeout: 120_000,
      ...(allow ? { allowCredentials: [{ type: 'public-key' as const, id: unb64url(allow) }] } : {}),
      extensions: { prf: { eval: { first: SALT } } } as AuthenticationExtensionsClientInputs,
    },
  }) as PublicKeyCredential | null;
  if (!a) throw new Error('abgebrochen');
  return { id: b64url(a.rawId), secret: (a.getClientExtensionResults() as any)?.prf?.results?.first };
}

function deviceLabel(): string {
  const ua = navigator.userAgent;
  const dev = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Mac/.test(ua) ? 'Mac' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : 'Gerät';
  return `${dev} · ${new Date().toLocaleDateString()}`;
}

/** Angelegter Passkey, dessen Geheimnis noch fehlt (Safari will für die zweite Abfrage einen neuen Tipp) */
let pending: string | null = null;

/**
 * Neuen Passkey anlegen und beim Server hinterlegen (nur angemeldet). Fehler: „kein-prf“, „abgebrochen“, „schon-da“,
 * „bestaetigen“ (angelegt, aber Safari braucht für Face ID einen weiteren Tipp → einfach noch einmal aufrufen).
 */
export async function addPasskey(profileId: string, userName: string, existing: string[]): Promise<void> {
  if (pending) {
    const id = pending;
    let r: { id: string; secret?: ArrayBuffer };
    try { r = await assertion(id); } catch (e) { throw mapErr(e); }
    if (!r.secret) { pending = null; forget(id); throw new Error('kein-prf'); }
    pending = null;
    await api.addPasskey(id, deviceLabel(), await keyFrom(r.secret));
    return;
  }
  let cred: PublicKeyCredential | null;
  try {
    cred = await navigator.credentials.create({
      publicKey: {
        rp: { name: 'Chorus', id: location.hostname },
        // Feste Kennung je Profil: ein neuer Passkey auf demselben Gerät ersetzt den alten, statt sich zu stapeln
        user: { id: new TextEncoder().encode(`chorus:${profileId}`.slice(0, 64)), name: userName || 'Chorus', displayName: userName || 'Chorus' },
        challenge: rnd(32),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        // Auffindbar, damit die Anmeldung ohne Profilauswahl klappt
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        excludeCredentials: existing.map((id) => ({ type: 'public-key' as const, id: unb64url(id) })),
        timeout: 120_000,
        // eval schon beim Anlegen: iCloud-Schlüsselbund (iOS 18+) und Chrome liefern das Geheimnis dann sofort
        extensions: { prf: { eval: { first: SALT } } } as AuthenticationExtensionsClientInputs,
      },
    }) as PublicKeyCredential | null;
  } catch (e) { throw mapErr(e); }
  if (!cred) throw new Error('abgebrochen');
  const id = b64url(cred.rawId);
  const prf = (cred.getClientExtensionResults() as any)?.prf;
  if (prf?.enabled === false) { forget(id); throw new Error('kein-prf'); }
  let secret = prf?.results?.first as ArrayBuffer | undefined;
  if (!secret) {
    try { secret = (await assertion(id)).secret; }
    catch (e: any) {
      const m = mapErr(e);
      if (m.message !== 'abgebrochen') throw m;
      pending = id; // meist fehlende Nutzergeste in Safari → ein weiterer Tipp genügt
      throw new Error('bestaetigen');
    }
    if (!secret) { forget(id); throw new Error('kein-prf'); }
  }
  await api.addPasskey(id, deviceLabel(), await keyFrom(secret));
}

/** Mit Passkey anmelden: fragt Face ID / Touch ID ab, der Passkey wählt das Profil selbst. Gibt die Profil-ID zurück. */
export async function signInWithPasskey(): Promise<string> {
  let r: { id: string; secret?: ArrayBuffer };
  try { r = await assertion(); } catch (e) { throw mapErr(e); }
  if (!r.secret) throw new Error('kein-prf');
  try {
    return (await api.passkeyUnlock(r.id, await keyFrom(r.secret))).profileId;
  } catch (e: any) {
    if (e?.status === 404 && e?.data?.unknown) { forget(r.id); throw new Error('unbekannt'); }
    throw e;
  }
}
