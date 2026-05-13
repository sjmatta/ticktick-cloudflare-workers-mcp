import { env } from "cloudflare:workers";
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import type { Props } from "./types";
import {
	addApprovedClient,
	bindStateToSession,
	createOAuthState,
	generateCSRFProtection,
	isClientApproved,
	OAuthError,
	renderApprovalDialog,
	validateCSRFToken,
	validateOAuthState,
} from "./workers-oauth-utils";

const TICKTICK_AUTHORIZE_URL = "https://ticktick.com/oauth/authorize";
const TICKTICK_TOKEN_URL = "https://ticktick.com/oauth/token";
const TICKTICK_SCOPES = "tasks:read tasks:write";

const app = new Hono<{ Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers } }>();

async function sha256Hex(input: string): Promise<string> {
	const data = new TextEncoder().encode(input);
	const digest = await crypto.subtle.digest("SHA-256", data);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

interface TickTickTokenResponse {
	access_token: string;
	expires_in: number;
	token_type: string;
	scope?: string;
	refresh_token?: string;
}

async function exchangeCodeForToken(
	code: string,
	redirectUri: string,
): Promise<TickTickTokenResponse> {
	const basic = btoa(`${env.TICKTICK_CLIENT_ID}:${env.TICKTICK_CLIENT_SECRET}`);
	const body = new URLSearchParams({
		code,
		grant_type: "authorization_code",
		scope: TICKTICK_SCOPES,
		redirect_uri: redirectUri,
	});

	const res = await fetch(TICKTICK_TOKEN_URL, {
		method: "POST",
		headers: {
			Authorization: `Basic ${basic}`,
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: body.toString(),
	});

	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`TickTick token exchange ${res.status}: ${text}`);
	}
	return (await res.json()) as TickTickTokenResponse;
}

async function redirectToTickTick(
	request: Request,
	stateToken: string,
	headers: Record<string, string> = {},
) {
	const upstream = new URL(TICKTICK_AUTHORIZE_URL);
	upstream.searchParams.set("client_id", env.TICKTICK_CLIENT_ID);
	upstream.searchParams.set("redirect_uri", new URL("/callback", request.url).href);
	upstream.searchParams.set("scope", TICKTICK_SCOPES);
	upstream.searchParams.set("state", stateToken);
	upstream.searchParams.set("response_type", "code");

	return new Response(null, {
		headers: { ...headers, location: upstream.href },
		status: 302,
	});
}

app.get("/authorize", async (c) => {
	const oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
	const { clientId } = oauthReqInfo;
	if (!clientId) {
		return c.text("Invalid request", 400);
	}

	if (await isClientApproved(c.req.raw, clientId, env.COOKIE_ENCRYPTION_KEY)) {
		const { stateToken } = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie: sessionBindingCookie } = await bindStateToSession(stateToken);
		return redirectToTickTick(c.req.raw, stateToken, {
			"Set-Cookie": sessionBindingCookie,
		});
	}

	const { token: csrfToken, setCookie } = generateCSRFProtection();

	return renderApprovalDialog(c.req.raw, {
		client: await c.env.OAUTH_PROVIDER.lookupClient(clientId),
		csrfToken,
		server: {
			description:
				"Connect Claude to your TickTick account. Claude will be able to read and modify your tasks and lists.",
			logo: "https://ticktick.com/favicon.ico",
			name: "TickTick MCP",
		},
		setCookie,
		state: { oauthReqInfo },
	});
});

