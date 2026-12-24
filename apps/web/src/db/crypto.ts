export const VAULT_PBKDF2_ITERATIONS = 600_000;
export const VAULT_SALT_BYTES = 16;
export const VAULT_IV_BYTES = 12;

export interface EncryptedEnvelope {
  version: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  saltB64: string;
  ivB64: string;
  ciphertextB64: string;
}

export function parseEncryptedEnvelope(raw: unknown): EncryptedEnvelope {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Encrypted envelope must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error(`Unsupported encrypted envelope version: ${String(obj.version)}`);
  }
  if (obj.kdf !== "PBKDF2-SHA256") {
    throw new Error(`Unsupported KDF: ${String(obj.kdf)}`);
  }
  if (
    typeof obj.iterations !== "number" ||
    !Number.isInteger(obj.iterations) ||
    obj.iterations < 100_000
  ) {
    throw new Error("Encrypted envelope iterations must be an integer >= 100,000.");
  }
  if (
    typeof obj.saltB64 !== "string" ||
    !obj.saltB64 ||
    typeof obj.ivB64 !== "string" ||
    !obj.ivB64 ||
    typeof obj.ciphertextB64 !== "string" ||
    !obj.ciphertextB64
  ) {
    throw new Error("Encrypted envelope is missing saltB64, ivB64, or ciphertextB64.");
  }
  return {
    version: 1,
    kdf: "PBKDF2-SHA256",
    iterations: obj.iterations,
    saltB64: obj.saltB64,
    ivB64: obj.ivB64,
    ciphertextB64: obj.ciphertextB64,
  };
}

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto subtle API is unavailable in this environment.");
  }
  return subtle;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    let part = "";
    for (let j = 0; j < chunk.length; j++) {
      part += String.fromCharCode(chunk[j]);
    }
    binary += part;
  }
  return btoa(binary);
}

export function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  if (!b64) return new Uint8Array(new ArrayBuffer(0));
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function blobToUint8Array(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof blob.arrayBuffer === "function") {
    const ab = await blob.arrayBuffer();
    const copy = new ArrayBuffer(ab.byteLength);
    new Uint8Array(copy).set(new Uint8Array(ab));
    return new Uint8Array(copy);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const ab = reader.result as ArrayBuffer;
      const copy = new ArrayBuffer(ab.byteLength);
      new Uint8Array(copy).set(new Uint8Array(ab));
      resolve(new Uint8Array(copy));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read Blob"));
    reader.readAsArrayBuffer(blob);
  });
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = await blobToUint8Array(blob);
  return uint8ArrayToBase64(bytes);
}

export function base64ToBlob(b64: string, mimeType = "application/octet-stream"): Blob {
  const bytes = base64ToUint8Array(b64);
  return new Blob([bytes.buffer], { type: mimeType });
}

export async function deriveAesGcmKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations = VAULT_PBKDF2_ITERATIONS,
): Promise<CryptoKey> {
  if (!passphrase || passphrase.length < 1) {
    throw new Error("Passphrase cannot be empty.");
  }
  const subtle = getSubtle();
  const encoder = new TextEncoder();
  const keyMaterial = await subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    {
      name: "AES-GCM",
      length: 256,
    },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptWithPassphrase(
  plaintext: string,
  passphrase: string,
  iterations = VAULT_PBKDF2_ITERATIONS,
): Promise<EncryptedEnvelope> {
  const subtle = getSubtle();
  const saltBuf = new ArrayBuffer(VAULT_SALT_BYTES);
  const salt = new Uint8Array(saltBuf);
  globalThis.crypto.getRandomValues(salt);

  const ivBuf = new ArrayBuffer(VAULT_IV_BYTES);
  const iv = new Uint8Array(ivBuf);
  globalThis.crypto.getRandomValues(iv);

  const aesKey = await deriveAesGcmKey(passphrase, salt, iterations);
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBuf = await subtle.encrypt(
    { name: "AES-GCM", iv },
    aesKey,
    encoded,
  );

  return {
    version: 1,
    kdf: "PBKDF2-SHA256",
    iterations,
    saltB64: uint8ArrayToBase64(salt),
    ivB64: uint8ArrayToBase64(iv),
    ciphertextB64: uint8ArrayToBase64(new Uint8Array(cipherBuf)),
  };
}

export async function decryptWithPassphrase(
  envelopeInput: EncryptedEnvelope | string,
  passphrase: string,
): Promise<string> {
  const rawObj =
    typeof envelopeInput === "string"
      ? (JSON.parse(envelopeInput) as unknown)
      : envelopeInput;
  const envelope = parseEncryptedEnvelope(rawObj);

  const subtle = getSubtle();
  const salt = base64ToUint8Array(envelope.saltB64);
  const iv = base64ToUint8Array(envelope.ivB64);
  const ciphertext = base64ToUint8Array(envelope.ciphertextB64);

  const aesKey = await deriveAesGcmKey(passphrase, salt, envelope.iterations);
  try {
    const plainBuf = await subtle.decrypt(
      { name: "AES-GCM", iv },
      aesKey,
      ciphertext,
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    throw new Error("Decryption failed: invalid passphrase or corrupted backup.");
  }
}
