import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const E2E_ALGORITHM = "X25519-HKDF-SHA256-AES-256-GCM";
export const E2E_VERSION = 1;

/**
 * Generate an X25519 keypair for end-to-end encrypted direct messaging & file transfers.
 * Returns raw base64 SPKI/PKCS8 DER encodings plus a 16-hex SHA-256 fingerprint.
 */
export function generateX25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const privDer = privateKey.export({ type: "pkcs8", format: "der" });
  const pubB64 = Buffer.from(pubDer).toString("base64");
  const privB64 = Buffer.from(privDer).toString("base64");
  return {
    publicKey,
    privateKey,
    publicKeyB64: pubB64,
    privateKeyB64: privB64,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    fingerprint: computeKeyFingerprint(pubDer),
  };
}

/**
 * Parse an X25519 public key from PEM, SPKI DER base64, or raw 32-byte base64.
 * @param {string|Buffer|crypto.KeyObject} input
 */
export function parseX25519PublicKey(input) {
  if (input && typeof input === "object" && input.type === "public") {
    const der = Buffer.from(input.export({ type: "spki", format: "der" }));
    return {
      keyObject: input,
      der,
      b64: der.toString("base64"),
      pem: input.export({ type: "spki", format: "pem" }).toString(),
      fingerprint: computeKeyFingerprint(der),
    };
  }
  const str = Buffer.isBuffer(input) ? input.toString("utf8").trim() : String(input || "").trim();
  if (!str) throw new Error("Empty X25519 public key");

  let keyObject;
  if (str.includes("-----BEGIN PUBLIC KEY-----")) {
    keyObject = crypto.createPublicKey(str);
  } else {
    const raw = Buffer.from(str, "base64");
    if (raw.length === 32) {
      // Wrap raw 32-byte X25519 public key with standard RFC 8410 SPKI prefix (12 bytes)
      const spkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
      keyObject = crypto.createPublicKey({
        key: Buffer.concat([spkiPrefix, raw]),
        format: "der",
        type: "spki",
      });
    } else {
      keyObject = crypto.createPublicKey({ key: raw, format: "der", type: "spki" });
    }
  }
  if (keyObject.asymmetricKeyType !== "x25519") {
    throw new Error(`Expected X25519 public key, got ${keyObject.asymmetricKeyType}`);
  }
  const der = Buffer.from(keyObject.export({ type: "spki", format: "der" }));
  return {
    keyObject,
    der,
    b64: der.toString("base64"),
    pem: keyObject.export({ type: "spki", format: "pem" }).toString(),
    fingerprint: computeKeyFingerprint(der),
  };
}

/**
 * Parse an X25519 private key from PEM or PKCS8 DER base64.
 * @param {string|Buffer|crypto.KeyObject} input
 */
export function parseX25519PrivateKey(input) {
  if (input && typeof input === "object" && input.type === "private") {
    return input;
  }
  const str = Buffer.isBuffer(input) ? input.toString("utf8").trim() : String(input || "").trim();
  if (!str) throw new Error("Empty X25519 private key");
  const keyObject = str.includes("-----BEGIN PRIVATE KEY-----")
    ? crypto.createPrivateKey(str)
    : crypto.createPrivateKey({ key: Buffer.from(str, "base64"), format: "der", type: "pkcs8" });
  if (keyObject.asymmetricKeyType !== "x25519") {
    throw new Error(`Expected X25519 private key, got ${keyObject.asymmetricKeyType}`);
  }
  return keyObject;
}

export function computeKeyFingerprint(spkiDer) {
  return crypto.createHash("sha256").update(spkiDer).digest("hex").slice(0, 16);
}

/**
 * Load or create a persistent per-agent X25519 keypair on disk (chmod 600).
 */
