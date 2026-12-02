import type { DesktopBackendResponse } from "../types/desktop";

export async function postBackend<Body>(
  path: string,
  body: Body,
  apiBaseUrl: string | undefined,
  desktopPost: ((body: Body) => Promise<DesktopBackendResponse>) | undefined,
): Promise<Response> {
  if (globalThis.location?.protocol === "file:" && apiBaseUrl === undefined && desktopPost) {
    const result = await desktopPost(body);
    return new Response(result.body.byteLength ? result.body : null, result);
  }
  const baseUrl = (apiBaseUrl ?? "").replace(/\/$/, "");
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
