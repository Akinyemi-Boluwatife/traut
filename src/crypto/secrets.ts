const ENCRYPTED_PREFIX = "v1:";
const IV_LENGTH_BYTES = 12;
const KEY_LENGTH_BYTES = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  // Hash both inputs to fixed-length digests so comparison never leaks length.
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(digestA, digestB);
}

export async function computeHmacSha256Hex(
  payload: string | ArrayBuffer | Uint8Array,
  secret: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const data =
    typeof payload === "string"
      ? encoder.encode(payload)
      : payload instanceof Uint8Array
        ? payload
        : new Uint8Array(payload);
  const signature = await crypto.subtle.sign("HMAC", key, data);
  return bytesToHex(new Uint8Array(signature));
}

export async function verifyHmacSha256Hex(
  payload: string | ArrayBuffer | Uint8Array,
  signatureHex: string,
  secret: string,
): Promise<boolean> {
  if (!secret || !signatureHex) return false;
  const expectedHex = await computeHmacSha256Hex(payload, secret);
  return timingSafeEqualString(expectedHex, signatureHex.toLowerCase());
}

async function importAesKey(base64Key: string): Promise<CryptoKey> {
  if (!base64Key) {
    throw new Error("ENCRYPTION_KEY is not configured");
  }
  const keyBytes = base64ToBytes(base64Key);
  if (keyBytes.byteLength !== KEY_LENGTH_BYTES) {
    throw new Error("ENCRYPTION_KEY must decode to exactly 32 bytes");
  }
  return crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptSecret(
  plaintext: string,
  base64Key: string,
): Promise<string> {
  const key = await importAesKey(base64Key);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH_BYTES));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(plaintext),
  );
  return `${ENCRYPTED_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(encrypted))}`;
}

export async function decryptSecret(
  ciphertext: string,
  base64Key: string,
): Promise<string> {
  if (!ciphertext.startsWith(ENCRYPTED_PREFIX)) {
    throw new Error("Unsupported encrypted secret format");
  }
  const rest = ciphertext.slice(ENCRYPTED_PREFIX.length);
  const separatorIndex = rest.indexOf(":");
  if (separatorIndex === -1) {
    throw new Error("Malformed encrypted secret payload");
  }
  let iv: Uint8Array;
  let data: Uint8Array;
  try {
    iv = base64ToBytes(rest.slice(0, separatorIndex));
    data = base64ToBytes(rest.slice(separatorIndex + 1));
  } catch {
    throw new Error("Malformed encrypted secret encoding");
  }
  if (iv.byteLength !== IV_LENGTH_BYTES || data.byteLength === 0) {
    throw new Error("Malformed encrypted secret payload");
  }
  const key = await importAesKey(base64Key);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return decoder.decode(decrypted);
}
