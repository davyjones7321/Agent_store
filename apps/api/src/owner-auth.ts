import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import type { JsonWebKey } from "node:crypto";
import { ApiError, seal, unseal } from "./db.js";

const sessionCookie = "__Host-agent_owner";
const loginCookie = "__Host-agent_login";
const loginAge = 300;
const sessionAge = 1800;
const random = () => randomBytes(32).toString("base64url");
const seconds = () => Math.floor(Date.now() / 1000);
const invalid = () => new ApiError(401, "invalid_owner_session", "Sign in with the owner identity.");
const same = (left: string, right: string) => timingSafeEqual(
  createHash("sha256").update(left).digest(), createHash("sha256").update(right).digest());

export type OwnerSession = { sub: string; csrf: string; exp: number; authTime: number };
export interface OwnerIdentity {
  session(request: Request): OwnerSession;
  checkCsrf(request: Request, session: OwnerSession): void;
  start(): Response;
  callback(request: Request): Promise<Response>;
  logout(): Response;
}
type Configuration = {
  origin: string; issuer: string; authorize: string; token: string; jwks: string;
  clientId: string; clientSecret: string; secret: Buffer;
};
type Login = { state: string; verifier: string; nonce: string; exp: number };

export class OidcOwner implements OwnerIdentity {
  private readonly callbackUrl: string;
  constructor(private readonly config: Configuration) {
    for (const value of [config.origin,config.issuer,config.authorize,config.token,config.jwks]) {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("Invalid OIDC URL");
    }
    if (new URL(config.origin).origin !== config.origin) throw new Error("Invalid dashboard origin");
    this.callbackUrl = config.origin + "/auth/callback";
  }

  private cookie(name: string, value: string, age: number) {
    return name + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + age;
  }

  private encode(name: string, payload: object) {
    return seal(this.config.secret,name,Buffer.from(JSON.stringify(payload))).toString("base64url");
  }

  private read<T extends { exp: number }>(request: Request, name: string): T {
    const prefix = name + "=";
    const value = request.headers.get("cookie")?.split(/;\s*/).find(cookie => cookie.startsWith(prefix))?.slice(prefix.length);
    if (!value || !/^[\w-]{40,4096}$/.test(value)) throw invalid();
    try {
      const data = JSON.parse(unseal(this.config.secret,name,Buffer.from(value,"base64url")).toString("utf8")) as T;
      if (data.exp > seconds()) return data;
    } catch { /* Invalid session. */ }
    throw invalid();
  }

  session(request: Request) { return this.read<OwnerSession>(request,sessionCookie); }

  checkCsrf(request: Request, session: OwnerSession) {
    if (request.headers.get("origin") !== this.config.origin ||
        !same(request.headers.get("x-csrf-token") ?? "",session.csrf)) {
      throw new ApiError(403,"invalid_csrf","The request could not be verified.");
    }
  }

  start() {
    const login: Login = { state: random(),verifier: random(),nonce: random(),exp: seconds() + loginAge };
    const url = new URL(this.config.authorize);
    for (const [name,value] of Object.entries({
      response_type: "code",client_id: this.config.clientId,scope: "openid",redirect_uri: this.callbackUrl,
      state: login.state,nonce: login.nonce,code_challenge_method: "S256",max_age: "0",
      code_challenge: createHash("sha256").update(login.verifier).digest("base64url"),
    })) url.searchParams.set(name,value);
    return new Response(null,{ status: 303,headers: {
      Location: url.href,"Set-Cookie": this.cookie(loginCookie,this.encode(loginCookie,login),loginAge),
      "Cache-Control": "no-store","Referrer-Policy": "no-referrer",
    } });
  }

  async callback(request: Request) {
    const login = this.read<Login>(request,loginCookie);
    const query = new URL(request.url).searchParams;
    const code = query.get("code");
    if (!code || query.has("error") || !same(query.get("state") ?? "",login.state) ||
      (query.has("iss") && query.get("iss") !== this.config.issuer)) throw invalid();
    const form = new URLSearchParams({
      grant_type: "authorization_code",code,code_verifier: login.verifier,redirect_uri: this.callbackUrl,
    });
    const encoded = (value: string) => new URLSearchParams({ value }).toString().slice("value=".length);
    const response = await fetch(this.config.token,{
      method: "POST",body: form,redirect: "error",signal: AbortSignal.timeout(10_000),
      headers: { Authorization: "Basic " + Buffer.from(encoded(this.config.clientId) + ":" + encoded(this.config.clientSecret)).toString("base64") },
    });
    if (!response.ok) throw invalid();
    const { id_token: idToken } = await response.json() as { id_token?: unknown };
    if (typeof idToken !== "string" || idToken.length > 16_384) throw invalid();
    const session = await this.identity(idToken,login.nonce);
    const headers = new Headers({ Location: "/owner","Cache-Control": "no-store","Referrer-Policy": "no-referrer" });
    headers.append("Set-Cookie",this.cookie(loginCookie,"",0));
    headers.append("Set-Cookie",this.cookie(sessionCookie,this.encode(sessionCookie,session),sessionAge));
    return new Response(null,{ status: 303,headers });
  }

  private async identity(token: string, nonce: string): Promise<OwnerSession> {
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(part => !/^[\w-]+$/.test(part))) throw invalid();
    try {
      const [header,body,signature] = parts as [string,string,string];
      const json = (part: string) => JSON.parse(Buffer.from(part,"base64url").toString("utf8"));
      const jwt = json(header) as { alg?: string; kid?: string; crit?: unknown };
      if (jwt.alg !== "RS256" || typeof jwt.kid !== "string" || jwt.crit !== undefined) throw invalid();
      const response = await fetch(this.config.jwks,{ redirect: "error",signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw invalid();
      type SigningKey = JsonWebKey & { kid?: string; alg?: string; use?: string };
      const { keys } = await response.json() as { keys: SigningKey[] };
      const key = keys.find(candidate => candidate.kid === jwt.kid && candidate.kty === "RSA" &&
        (!candidate.use || candidate.use === "sig") && (!candidate.alg || candidate.alg === "RS256"));
      if (!key || !verify("RSA-SHA256",Buffer.from(header + "." + body),createPublicKey({ key,format: "jwk" }),
        Buffer.from(signature,"base64url"))) throw invalid();
      const claims = json(body) as {
        iss?: string; aud?: string | string[]; azp?: string; nonce?: string; sub?: string;
        exp?: number; nbf?: number; iat?: number; auth_time?: number;
      };
      const at = seconds();
      const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (claims.iss !== this.config.issuer || !audience.includes(this.config.clientId) ||
          (audience.length > 1 && claims.azp !== this.config.clientId) ||
          (claims.azp !== undefined && claims.azp !== this.config.clientId) || claims.nonce !== nonce ||
          typeof claims.sub !== "string" || claims.sub.length < 1 || claims.sub.length > 255 ||
          typeof claims.exp !== "number" || claims.exp <= at || typeof claims.iat !== "number" || claims.iat > at + 30 ||
          (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > at)) ||
          typeof claims.auth_time !== "number" || claims.auth_time > at + 30 || claims.auth_time < at - loginAge) throw invalid();
      return { sub: claims.sub,csrf: random(),exp: Math.min(at + sessionAge,claims.exp),authTime: claims.auth_time };
    } catch { throw invalid(); }
  }

  logout() {
    return new Response(null,{ status: 204,headers: { "Set-Cookie": this.cookie(sessionCookie,"",0),"Cache-Control": "no-store" } });
  }
}
