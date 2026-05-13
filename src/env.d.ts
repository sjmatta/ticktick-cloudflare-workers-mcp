// Augment the auto-generated Env interface with our secrets.
// `wrangler types` only emits vars and bindings declared in wrangler.jsonc,
// not secrets uploaded via `wrangler secret put`.
declare global {
	namespace Cloudflare {
		interface Env {
			TICKTICK_CLIENT_ID: string;
			TICKTICK_CLIENT_SECRET: string;
			COOKIE_ENCRYPTION_KEY: string;
		}
	}
}

export {};
