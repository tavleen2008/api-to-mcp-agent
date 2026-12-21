
export interface SimplifiedEndpoint {
  method: 'GET';
  path: string;
  summary: string;
  parameters: Array<{
    name: string;
    in: string;
    required: boolean;
    type: string;
    description: string;
  }>;
}

export interface IngestedSpec {
  title: string;
  baseUrl: string;
  endpoints: SimplifiedEndpoint[];
}

export async function ingestOpenApi(specUrl: string): Promise<IngestedSpec> {
  const res = await fetch(specUrl);
  if (!res.ok) throw new Error(`Failed to fetch OpenAPI spec: HTTP ${res.status}`);
  const spec = (await res.json()) as any;

  // Base URL nikalna (OpenAPI 3.x servers[] ya Swagger 2.0 host/basePath)
  let baseUrl =
    spec.servers?.[0]?.url ||
    (spec.host ? `https://${spec.host}${spec.basePath || ''}` : '');

  // Resolve relative base URLs like "/api/v3" against the spec URL's origin
  if (baseUrl.startsWith('/')) {
    baseUrl = new URL(baseUrl, specUrl).toString().replace(/\/$/, '');
  }

  const endpoints: SimplifiedEndpoint[] = [];

  for (const [path, methods] of Object.entries(spec.paths || {})) {
    const getOp = (methods as any)?.get;
    if (!getOp) continue; // Read-only default: sirf GET endpoints

    const parameters = (getOp.parameters || []).map((p: any) => ({
      name: p.name,
      in: p.in, // 'query' ya 'path'
      required: Boolean(p.required),
      type: p.schema?.type || p.type || 'string',
      description: p.description || '',
    }));

    endpoints.push({
      method: 'GET',
      path,
      summary: getOp.summary || getOp.description || '',
      parameters,
    });
  }

  return {
    title: spec.info?.title || 'Unknown API',
    baseUrl,
    endpoints: endpoints.slice(0, 15), // Pehle 15 endpoints taaki prompt light rahe
  };
}
