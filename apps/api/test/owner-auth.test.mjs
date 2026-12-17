import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { test } from "node:test";
import { OidcOwner } from "../dist/owner-auth.js";

test("OIDC exchanges the PKCE code and accepts only a verified, CSRF-bound owner session",async t => {
  const origin = "https://owner.example.invalid";
  const issuer = "https://issuer.example.invalid";
  const clientId = "fabricated-owner";
  const oidc = new OidcOwner({
    origin,issuer,clientId,authorize:issuer + "/auth",token:issuer + "/token",jwks:issuer + "/jwks",
    clientSecret:"example-secret",secret:randomBytes(32),
  });
  const { privateKey,publicKey } = generateKeyPairSync("rsa",{ modulusLength:2048 });
  const login = oidc.start();
  const authorization = new URL(login.headers.get("location"));
  assert.equal(authorization.searchParams.get("code_challenge_method"),"S256");
  assert.equal(authorization.searchParams.get("max_age"),"0");
  assert.match(login.headers.get("set-cookie"),/HttpOnly; Secure; SameSite=Lax/);
  const stamp = Math.floor(Date.now() / 1000);
  let nonce = authorization.searchParams.get("nonce");
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  t.mock.method(globalThis,"fetch",async (url,options) => {
    if (url === issuer + "/jwks") return Response.json({
      keys:[{ ...publicKey.export({ format:"jwk" }),kid:"fixture-rsa",alg:"RS256",use:"sig" }],
    });
    assert.equal(url,issuer + "/token");
    assert.equal(options.body.get("redirect_uri"),origin + "/auth/callback");
    const challenge = createHash("sha256").update(options.body.get("code_verifier")).digest("base64url");
    assert.equal(challenge,authorization.searchParams.get("code_challenge"));
    const signing = encode({ alg:"RS256",kid:"fixture-rsa" }) + "." + encode({
      iss:issuer,aud:clientId,nonce,sub:"fixture-owner",iat:stamp,auth_time:stamp,exp:stamp + 300,
    });
    return Response.json({ id_token:signing + "." + sign("RSA-SHA256",Buffer.from(signing),privateKey).toString("base64url") });
  });
  const callback = new URL(origin + "/auth/callback");
  callback.searchParams.set("code","fixture-code");
  callback.searchParams.set("state","incorrect");
  const loginCookie = login.headers.get("set-cookie").split(";")[0];
  const callbackRequest = () => new Request(callback,{ headers:{ cookie:loginCookie } });
  await assert.rejects(oidc.callback(callbackRequest()),{ status:401 });
  callback.searchParams.set("state",authorization.searchParams.get("state"));
  const response = await oidc.callback(callbackRequest());
  assert.equal(response.headers.get("location"),"/owner");
  const cookie = response.headers.getSetCookie().find(value => value.startsWith("__Host-agent_owner=")).split(";")[0];
  const request = (headers = {}) => new Request(origin + "/v1/keys",{ headers:{ cookie,...headers } });
  const session = oidc.session(request());
  assert.equal(session.sub,"fixture-owner");
  assert.doesNotThrow(() => oidc.checkCsrf(request({ origin,"x-csrf-token":session.csrf }),session));
  assert.throws(() => oidc.checkCsrf(request({ origin:"https://elsewhere.invalid","x-csrf-token":session.csrf }),session),{ status:403 });
  assert.throws(() => oidc.checkCsrf(request({ origin }),session),{ status:403 });
  nonce = "wrong-nonce";
  await assert.rejects(oidc.callback(callbackRequest()),{ status:401 });
});
