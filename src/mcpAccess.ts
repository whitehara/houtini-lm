/**
 * Cloudflare Access が付与する JWT (Cf-Access-Jwt-Assertion) の検証。
 *
 * 複数の server で同じファイルをそのままコピーして使う (依存は jose だけ)。
 * 変更は正本で行い、各コピーへ反映する。
 *
 * HTTP で起動するときだけ呼び出すこと (stdio では呼ばない)。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { decodeProtectedHeader, errors, importJWK, jwtVerify } from "jose";
import type { JWK, JWTPayload } from "jose";

const MODE_ACCESS = "cloudflare-access";
const MODE_DISABLED = "disabled";
const ASSERTION_HEADER = "cf-access-jwt-assertion";
const STRIPPED_HEADERS = [ASSERTION_HEADER, "authorization"];
const JWKS_LIFESPAN_MS = 3600_000;
const JWKS_TIMEOUT_MS = 10_000;
const UNKNOWN_KID_REFRESH_INTERVAL_MS = 30_000;
// 鍵の取得に失敗した後、次に取りに行くまでの間隔 (その間はすぐ 503)
const FETCH_FAILURE_COOLDOWN_MS = 5_000;
// Access 側とこのホストの時計のずれを許容する幅
const CLOCK_SKEW_LEEWAY_SEC = 60;
const TEAM_DOMAIN_RE = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
const AUD_RE = /^[0-9a-fA-F]{64}$/;

export type AccessConfig = {
  teamDomain: string;
  audience: string;
  certsUrl: string;
  allowedEmails: ReadonlySet<string>;
};

export type AccessRequest = IncomingMessage & { accessClaims?: JWTPayload; originalUrl?: string };

export type Logger = { info(message: string): void; warn(message: string): void };

const consoleLogger: Logger = {
  info: (message) => console.error(`[mcp_access] ${message}`),
  warn: (message) => console.error(`[mcp_access] ${message}`),
};

/** 環境変数から設定を読む。null は検証の明示的な無効化。誤りは例外 (起動失敗)。 */
export function loadConfig(env: Record<string, string | undefined>): AccessConfig | null {
  const read = (name: string): string => (env[name] ?? "").trim();
  const mode = read("MCP_AUTH_MODE");
  if (mode === MODE_DISABLED) return null;
  if (mode !== MODE_ACCESS) {
    throw new Error(`MCP_AUTH_MODE must be '${MODE_ACCESS}' or '${MODE_DISABLED}'`);
  }
  for (const name of [
    "CF_ACCESS_TEAM_DOMAIN",
    "CF_ACCESS_AUD",
    "CF_ACCESS_ALLOWED_EMAILS",
    "CF_ACCESS_CERTS_URL",
  ]) {
    if (read(name).includes("[[")) throw new Error(`${name} contains an unresolved [[variable]]`);
  }
  const teamDomain = read("CF_ACCESS_TEAM_DOMAIN").replace(/\/+$/, "");
  if (!TEAM_DOMAIN_RE.test(teamDomain)) {
    throw new Error("CF_ACCESS_TEAM_DOMAIN must be 'https://<team>.cloudflareaccess.com'");
  }
  const audience = read("CF_ACCESS_AUD");
  if (!AUD_RE.test(audience)) throw new Error("CF_ACCESS_AUD must be 64 hexadecimal characters");
  const rawEmails = read("CF_ACCESS_ALLOWED_EMAILS");
  const allowedEmails = new Set(
    rawEmails
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email !== ""),
  );
  if (rawEmails !== "" && allowedEmails.size === 0) {
    throw new Error("CF_ACCESS_ALLOWED_EMAILS has no address");
  }
  const certsUrl = read("CF_ACCESS_CERTS_URL") || `${teamDomain}/cdn-cgi/access/certs`;
  if (!/^https?:\/\//.test(certsUrl)) throw new Error("CF_ACCESS_CERTS_URL must be an http(s) URL");
  return { teamDomain, audience, certsUrl, allowedEmails };
}

export class Rejected extends Error {
  status: number;
  reason: string;

  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

type Key = Awaited<ReturnType<typeof importJWK>>;

export class AccessVerifier {
  config: AccessConfig;
  private logger: Logger;
  private keys: Map<string, Key> | null = null;
  private fetchedAt = 0;
  private failedAt = Number.NEGATIVE_INFINITY;
  private lastForcedRefresh = Number.NEGATIVE_INFINITY;
  private pending: Promise<Map<string, Key>> | null = null;