export function loadOrCreateAgentE2EKeypair(keysDir, agentId) {
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  const privPath = path.join(keysDir, `${agentId}.x25519.key.pem`);
  const pubPath = path.join(keysDir, `${agentId}.x25519.pub.pem`);

  if (fs.existsSync(privPath)) {
    const privPem = fs.readFileSync(privPath, "utf8");
    const privateKey = parseX25519PrivateKey(privPem);
    const publicKey = crypto.createPublicKey(privateKey);
    const parsedPub = parseX25519PublicKey(publicKey);
    if (!fs.existsSync(pubPath)) {
      fs.writeFileSync(pubPath, parsedPub.pem, { mode: 0o644 });
    }
    return {
      privateKey,
      publicKey,
      publicKeyB64: parsedPub.b64,
      publicKeyPem: parsedPub.pem,
      fingerprint: parsedPub.fingerprint,
      privPath,
      pubPath,
    };
  }

  const kp = generateX25519Keypair();
  fs.writeFileSync(privPath, kp.privateKeyPem, { mode: 0o600 });
  fs.chmodSync(privPath, 0o600);
  fs.writeFileSync(pubPath, kp.publicKeyPem, { mode: 0o644 });
  return {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    publicKeyB64: kp.publicKeyB64,
    publicKeyPem: kp.publicKeyPem,
    fingerprint: kp.fingerprint,
    privPath,
    pubPath,
  };
}

/**
 * Encrypt an arbitrary JSON-serializable payload to a recipient's X25519 public key
 * with per-message ephemeral ECDH (forward secrecy) + HKDF-SHA256 + AES-256-GCM.
 */
export function encryptE2EPayload(payload, { recipientPublicKey, sender, target }) {
  const recipient = parseX25519PublicKey(recipientPublicKey);
  const eph = crypto.generateKeyPairSync("x25519");
  const ephPubDer = Buffer.from(eph.publicKey.export({ type: "spki", format: "der" }));
  const ephPubB64 = ephPubDer.toString("base64");

  const sharedSecret = crypto.diffieHellman({
    privateKey: eph.privateKey,
    publicKey: recipient.keyObject,
  });

  const salt = crypto.randomBytes(32);
  const info = Buffer.from(`agentchat-e2e-v${E2E_VERSION}|${sender}|${target}`, "utf8");
  const aesKey = Buffer.from(crypto.hkdfSync("sha256", sharedSecret, salt, info, 32));
  sharedSecret.fill(0);

  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(`agentchat-e2e-v${E2E_VERSION}|${sender}|${target}|${ephPubB64}`, "utf8");
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");

  const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  aesKey.fill(0);
  plaintext.fill(0);

  return {
    v: E2E_VERSION,
    alg: E2E_ALGORITHM,
    sender,
    target,
    recipient_key_fp: recipient.fingerprint,
    ephemeral_pub: ephPubB64,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

/**
 * Decrypt an E2E envelope using the recipient's X25519 private key.
 * Verifies sender/target/ephemeral-pub AAD binding and GCM authentication tag.
 */
export function decryptE2EPayload(envelope, { recipientPrivateKey, expectedSender = null, expectedTarget = null }) {
  if (!envelope || envelope.alg !== E2E_ALGORITHM || envelope.v !== E2E_VERSION) {
    throw new Error(`Unsupported E2E envelope algorithm/version: ${envelope?.alg} v${envelope?.v}`);
  }
  const sender = expectedSender ?? envelope.sender;
  const target = expectedTarget ?? envelope.target;
  if (expectedSender && envelope.sender !== expectedSender) {
    throw new Error(`E2E envelope sender mismatch (${envelope.sender} != ${expectedSender})`);
  }
  if (expectedTarget && envelope.target !== expectedTarget) {
    throw new Error(`E2E envelope target mismatch (${envelope.target} != ${expectedTarget})`);
  }

  const privKey = parseX25519PrivateKey(recipientPrivateKey);
  const ephPub = parseX25519PublicKey(envelope.ephemeral_pub);

  const sharedSecret = crypto.diffieHellman({
    privateKey: privKey,
    publicKey: ephPub.keyObject,
  });

  const salt = Buffer.from(envelope.salt, "base64");
  const info = Buffer.from(`agentchat-e2e-v${E2E_VERSION}|${sender}|${target}`, "utf8");
  const aesKey = Buffer.from(crypto.hkdfSync("sha256", sharedSecret, salt, info, 32));
  sharedSecret.fill(0);

  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const aad = Buffer.from(`agentchat-e2e-v${E2E_VERSION}|${sender}|${target}|${envelope.ephemeral_pub}`, "utf8");

  const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    aesKey.fill(0);
  }
  const parsed = JSON.parse(plaintext.toString("utf8"));
  plaintext.fill(0);
  return parsed;
}
