// JSON Web Tokens signed with WebCrypto: ES256 for APNs' provider token, RS256 for Google's OAuth2
// assertion (contracts §179.5). No library: both are a header, claims and one `subtle.sign`.

export type JwtAlg = "ES256" | "RS256";

export function base64url(input: string | ArrayBuffer | Uint8Array): string {
  const bytes =
    typeof input === "string"
      ? Buffer.from(input, "utf8")
      : Buffer.from(input instanceof ArrayBuffer ? new Uint8Array(input) : input);
  return bytes.toString("base64url");
}

/** The DER inside a PEM block (`-----BEGIN PRIVATE KEY-----` …): an Apple `.p8` or a Google key. */
export function pemToDer(pem: string): Uint8Array<ArrayBuffer> {
  const b64 = pem.replace(/-----(BEGIN|END)[^-]*-----/g, "").replace(/\s+/g, "");
  if (b64.length === 0) throw new Error("empty PEM");
  return new Uint8Array(Buffer.from(b64, "base64"));
}

/** Imports a PKCS #8 private key for signing; throws when the key is not of the algorithm's kind. */
export function importSigningKey(alg: JwtAlg, pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "pkcs8",
    pemToDer(pem),
    alg === "ES256"
      ? { name: "ECDSA", namedCurve: "P-256" }
      : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/**
 * `header.claims.signature`, base64url each. WebCrypto's ECDSA signature is the raw `r || s` of 64
 * bytes, which is what JWS wants for ES256 (no DER to unwrap).
 */
export async function signJwt(
  alg: JwtAlg,
  key: CryptoKey,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): Promise<string> {
  const input = `${base64url(JSON.stringify({ alg, ...header }))}.${base64url(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign(
    alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(input),
  );
  return `${input}.${base64url(signature)}`;
}
