const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const paths = {
  GET: new RegExp("^v1/(?:account(?:/session)?|keys|orders(?:/" + uuid + ")?|usage|runs/" + uuid + ")$","i"),
  POST: new RegExp("^v1/(?:keys|orders(?:/" + uuid + "/refund-requests)?|runs/" + uuid + "/disputes)$","i"),
  PATCH: new RegExp("^v1/(?:account/spend-policy|keys/" + uuid + ")$","i"),
  DELETE: new RegExp("^v1/(?:keys|runs|uploads)/" + uuid + "$","i"),
};
const auth = { GET: new Set(["login","callback"]), POST: new Set(["logout"]) };

export function allowsProxy(method, path) {
  if (path.startsWith("auth/")) return auth[method]?.has(path.slice(5)) ?? false;
  return paths[method]?.test(path) ?? false;
}

export async function forward(request, segments) {
  const path = segments.join("/");
  if (segments.some(segment => !/^[\w-]+$/.test(segment)) || !allowsProxy(request.method,path)) {
    return new Response(null,{ status:404 });
  }
  try {
    const upstream = new URL(process.env.AGENT_STORE_API_ORIGIN ?? "http://127.0.0.1:3000");
    if (upstream.origin !== upstream.href.slice(0,-1) || upstream.username || upstream.password ||
        (upstream.protocol !== "https:" && upstream.origin !== "http://127.0.0.1:" + upstream.port)) {
      throw new Error("Invalid API origin");
    }
    upstream.pathname = "/" + path;
    upstream.search = new URL(request.url).search;
    const headers = new Headers();
    for (const name of ["cookie","origin","content-type","idempotency-key","x-account-id","x-csrf-token"]) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name,value);
    }
    const response = await fetch(upstream,{
      method:request.method,headers,redirect:"manual",cache:"no-store",signal:AbortSignal.timeout(20_000),
      ...(request.body && { body:request.body,duplex:"half" }),
    });
    const result = new Headers({ "Cache-Control":"no-store","Referrer-Policy":"no-referrer" });
    for (const name of ["content-type","content-disposition","location","x-next-cursor","retry-after"]) {
      const value = response.headers.get(name);
      if (value !== null) result.set(name,value);
    }
    for (const cookie of response.headers.getSetCookie()) result.append("Set-Cookie",cookie);
    return new Response(response.body,{ status:response.status,headers:result });
  } catch {
    return Response.json({ error:{ message:"The owner service is temporarily unavailable." } },{
      status:503,headers:{ "Cache-Control":"no-store" },
    });
  }
}
