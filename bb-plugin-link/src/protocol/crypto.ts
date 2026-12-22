import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
} from "node:crypto";

/**
 * Seals bytes so that only the holder of one X25519 private key can read them.
 * Sealed layout, then base64: version (1) | ephemeral public key (32) | ciphertext | tag (16).
 * Sealing does not prove who sealed: anyone with the public key can do it.
 */
const VERSION = 1;
const KEY_BYTES = 32;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + KEY_BYTES;
const INFO = "bb-link seal v1";
// DER wrappers around a raw 32-byte X25519 key; node:crypto does not import raw keys.
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export interface NodeKeyPair {
  /** Base64 of the raw 32-byte key. */
  publicKey: string;
  /** Base64 of the raw 32-byte key. Keep it on this machine. */
  privateKey: string;
}

export class SealError extends Error {
  override readonly name = "SealError";
}

export function generateKeyPair(): NodeKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKey: rawPublicKey(publicKey).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).subarray(PKCS8_PREFIX.length).toString("base64"),
  };
}

export function seal(plaintext: Uint8Array, recipientPublicKey: string): string {
  const recipient = importPublicKey(decode(recipientPublicKey, "public key"));
  const ephemeral = generateKeyPairSync("x25519");
  const header = Buffer.concat([Buffer.of(VERSION), rawPublicKey(ephemeral.publicKey)]);
  const { key, nonce } = derive(
    diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient }),
    header,
    recipient,
  );
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(header);
  return Buffer.concat([header, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

/** Throws SealError if the text is damaged, altered, or sealed for another key. */
export function open(ciphertext: string, recipientPrivateKey: string): Uint8Array {
  const rawKey = decode(recipientPrivateKey, "private key");
  if (rawKey.length !== KEY_BYTES) throw new SealError("Not an X25519 private key");
  const sealed = decode(ciphertext, "sealed data");
  if (sealed.length < HEADER_BYTES + TAG_BYTES) throw new SealError("Sealed data is too short");
  if (sealed[0] !== VERSION) throw new SealError(`Unknown seal version ${sealed[0]}`);
  const header = sealed.subarray(0, HEADER_BYTES);
  try {
    const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, rawKey]), format: "der", type: "pkcs8" });
    const { key, nonce } = derive(
      diffieHellman({ privateKey, publicKey: importPublicKey(header.subarray(1)) }),
      header,
      createPublicKey(privateKey),
    );
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(header);
    decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
    return Buffer.concat([decipher.update(sealed.subarray(HEADER_BYTES, -TAG_BYTES)), decipher.final()]);
  } catch {
    throw new SealError("Could not open sealed data: wrong key, or the data was altered");
  }
}

/** Every seal has a fresh ephemeral key, so the derived key and nonce are never used twice. */
function derive(secret: Uint8Array, header: Uint8Array, recipientPublicKey: KeyObject): { key: Uint8Array; nonce: Uint8Array } {
  const salt = Buffer.concat([header, rawPublicKey(recipientPublicKey)]);
  const bytes = new Uint8Array(hkdfSync("sha256", secret, salt, INFO, 32 + 12));
  return { key: bytes.subarray(0, 32), nonce: bytes.subarray(32) };
}

function rawPublicKey(key: KeyObject): Buffer {
  return key.export({ type: "spki", format: "der" }).subarray(SPKI_PREFIX.length);
}

function importPublicKey(raw: Uint8Array): KeyObject {
  if (raw.length !== KEY_BYTES) throw new SealError("Not an X25519 public key");
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

/** Buffer.from skips characters that are not base64; altered text must fail instead. */
function decode(base64: string, what: string): Buffer {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) throw new SealError(`The ${what} is not valid base64`);
  return bytes;
}