app.post("/authorize", async (c) => {
	try {
		const formData = await c.req.raw.formData();
		validateCSRFToken(formData, c.req.raw);

		const encodedState = formData.get("state");
		if (!encodedState || typeof encodedState !== "string") {
			return c.text("Missing state in form data", 400);
		}

		let state: { oauthReqInfo?: AuthRequest };
		try {
			state = JSON.parse(atob(encodedState));
		} catch (_e) {
			return c.text("Invalid state data", 400);
		}

		if (!state.oauthReqInfo || !state.oauthReqInfo.clientId) {
			return c.text("Invalid request", 400);
		}

		const approvedClientCookie = await addApprovedClient(
			c.req.raw,
			state.oauthReqInfo.clientId,
			c.env.COOKIE_ENCRYPTION_KEY,
		);

		const { stateToken } = await createOAuthState(state.oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie: sessionBindingCookie } = await bindStateToSession(stateToken);

		const headers = new Headers();
		headers.append("Set-Cookie", approvedClientCookie);
		headers.append("Set-Cookie", sessionBindingCookie);

		return redirectToTickTick(c.req.raw, stateToken, Object.fromEntries(headers));
	} catch (error: any) {
		console.error("POST /authorize error:", error);
		if (error instanceof OAuthError) {
			return error.toResponse();
		}
		return c.text(`Internal server error: ${error.message}`, 500);
	}
});

app.get("/callback", async (c) => {
	let oauthReqInfo: AuthRequest;
	let clearSessionCookie: string;

	try {
		const result = await validateOAuthState(c.req.raw, c.env.OAUTH_KV);
		oauthReqInfo = result.oauthReqInfo;
		clearSessionCookie = result.clearCookie;
	} catch (error: any) {
		if (error instanceof OAuthError) {
			return error.toResponse();
		}
		return c.text("Internal server error", 500);
	}

	if (!oauthReqInfo.clientId) {
		return c.text("Invalid OAuth request data", 400);
	}

	const code = c.req.query("code");
	const ticktickError = c.req.query("error");

	if (ticktickError) {
		return c.html(
			`<!DOCTYPE html><html><body><h1>TickTick rejected authorization</h1><p>${ticktickError}</p></body></html>`,
			400,
		);
	}
	if (!code) {
		return c.text("Missing code", 400);
	}

	let tokenResponse: TickTickTokenResponse;
	try {
		tokenResponse = await exchangeCodeForToken(code, new URL("/callback", c.req.url).href);
	} catch (error: any) {
		console.error("Token exchange failed:", error);
		return c.html(
			`<!DOCTYPE html><html><body><h1>Authentication failed</h1><p>${error.message}</p></body></html>`,
			500,
		);
	}

	const tokenHash = await sha256Hex(tokenResponse.access_token);

	// Single-user lock: bootstrap on first auth, strict match thereafter.
	const owner = (c.env.OWNER_ACCESS_TOKEN_HASH ?? "").trim();
	if (!owner) {
		console.log(`[BOOTSTRAP] owner_access_token_hash = ${tokenHash}`);
		console.log(
			"[BOOTSTRAP] Copy the above value into wrangler.jsonc vars.OWNER_ACCESS_TOKEN_HASH and redeploy to lock the server.",
		);
	} else if (tokenHash !== owner) {
		console.warn("[AUTH] Rejected unauthorized TickTick account (hash mismatch).");
		return c.html(
			`<!DOCTYPE html><html><head><title>Access Restricted</title>
<style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1.5rem;line-height:1.55;color:#222}h1{color:#b00020}</style>
</head><body>
<h1>Access Restricted</h1>
<p>This TickTick MCP instance is private and locked to a single TickTick account.</p>
</body></html>`,
			403,
		);
	}

	const props: Props = {
		accessToken: tokenResponse.access_token,
		refreshToken: tokenResponse.refresh_token,
		accessTokenExpiresAt: Date.now() + tokenResponse.expires_in * 1000,
		tokenHash,
	};

	const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
		metadata: { label: "TickTick MCP" },
		props: props as unknown as Record<string, unknown>,
		request: oauthReqInfo,
		scope: oauthReqInfo.scope,
		userId: tokenHash,
	});

	const headers = new Headers({ Location: redirectTo });
	if (clearSessionCookie) {
		headers.set("Set-Cookie", clearSessionCookie);
	}

	return new Response(null, { status: 302, headers });
});

export { app as TickTickHandler };
