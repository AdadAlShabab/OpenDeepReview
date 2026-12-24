export const ALLOWED_LLM_HOSTS = [
  "generativelanguage.googleapis.com",
  "openrouter.ai",
  "api.groq.com",
  "api.cerebras.ai",
  "api.mistral.ai",
  "integrate.api.nvidia.com",
  "api.sambanova.ai",
] as const;

export const SCHOLAR_PROVIDERS = {
  openalex: "https://api.openalex.org",
  crossref: "https://api.crossref.org",
  s2: "https://api.semanticscholar.org",
  arxiv: "https://export.arxiv.org",
} as const;

export type ScholarProvider = keyof typeof SCHOLAR_PROVIDERS;

export const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MB
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_RATE_LIMIT_BUCKETS = 10_000;

const ALLOWED_LLM_HOST_SET = new Set<string>(ALLOWED_LLM_HOSTS);

const ALLOWED_LLM_REQUEST_HEADERS = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "content-type",
  "accept",
  "http-referer",
  "x-title",
] as const;

const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, X-API-Key, X-Goog-API-Key, X-Target-URL, HTTP-Referer, X-Title, Accept";

export interface ProxyConfigEnv {
  ALLOWED_ORIGINS?: string;
  ALLOW_LOCALHOST_CORS?: string;
  PROXY_RATE_LIMIT_RPM?: string;
  CROSSREF_MAILTO?: string;
}

export type TargetUrlValidationResult =
  | { ok: true; url: URL }
  | { ok: false; status: 400 | 403; error: string };

export interface LogPayloadInput {
  route: string;
  targetUrl?: string | URL | null;
  status: number;
  durationMs: number;
  bytesOut?: number;
}

export interface SanitizedLogPayload {
  event: "proxy_request";
  route: string;
  targetHost: string;
  status: number;
  durationMs: number;
  bytesOut: number;
}

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 4 MB limit");
    this.name = "BodyTooLargeError";
  }
}

// Bounded in-isolate sliding-window rate limiter keyed by cf-connecting-ip.
const ipWindowMap = new Map<string, number[]>();

function isIpLiteralHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  // IPv6 literal in brackets
  if (lower.startsWith("[") || lower.includes(":")) {
    return true;
  }
  // Dotted-quad IPv4
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) {
    return true;
  }
  // Single integer / hex / octal IPv4 forms (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(lower)) {
    return true;
  }
  return false;
}

function hasPathTraversal(rawPath: string): boolean {
  if (rawPath.includes("\\")) {
    return true;
  }
  // Check raw segments as well as up to 2 URI-decoding passes to catch %2e%2e / %252e%252e
  let current = rawPath;
  for (let pass = 0; pass < 3; pass += 1) {
    const segments = current.split("/");
    for (const seg of segments) {
      if (seg === ".." || seg === ".") {
        return true;
      }
    }
    try {
      const decoded = decodeURIComponent(current);
      if (decoded.includes("\\")) {
        return true;
      }
      if (decoded === current) {
        break;
      }
      current = decoded;
    } catch {
      return true;
    }
  }
  return false;
}

