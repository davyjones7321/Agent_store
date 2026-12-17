import { forward } from "../../../lib/proxy.mjs";

async function handler(request: Request, context: { params: Promise<{ action: string }> }) {
  return forward(request,["auth",(await context.params).action]);
}

export { handler as GET, handler as POST };
