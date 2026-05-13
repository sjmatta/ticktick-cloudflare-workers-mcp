import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import { TickTickClient, TickTickError, type ChecklistItem } from "./clients/ticktick";
import { TickTickHandler } from "./ticktick-handler";
import type { Props } from "./types";

function jsonText(value: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function errorText(err: unknown) {
	const msg =
		err instanceof TickTickError
			? err.message
			: err instanceof Error
				? err.message
				: String(err);
	return { content: [{ type: "text" as const, text: `Error: ${msg}` }], isError: true };
}

// Priority enum — TickTick rejects 2 and 4.
const priority = z
	.union([z.literal(0), z.literal(1), z.literal(3), z.literal(5)])
	.describe("Priority: 0 None, 1 Low, 3 Medium, 5 High. Other values are invalid.");

const ticktickDate = z
	.string()
	.describe(
		"Date in TickTick format yyyy-MM-dd'T'HH:mm:ssZ, e.g. 2026-05-13T17:00:00+0000.",
	);

const checklistItemSchema = z.object({
	title: z.string(),
	status: z
		.union([z.literal(0), z.literal(1)])
		.optional()
		.describe("0 normal, 1 completed."),
	isAllDay: z.boolean().optional(),
	startDate: z.string().optional(),
	timeZone: z.string().optional(),
	sortOrder: z.number().int().optional(),
});

export class TickTickMCP extends McpAgent<Env, Record<string, never>, Props> {
	server = new McpServer({
		name: "ticktick-mcp",
		version: "1.0.0",
	});

	private client(): TickTickClient {
		return new TickTickClient(this.props!.accessToken);
	}

	async init() {
		// Owner lock — enforced at the OAuth callback too, but re-check here so that
		// pre-existing grants get killed when the allowlist hash is rotated.
		const owner = (this.env.OWNER_ACCESS_TOKEN_HASH ?? "").trim();
		if (owner && this.props?.tokenHash !== owner) {
			this.server.tool(
				"access_denied",
				"This MCP instance is locked to a different TickTick account. Reconnect with the owner account.",
				{},
				async () => ({
					content: [
						{
							type: "text" as const,
							text: "Access denied: this TickTick MCP is locked to a different account.",
						},
					],
					isError: true,
				}),
			);
			return;
		}

		// ── Projects ────────────────────────────────────────────────────────────
		this.server.tool(
			"list_projects",
			"List all of the user's TickTick projects (lists). The Inbox appears as a project whose id is prefixed with `inbox`. Returns id, name, color, kind (TASK or NOTE), viewMode, sortOrder, closed, groupId, permission.",
			{},
			async () => {
				try {
					return jsonText(await this.client().listProjects());
				} catch (err) {
					return errorText(err);
				}
			},
		);

		this.server.tool(
			"get_project",
			"Get a TickTick project together with all its tasks and (kanban) columns. Prefer this over list_projects + get_task when the user wants the contents of a list.",
			{
				projectId: z
					.string()
					.describe(
						"Project id from list_projects, or `inbox<numericId>` for the Inbox.",
					),
			},
			async ({ projectId }) => {
				try {
					return jsonText(await this.client().getProjectData(projectId));
				} catch (err) {
					return errorText(err);
				}
			},
		);

		this.server.tool(
			"create_project",
			"Create a new TickTick project (list). Returns the created project including its generated id.",
			{
				name: z.string().min(1).describe("Project name (required)."),
				color: z.string().optional().describe("Hex color like '#F18181'."),
				viewMode: z
					.enum(["list", "kanban", "timeline"])
					.optional()
					.describe("Default view (omit to use TickTick default)."),
				kind: z
					.enum(["TASK", "NOTE"])
					.optional()
					.describe("'TASK' for a task list, 'NOTE' for a notes project."),
				sortOrder: z
					.number()
					.int()
					.optional()
					.describe("Sort order among projects (int64)."),
			},
			async (input) => {
				try {
					return jsonText(await this.client().createProject(input));
				} catch (err) {
					return errorText(err);
				}
			},
		);

		this.server.tool(
			"update_project",
			"Update fields on an existing TickTick project. Only the fields provided are changed.",
			{
				projectId: z.string().describe("Project id to update."),
				name: z.string().optional(),
				color: z.string().optional(),
				viewMode: z.enum(["list", "kanban", "timeline"]).optional(),
				kind: z.enum(["TASK", "NOTE"]).optional(),
				sortOrder: z.number().int().optional(),
			},
			async ({ projectId, ...body }) => {
				try {
					return jsonText(await this.client().updateProject(projectId, body));
				} catch (err) {
					return errorText(err);
				}
			},
		);

		this.server.tool(
			"delete_project",
			"Delete a TickTick project. Irreversible — confirm with the user first.",
			{
				projectId: z.string().describe("Project id to delete."),
			},
			async ({ projectId }) => {
				try {
					await this.client().deleteProject(projectId);
					return {
						content: [
							{ type: "text" as const, text: `Deleted project ${projectId}.` },
						],
					};
				} catch (err) {
					return errorText(err);
				}
			},
		);

		// ── Tasks ───────────────────────────────────────────────────────────────
		this.server.tool(
			"get_task",
			"Get a single task by its project id and task id.",
			{
				projectId: z.string(),
				taskId: z.string(),
			},
			async ({ projectId, taskId }) => {
				try {
					return jsonText(await this.client().getTask(projectId, taskId));
				} catch (err) {
					return errorText(err);
				}
			},
		);

		this.server.tool(
			"create_task",
			"Create a new TickTick task. If projectId is omitted, the task lands in the Inbox.",
			{
				title: z.string().min(1).describe("Task title (required)."),
				projectId: z
					.string()
					.optional()
					.describe("Project id (omit for Inbox)."),
				content: z
					.string()
					.optional()
					.describe("Task content/body (plain or markdown)."),
				desc: z.string().optional().describe("Short description."),
				isAllDay: z.boolean().optional(),
				startDate: ticktickDate.optional(),
				dueDate: ticktickDate.optional(),
				timeZone: z
					.string()
					.optional()
					.describe("IANA timezone like America/New_York."),
				reminders: z
					.array(z.string())
					.optional()
					.describe(
						'iCalendar TRIGGER strings, e.g. ["TRIGGER:P0DT9H0M0S","TRIGGER:PT0S"].',
					),
				repeatFlag: z
					.string()
					.optional()
					.describe("RRULE, e.g. RRULE:FREQ=DAILY;INTERVAL=1."),
				priority: priority.optional(),
				sortOrder: z.number().int().optional(),
				items: z
					.array(checklistItemSchema)
					.optional()
					.describe("Checklist items."),
			},
			async (input) => {
				try {
					return jsonText(
						await this.client().createTask(
							input as Parameters<TickTickClient["createTask"]>[0],
						),
					);
				} catch (err) {
					return errorText(err);
				}
			},
		);

		this.server.tool(
			"update_task",
			"Update fields on an existing TickTick task. The TickTick API requires both id and projectId in the body — this tool injects them from the path args.",
			{
				projectId: z.string().describe("Current project id of the task."),
				taskId: z.string().describe("Task id to update."),
				title: z.string().optional(),
				content: z.string().optional(),
				desc: z.string().optional(),
				isAllDay: z.boolean().optional(),
				startDate: ticktickDate.optional(),
				dueDate: ticktickDate.optional(),
				timeZone: z.string().optional(),
				reminders: z.array(z.string()).optional(),
				repeatFlag: z.string().optional(),
				priority: priority.optional(),
				sortOrder: z.number().int().optional(),
				items: z.array(checklistItemSchema).optional(),
			},
			async ({ projectId, taskId, ...rest }) => {
				try {
					const body = {
						...(rest as Record<string, unknown>),
						id: taskId,
						projectId,
					} as Parameters<TickTickClient["updateTask"]>[1];
					return jsonText(await this.client().updateTask(taskId, body));
				} catch (err) {
					return errorText(err);
				}
			},
		);

		this.server.tool(
			"complete_task",
			"Mark a TickTick task as complete.",
			{
				projectId: z.string(),
				taskId: z.string(),
			},
			async ({ projectId, taskId }) => {
				try {
					await this.client().completeTask(projectId, taskId);
					return {
						content: [
							{ type: "text" as const, text: `Completed task ${taskId}.` },
						],
					};
				} catch (err) {
					return errorText(err);
				}
			},
		);

		this.server.tool(
			"delete_task",
			"Delete a TickTick task. Irreversible.",
			{
				projectId: z.string(),
				taskId: z.string(),
			},
			async ({ projectId, taskId }) => {
				try {
					await this.client().deleteTask(projectId, taskId);
					return {
						content: [
							{ type: "text" as const, text: `Deleted task ${taskId}.` },
						],
					};
				} catch (err) {
					return errorText(err);
				}
			},
		);
	}
}

export type { ChecklistItem };

export default new OAuthProvider({
	apiHandler: TickTickMCP.serve("/mcp"),
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: TickTickHandler as any,
	tokenEndpoint: "/token",
});
