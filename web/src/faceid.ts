/**
 * Entsperren mit Face ID / Touch ID (Idee 18) über einen Passkey mit PRF-Erweiterung (WebAuthn).
 *
 * Der Tresor-Schlüssel wird auf dem Gerät mit einem Geheimnis verschlüsselt, das nur der Passkey nach
 * erfolgreichem Face ID liefert (PRF). Ohne Gesicht/Finger kein Geheimnis, also kein Schlüssel. Der Server
 * ändert sich dafür nicht und sieht nichts davon. Der unverschlüsselte Schlüssel („angemeldet bleiben“)
 * wird beim Einschalten vom Gerät gelöscht – sonst wäre Face ID nur Deko.
 * Braucht HTTPS und ein Gerät mit Passkeys samt PRF (iPhone/iPad ab iOS 18, Mac mit Safari 18, aktuelle Chrome).
 */
const b64 = (u: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(u as ArrayBuffer)));
const unb64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rnd = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n));

interface Sealed { cred: string; salt: string; iv: string; ct: string }

const DB = 'inbox-keys';
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => { const r = indexedDB.open(DB, 1); r.onupgradeneeded = () => r.result.createObjectStore('k'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  return new Promise((res, rej) => { const r = fn(db.transaction('k', mode).objectStore('k')); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
const slot = (pid: string) => `faceid:${pid}`;

export async function faceIdSupported(): Promise<boolean> {
  try {
    if (!window.isSecureContext || !window.PublicKeyCredential || !crypto?.subtle) return false;
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch { return false; }
}

export async function faceIdEnabled(pid: string): Promise<boolean> {
  try { return !!(await tx<Sealed | undefined>('readonly', (s) => s.get(slot(pid)) as IDBRequest<Sealed | undefined>)); } catch { return false; }
}

/** Geheimnis vom Passkey holen (fragt Face ID / Touch ID ab) */
async function prfSecret(credId: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  const a = await navigator.credentials.get({
    publicKey: {
      challenge: rnd(32), rpId: location.hostname, userVerification: 'required', timeout: 60_000,
      allowCredentials: [{ type: 'public-key', id: credId }],
      extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
    },
  }) as PublicKeyCredential | null;
  const out = (a?.getClientExtensionResults() as any)?.prf?.results?.first as ArrayBuffer | undefined;
  if (!out) throw new Error('PRF');
  return out;
}

async function aesKey(secret: ArrayBuffer): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('chorus-faceid'), info: new Uint8Array() }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Einschalten: Passkey anlegen, Schlüssel damit versiegeln. Wirft verständliche Fehler. */
export async function enableFaceId(pid: string, userName: string, vaultKey: string): Promise<void> {
  const salt = rnd(32);
  let cred: PublicKeyCredential | null;
  try {
    cred = await navigator.credentials.create({
      publicKey: {
        rp: { name: 'Chorus', id: location.hostname },
        user: { id: rnd(16), name: userName || 'Chorus', displayName: userName || 'Chorus' },
        challenge: rnd(32),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
        timeout: 60_000,
        extensions: { prf: {} } as AuthenticationExtensionsClientInputs,
      },
    }) as PublicKeyCredential | null;
  } catch (e: any) { throw new Error(e?.name === 'NotAllowedError' ? 'abgebrochen' : e?.message ?? String(e)); }
  if (!cred) throw new Error('abgebrochen');
  const prfOk = (cred.getClientExtensionResults() as any)?.prf?.enabled;
  if (prfOk === false) throw new Error('kein-prf');
  const credId = new Uint8Array(cred.rawId);
  let secret: ArrayBuffer;
  try { secret = await prfSecret(credId, salt); } catch (e: any) { throw new Error(e?.message === 'PRF' ? 'kein-prf' : e?.name === 'NotAllowedError' ? 'abgebrochen' : e?.message ?? String(e)); }
  const iv = rnd(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), new TextEncoder().encode(vaultKey));
  const sealed: Sealed = { cred: b64(credId), salt: b64(salt), iv: b64(iv), ct: b64(ct) };
  await tx('readwrite', (s) => s.put(sealed, slot(pid)));
}

/** Entsperren: Face ID abfragen und den Tresor-Schlüssel zurückgeben */
export async function unlockWithFaceId(pid: string): Promise<string> {
  const sealed = await tx<Sealed | undefined>('readonly', (s) => s.get(slot(pid)) as IDBRequest<Sealed | undefined>);
  if (!sealed) throw new Error('nicht-eingerichtet');
  const secret = await prfSecret(unb64(sealed.cred), unb64(sealed.salt));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, await aesKey(secret), unb64(sealed.ct));
  return new TextDecoder().decode(pt);
}

export async function disableFaceId(pid: string) { await tx('readwrite', (s) => s.delete(slot(pid))).catch(() => {}); }
