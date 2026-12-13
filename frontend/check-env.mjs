const {
  RAILWAY_ENVIRONMENT_NAME: environment,
  RAILWAY_PUBLIC_DOMAIN: host,
  VITE_GAME_API_BASE_URL: api,
} = process.env;

// Only the production build may address the production API. The develop
// browser uses its own origin so Secure, SameSite=Lax cookies keep working.
const valid = environment === "production"
  ? api === "https://api.a-lonely-green-slime.com"
  : environment === "develop" && /^[a-z0-9-]+\.up\.railway\.app$/.test(host)
    && api === `https://${host}`;

if (!valid) {
  throw new Error("Check RAILWAY_ENVIRONMENT_NAME, RAILWAY_PUBLIC_DOMAIN and VITE_GAME_API_BASE_URL.");
}
