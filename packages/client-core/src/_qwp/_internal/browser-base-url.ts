/**
 * The URL a browser resolves a relative URL against, as its WebSocket
 * constructor and fetch() do: the base URL of the document, which a `<base>`
 * element sets and a `srcdoc` frame takes from the page around it, or the URL
 * of a worker, which has no document. Undefined outside a browser, where a
 * relative URL has nothing to resolve against.
 */
export function qwpBrowserBaseUrl(): string | undefined {
  const scope = globalThis as typeof globalThis & {
    document?: { baseURI?: string };
    location?: { href?: string };
  };
  return scope.document?.baseURI ?? scope.location?.href;
}
