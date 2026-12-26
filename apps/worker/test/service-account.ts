/** A throwaway key pair made for each test run. */
export const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
export const keys = (await crypto.subtle.generateKey({ ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"])) as CryptoKeyPair;
const pkcs8 = (await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer;
const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(pkcs8))).replace(/.{64}/g, "$&\n")}\n-----END PRIVATE KEY-----\n`;
export const GOOGLE_SERVICE_ACCOUNT = JSON.stringify({ client_email: "sync@p.iam.gserviceaccount.com", private_key: pem });
