import { forward } from "../../../lib/proxy.mjs";

async function handler(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return forward(request,(await context.params).path);
}

export { handler as GET,handler as POST,handler as PATCH,handler as DELETE };