  constructor(config: AccessConfig, logger: Logger = consoleLogger) {
    this.config = config;
    this.logger = logger;
    if (config.certsUrl !== `${config.teamDomain}/cdn-cgi/access/certs`) {
      logger.warn("CF_ACCESS_CERTS_URL overrides the certs URL (test only)");
    }
  }

  /** 起動時に 1 回鍵を取得し、成否だけをログに出す。失敗しても起動は続ける。 */
  async probeKeys(): Promise<void> {
    try {
      await this.fetchKeys();
      this.logger.info("Access certs fetch at startup succeeded");
    } catch (error) {
      this.logger.warn(`Access certs fetch at startup failed: ${errorName(error)}`);
    }
  }

  /** assertion ヘッダの値の一覧を検証し、claim を返す。拒否は Rejected。 */
  async verify(assertions: string[]): Promise<JWTPayload> {
    if (assertions.length === 0) throw new Rejected(403, "missing");
    if (assertions.length > 1) throw new Rejected(403, "duplicated");
    const token = assertions[0] as string;

    let header;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      throw new Rejected(403, "malformed");
    }
    const kid: unknown = header.kid;
    if (header.alg !== "RS256" || typeof kid !== "string") throw new Rejected(403, "bad_header");

    const key = await this.signingKey(kid);
    let claims: JWTPayload;
    try {
      ({ payload: claims } = await jwtVerify(token, key, {
        algorithms: ["RS256"],
        audience: this.config.audience,
        issuer: this.config.teamDomain,
        requiredClaims: ["exp", "iss", "aud"],
        clockTolerance: CLOCK_SKEW_LEEWAY_SEC,
      }));
    } catch (error) {
      if (error instanceof errors.JWTExpired) throw new Rejected(403, "expired");
      if (error instanceof errors.JWTClaimValidationFailed) {
        throw new Rejected(403, `bad_${error.claim}`);
      }
      throw new Rejected(403, "invalid");
    }

    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.iat === "number" && claims.iat > now + CLOCK_SKEW_LEEWAY_SEC) {
      throw new Rejected(403, "not_yet_valid");
    }
    if (this.config.allowedEmails.size > 0) {
      const email = claims["email"];
      if (typeof email !== "string" || !this.config.allowedEmails.has(email.toLowerCase())) {
        throw new Rejected(403, "email_not_allowed");
      }
    }
    return claims;
  }

  /**
   * kid に対応する公開鍵を返す。期限切れの鍵は、取得できなくても使わない。
   * 未知の kid による再取得は間隔を空ける (certs を叩き続けないため)。
   */
  private async signingKey(kid: string): Promise<Key> {
    let key: Key | undefined;
    try {
      for (let attempt = 0; attempt < 3 && key === undefined; attempt += 1) {
        const now = performance.now();
        if (this.keys !== null && now - this.fetchedAt < JWKS_LIFESPAN_MS) {
          key = this.keys.get(kid);
          if (key !== undefined) break;
          if (this.pending !== null) {
            key = (await this.pending).get(kid);
            continue;
          }
          if (now - this.lastForcedRefresh < UNKNOWN_KID_REFRESH_INTERVAL_MS) break;
          const fetching = this.fetchKeys();
          // 失敗直後の間隔中は取得を始めないので、その場合は枠を使わない
          if (this.pending !== null) this.lastForcedRefresh = now;
          key = (await fetching).get(kid);
        } else {
          key = (await this.fetchKeys()).get(kid);
        }
      }
    } catch (error) {
      this.logger.warn(`Access certs unavailable: ${errorName(error)}`);
      throw new Rejected(503, "certs_unavailable");
    }
    if (key === undefined) throw new Rejected(403, "unknown_kid");
    return key;
  }

  /** 取得は同時に 1 つだけ。失敗の直後は取りに行かずに失敗を返す。 */
  private fetchKeys(): Promise<Map<string, Key>> {
    if (this.pending !== null) return this.pending;
    if (performance.now() - this.failedAt < FETCH_FAILURE_COOLDOWN_MS) {
      return Promise.reject(new Error("certs fetch failed recently"));
    }
    this.pending = this.download()
      .catch((error: unknown) => {
        this.failedAt = performance.now();
        // 失敗した取得は再取得の枠を使わなかったことにする (入れ替え直後の 1 回の失敗対策)
        this.lastForcedRefresh = Number.NEGATIVE_INFINITY;
        throw error;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  private async download(): Promise<Map<string, Key>> {
    const response = await fetch(this.config.certsUrl, {
      signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`certs returned ${response.status}`);
    const body = (await response.json()) as { keys?: (JWK & { use?: string })[] };
    const keys = new Map<string, Key>();
    for (const jwk of body.keys ?? []) {
      try {
        if (jwk.kty !== "RSA" || typeof jwk.kid !== "string") continue;
        if (jwk.use !== undefined && jwk.use !== "sig") continue;
        if (jwk.alg !== undefined && jwk.alg !== "RS256") continue;
        keys.set(jwk.kid, await importJWK(jwk, "RS256"));
      } catch {
        this.logger.warn("Access certs: skipped an unusable key");
      }
    }
    if (keys.size === 0) throw new Error("certs has no signing key");
    this.keys = keys;
    this.fetchedAt = performance.now();
    return keys;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function isLoopback(address: string | undefined): boolean {
  if (address === undefined) return false;
  const plain = address.startsWith("::ffff:") ? address.slice(7) : address;
  return plain === "::1" || /^127\.\d+\.\d+\.\d+$/.test(plain);
}

/** headers と rawHeaders の両方から除く (MCP SDK は rawHeaders からも読むため)。 */
function stripHeaders(req: IncomingMessage): void {
  // headers と headersDistinct は rawHeaders から遅延生成されるので、splice の前に両方を読む
  const distinct = req.headersDistinct;
  for (const name of STRIPPED_HEADERS) {
    delete req.headers[name];
    delete distinct[name];
  }
  const kept: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i] as string;
    if (!STRIPPED_HEADERS.includes(name.toLowerCase())) {
      kept.push(name, req.rawHeaders[i + 1] as string);
    }
  }
  req.rawHeaders.splice(0, req.rawHeaders.length, ...kept);
}

function assertionValues(req: IncomingMessage): string[] {
  const values: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if ((req.rawHeaders[i] as string).toLowerCase() === ASSERTION_HEADER) {
      values.push(req.rawHeaders[i + 1] as string);
    }
  }
  return values;
}

export type GuardOptions = { healthPath?: string; logger?: Logger; probe?: boolean };

/**
 * リクエストを検証する関数を作る。true なら後段へ進める。false なら応答済み。
 * 検証した claim は req.accessClaims に入れ、Authorization と assertion は取り除く。
 * 401 と WWW-Authenticate は返さない。HTTP の upgrade (WebSocket) は呼び出し側で受け付けないこと。
 */
export function createGuard(
  config: AccessConfig,
  options: GuardOptions = {},
): (req: AccessRequest, res: ServerResponse) => Promise<boolean> {
  const logger = options.logger ?? consoleLogger;
  const verifier = new AccessVerifier(config, logger);
  if (options.probe ?? true) void verifier.probeKeys();

  return async (req, res) => {
    const assertions = assertionValues(req);
    stripHeaders(req);
    delete req.accessClaims;
    const path = (req.originalUrl ?? req.url ?? "").split("?", 1)[0];
    if (
      options.healthPath !== undefined &&
      req.method === "GET" &&
      path === options.healthPath &&
      isLoopback(req.socket.remoteAddress)
    ) {
      return true;
    }
    try {
      req.accessClaims = await verifier.verify(assertions);
      return true;
    } catch (error) {
      const rejected = error instanceof Rejected ? error : new Rejected(403, "invalid");
      logger.warn(`Access JWT rejected: ${rejected.reason}`);
      res.writeHead(rejected.status, { "content-type": "application/json" });
      res.end('{"error":"access_denied"}');
      return false;
    }
  };
}

/** 設定に従って express の middleware を作る。無効化されていれば素通しする。 */
export function accessMiddleware(
  env: Record<string, string | undefined>,
  options: GuardOptions = {},
): (req: AccessRequest, res: ServerResponse, next: (error?: unknown) => void) => void {
  const config = loadConfig(env);
  if (config === null) {
    (options.logger ?? consoleLogger).warn(
      "MCP_AUTH_MODE=disabled: Access JWT verification is OFF",
    );
    return (_req, _res, next) => next();
  }
  const guard = createGuard(config, options);
  return (req, res, next) => {
    guard(req, res).then((passed) => {
      if (passed) next();
    }, next);
  };
}