function extractRawAuthorityAndPath(rawUrl: string): { authority: string; path: string } | null {
  const schemeIdx = rawUrl.indexOf("://");
  if (schemeIdx === -1) {
    return null;
  }
  const afterScheme = rawUrl.slice(schemeIdx + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  if (pathStart === -1) {
    return { authority: afterScheme, path: "/" };
  }
  const authority = afterScheme.slice(0, pathStart);
  const rest = afterScheme.slice(pathStart);
  const queryOrHashStart = rest.search(/[?#]/);
  const path = queryOrHashStart === -1 ? rest : rest.slice(0, queryOrHashStart);
  return { authority, path };
}

export function validateTargetUrl(rawUrl: string): TargetUrlValidationResult {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { ok: false, status: 400, error: "Missing X-Target-URL header" };
  }
  const trimmed = rawUrl.trim();
  if (/[\r\n\t\s]/.test(trimmed)) {
    return { ok: false, status: 400, error: "Invalid whitespace in target URL" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, status: 400, error: "Invalid X-Target-URL" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, status: 403, error: "Only HTTPS target URLs are allowed" };
  }

  const rawParts = extractRawAuthorityAndPath(trimmed);
  if (!rawParts) {
    return { ok: false, status: 400, error: "Invalid target URL authority" };
  }

  if (parsed.username !== "" || parsed.password !== "" || rawParts.authority.includes("@")) {
    return { ok: false, status: 403, error: "Userinfo is not allowed in target URL" };
  }

  // Reject explicit port overrides including :443 in raw authority
  if (parsed.port !== "" || /:\d+$/.test(rawParts.authority) || rawParts.authority.includes(":")) {
    return { ok: false, status: 403, error: "Port overrides are not allowed in target URL" };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname === "" || hostname.endsWith(".")) {
    return { ok: false, status: 403, error: "Invalid target hostname" };
  }

  if (isIpLiteralHostname(hostname)) {
    return { ok: false, status: 403, error: "IP address literals are not allowed" };
  }

  if (!ALLOWED_LLM_HOST_SET.has(hostname)) {
    return { ok: false, status: 403, error: "Target host is not in the allowlist" };
  }

  if (hasPathTraversal(rawParts.path) || hasPathTraversal(parsed.pathname)) {
    return { ok: false, status: 400, error: "Path traversal is not allowed" };
  }

  return { ok: true, url: parsed };
}

export function sanitizeLogPayload(input: LogPayloadInput): SanitizedLogPayload {
  let targetHost = "self";
  if (input.targetUrl instanceof URL) {
    targetHost = input.targetUrl.hostname.toLowerCase() || "invalid";
  } else if (typeof input.targetUrl === "string" && input.targetUrl.length > 0) {
    try {
      targetHost = new URL(input.targetUrl).hostname.toLowerCase() || "invalid";
    } catch {
      targetHost = "invalid";
    }
  }

  const durationMs =
    Number.isFinite(input.durationMs) && input.durationMs >= 0 ? Math.round(input.durationMs) : 0;
  const bytesOut =
    typeof input.bytesOut === "number" && Number.isFinite(input.bytesOut) && input.bytesOut >= 0
      ? Math.trunc(input.bytesOut)
      : 0;

  return {
    event: "proxy_request",
    route: input.route,
    targetHost,
    status: input.status,
    durationMs,
    bytesOut,
  };
}

function isOriginAllowed(origin: string, env: ProxyConfigEnv): boolean {
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  if (originUrl.origin !== origin) {
    return false;
  }

  const allowLocalhost = (env.ALLOW_LOCALHOST_CORS ?? "true") === "true";
  if (
    allowLocalhost &&
    originUrl.protocol === "http:" &&
    (originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1")
  ) {
    return true;
  }

  const configured = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  return configured.includes(origin);
}

function buildCorsHeaders(origin: string | null): Headers {
  const headers = new Headers();
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
  headers.set("Access-Control-Max-Age", "86400");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  corsOrigin: string | null,
  extraHeaders?: Record<string, string>
): Response {
  const headers = buildCorsHeaders(corsOrigin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function checkRateLimit(
  request: Request,
  env: ProxyConfigEnv
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const rawRpm = env.PROXY_RATE_LIMIT_RPM;
  const rpm = rawRpm === undefined || rawRpm === "" ? 120 : Number(rawRpm);
  if (!Number.isFinite(rpm) || rpm <= 0) {
    return { allowed: true };
  }

  const clientIp = request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;

  if (ipWindowMap.size > MAX_RATE_LIMIT_BUCKETS) {
    for (const [ip, stamps] of ipWindowMap.entries()) {
      const recent = stamps.filter((ts) => ts > windowStart);
      if (recent.length === 0) {
        ipWindowMap.delete(ip);
      } else {
        ipWindowMap.set(ip, recent);
      }
      if (ipWindowMap.size <= MAX_RATE_LIMIT_BUCKETS) {
        break;
      }
    }
    if (ipWindowMap.size > MAX_RATE_LIMIT_BUCKETS) {
      const oldestKey = ipWindowMap.keys().next().value;
      if (oldestKey !== undefined) {
        ipWindowMap.delete(oldestKey);
      }
    }
  }

  const existing = ipWindowMap.get(clientIp) ?? [];
  const active = existing.filter((ts) => ts > windowStart);

  if (active.length >= rpm) {
    ipWindowMap.set(clientIp, active);
    const oldestInWindow = active[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldestInWindow + RATE_LIMIT_WINDOW_MS - now) / 1000)
    );
    return { allowed: false, retryAfterSeconds };
  }

  active.push(now);
  ipWindowMap.set(clientIp, active);
  return { allowed: true };
}

function joinTargetUrl(baseUrl: URL, suffixPath: string, incomingSearchParams: URLSearchParams): URL {
  const joined = new URL(baseUrl.toString());
  if (suffixPath.length > 0 && suffixPath !== "/") {
    const basePath = joined.pathname === "/" ? "" : joined.pathname.replace(/\/+$/, "");
    const cleanSuffix = suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`;
    joined.pathname = `${basePath}${cleanSuffix}`;
  }
  for (const [key, value] of incomingSearchParams.entries()) {
    joined.searchParams.append(key, value);
  }
  return joined;
}

function createMeteredBodyStream(
  body: ReadableStream<Uint8Array>,
  abortController: AbortController
): ReadableStream<Uint8Array> {
  let totalBytes = 0;
  const meter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        const err = new BodyTooLargeError();
        abortController.abort(err);
        controller.error(err);
        return;
      }
      controller.enqueue(chunk);
    },
  });
  return body.pipeThrough(meter);
}

function copyUpstreamResponseHeaders(
  upstreamHeaders: Headers,
  corsOrigin: string | null
): Headers {
  const headers = new Headers();
  upstreamHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === "set-cookie" ||
      lower === "access-control-allow-origin" ||
      lower === "access-control-allow-methods" ||
      lower === "access-control-allow-headers" ||
      lower === "access-control-allow-credentials" ||
      lower === "access-control-max-age"
    ) {
      return;
    }
    headers.set(key, value);
  });
  const corsHeaders = buildCorsHeaders(corsOrigin);
  corsHeaders.forEach((value, key) => {
    headers.set(key, value);
  });
  return headers;
}

function emitLog(input: LogPayloadInput): void {
  console.log(JSON.stringify(sanitizeLogPayload(input)));
}

function extractRawRequestPath(requestUrl: string): string {
  const parts = extractRawAuthorityAndPath(requestUrl);
  return parts ? parts.path : "/";
}

async function handleLlmProxy(
  request: Request,
  url: URL,
  corsOrigin: string | null,
  startedAt: number
): Promise<Response> {
  const route = url.pathname;
  if (request.method !== "POST") {
    emitLog({ route, status: 405, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Method not allowed; use POST" }, 405, corsOrigin, {
      Allow: "POST, OPTIONS",
    });
  }

  const rawRequestPath = extractRawRequestPath(request.url);
  if (hasPathTraversal(rawRequestPath) || hasPathTraversal(url.pathname)) {
    emitLog({ route, status: 400, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Path traversal is not allowed" }, 400, corsOrigin);
  }

  const rawTarget = request.headers.get("x-target-url") ?? "";
  const validation = validateTargetUrl(rawTarget);
  if (!validation.ok) {
    emitLog({ route, targetUrl: rawTarget || null, status: validation.status, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: validation.error }, validation.status, corsOrigin);
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmedLength)) {
      emitLog({ route, targetUrl: validation.url, status: 400, durationMs: Date.now() - startedAt });
      return jsonResponse({ error: "Invalid Content-Length header" }, 400, corsOrigin);
    }
    if (Number(trimmedLength) > MAX_BODY_BYTES) {
      await request.body?.cancel();
      emitLog({ route, targetUrl: validation.url, status: 413, durationMs: Date.now() - startedAt });
      return jsonResponse({ error: "Request body exceeds 4 MB limit" }, 413, corsOrigin);
    }
  }

  const suffixPath = url.pathname.slice("/v1/proxy/llm".length);
  const upstreamUrl = joinTargetUrl(validation.url, suffixPath, url.searchParams);

  const forwardHeaders = new Headers();
  for (const headerName of ALLOWED_LLM_REQUEST_HEADERS) {
    const value = request.headers.get(headerName);
    if (value !== null) {
      forwardHeaders.set(headerName, value);
    }
  }

  const abortController = new AbortController();
  const meteredBody = request.body
    ? createMeteredBodyStream(request.body, abortController)
    : undefined;

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(upstreamUrl.toString(), {
      method: "POST",
      headers: forwardHeaders,
      body: meteredBody,
      redirect: "manual",
      signal: abortController.signal,
    });
  } catch (err) {
    if (err instanceof BodyTooLargeError || abortController.signal.reason instanceof BodyTooLargeError) {
      emitLog({ route, targetUrl: upstreamUrl, status: 413, durationMs: Date.now() - startedAt });
      return jsonResponse({ error: "Request body exceeds 4 MB limit" }, 413, corsOrigin);
    }
    emitLog({ route, targetUrl: upstreamUrl, status: 502, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Upstream request failed" }, 502, corsOrigin);
  }

  if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
    await upstreamResponse.body?.cancel();
    emitLog({ route, targetUrl: upstreamUrl, status: 502, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Upstream redirect rejected" }, 502, corsOrigin);
  }

  const bytesOut = Number(upstreamResponse.headers.get("content-length")) || 0;
  emitLog({
    route,
    targetUrl: upstreamUrl,
    status: upstreamResponse.status,
    durationMs: Date.now() - startedAt,
    bytesOut,
  });

  const responseHeaders = copyUpstreamResponseHeaders(upstreamResponse.headers, corsOrigin);
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

async function handleScholarProxy(
  request: Request,
  url: URL,
  env: ProxyConfigEnv,
  corsOrigin: string | null,
  startedAt: number
): Promise<Response> {
  const route = url.pathname;
  if (request.method !== "GET") {
    emitLog({ route, status: 405, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Method not allowed; use GET" }, 405, corsOrigin, {
      Allow: "GET, OPTIONS",
    });
  }

  const rawRequestPath = extractRawRequestPath(request.url);
  if (hasPathTraversal(rawRequestPath) || hasPathTraversal(url.pathname)) {
    emitLog({ route, status: 400, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Path traversal is not allowed" }, 400, corsOrigin);
  }

  const rest = url.pathname.slice("/v1/proxy/scholar/".length);
  const slashIdx = rest.indexOf("/");
  const providerKey = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const suffixPath = slashIdx === -1 ? "/" : rest.slice(slashIdx);

  if (!Object.prototype.hasOwnProperty.call(SCHOLAR_PROVIDERS, providerKey)) {
    emitLog({ route, status: 400, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Unknown scholar provider" }, 400, corsOrigin);
  }

  const provider = providerKey as ScholarProvider;
  const baseUrl = new URL(SCHOLAR_PROVIDERS[provider]);
  const upstreamUrl = joinTargetUrl(baseUrl, suffixPath, url.searchParams);

  const crossrefMailto = (env.CROSSREF_MAILTO ?? "").trim();
  if (provider === "crossref" && crossrefMailto.length > 0 && !upstreamUrl.searchParams.has("mailto")) {
    upstreamUrl.searchParams.set("mailto", crossrefMailto);
  }

  const forwardHeaders = new Headers();
  const acceptHeader = request.headers.get("accept");
  if (acceptHeader !== null) {
    forwardHeaders.set("accept", acceptHeader);
  }
  if (provider === "s2") {
    const s2ApiKey = request.headers.get("x-api-key");
    if (s2ApiKey !== null) {
      forwardHeaders.set("x-api-key", s2ApiKey);
    }
  }

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(upstreamUrl.toString(), {
      method: "GET",
      headers: forwardHeaders,
      redirect: "manual",
    });
  } catch {
    emitLog({ route, targetUrl: upstreamUrl, status: 502, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Upstream scholar request failed" }, 502, corsOrigin);
  }

  if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
    await upstreamResponse.body?.cancel();
    emitLog({ route, targetUrl: upstreamUrl, status: 502, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Upstream redirect rejected" }, 502, corsOrigin);
  }

  const bytesOut = Number(upstreamResponse.headers.get("content-length")) || 0;
  emitLog({
    route,
    targetUrl: upstreamUrl,
    status: upstreamResponse.status,
    durationMs: Date.now() - startedAt,
    bytesOut,
  });

  const responseHeaders = copyUpstreamResponseHeaders(upstreamResponse.headers, corsOrigin);
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

export async function handleProxyRequest(
  request: Request,
  env: ProxyConfigEnv
): Promise<Response> {
  const startedAt = Date.now();
  const url = new URL(request.url);
  const route = url.pathname;

  const originHeader = request.headers.get("origin");
  if (originHeader !== null && !isOriginAllowed(originHeader, env)) {
    emitLog({ route, status: 403, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Origin not allowed" }, 403, null);
  }

  const corsOrigin = originHeader;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: buildCorsHeaders(corsOrigin),
    });
  }

  const rateResult = checkRateLimit(request, env);
  if (!rateResult.allowed) {
    emitLog({ route, status: 429, durationMs: Date.now() - startedAt });
    return jsonResponse({ error: "Rate limit exceeded" }, 429, corsOrigin, {
      "Retry-After": String(rateResult.retryAfterSeconds),
    });
  }

  if (route === "/v1/proxy/health") {
    if (request.method !== "GET") {
      emitLog({ route, status: 405, durationMs: Date.now() - startedAt });
      return jsonResponse({ error: "Method not allowed; use GET" }, 405, corsOrigin, {
        Allow: "GET, OPTIONS",
      });
    }
    const payload = {
      ok: true,
      allowedLlmHosts: [...ALLOWED_LLM_HOSTS],
      scholarProviders: Object.keys(SCHOLAR_PROVIDERS),
    };
    const response = jsonResponse(payload, 200, corsOrigin);
    emitLog({
      route,
      status: 200,
      durationMs: Date.now() - startedAt,
      bytesOut: JSON.stringify(payload).length,
    });
    return response;
  }

  if (route === "/v1/proxy/llm" || route.startsWith("/v1/proxy/llm/")) {
    return handleLlmProxy(request, url, corsOrigin, startedAt);
  }

  if (route.startsWith("/v1/proxy/scholar/")) {
    return handleScholarProxy(request, url, env, corsOrigin, startedAt);
  }

  emitLog({ route, status: 404, durationMs: Date.now() - startedAt });
  return jsonResponse({ error: "Not found" }, 404, corsOrigin);
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    return handleProxyRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
