// OpenRouter app attribution: without HTTP-Referer the activity dashboard
// shows usage as "Unknown app". Referer is the app identity, so prod and
// local are distinct apps (ventprime.md vs localhost) told apart by the
// title suffix. `hidden` keeps the app out of public rankings/marketplace
// while attribution still shows in this account's own activity; it only
// takes effect on the request that first creates the app.
export function openRouterAttributionHeaders(): Record<string, string> {
  const prod = process.env.NODE_ENV === "production";
  const referer =
    (process.env.APP_PUBLIC_URL || "").replace(/\/$/, "") ||
    (prod ? "https://ventprime.md" : "http://localhost:3000");
  const titleBase = process.env.OPENROUTER_APP_TITLE || "VentPrime Consultant";
  return {
    "HTTP-Referer": referer,
    "X-OpenRouter-Title": `${titleBase} (${prod ? "prod" : "local"})`,
    "X-OpenRouter-App-Visibility": "hidden",
  };
}
