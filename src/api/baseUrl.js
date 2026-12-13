// Keep the existing public site working during the Vercel rollback window.
function defaultOrigin(host) {
  if (host === "localhost" || host === "127.0.0.1") return "http://localhost:8000";
  if (host === "a-lonely-green-slime.com" || host === "www.a-lonely-green-slime.com") {
    return "https://api.a-lonely-green-slime.com";
  }
  return "";
}

export const API_BASE_URL = import.meta.env?.VITE_GAME_API_BASE_URL || defaultOrigin(window.location.hostname);
