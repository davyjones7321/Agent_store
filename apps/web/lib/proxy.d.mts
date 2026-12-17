export function allowsProxy(method: string,path: string): boolean;
export function forward(request: Request,segments: string[]): Promise<Response>;
