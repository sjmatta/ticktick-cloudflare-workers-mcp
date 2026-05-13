// Props attached to the Claude-side OAuth grant by completeAuthorization().
// Stored encrypted in the issued bearer token and re-injected as `this.props`
// on every MCP request handled by McpAgent.
export type Props = {
	accessToken: string;
	refreshToken?: string;
	accessTokenExpiresAt: number;
	tokenHash: string;
	[key: string]: unknown;
};
