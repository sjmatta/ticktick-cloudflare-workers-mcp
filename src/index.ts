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
	const text =
		err instanceof TickTickError
			? `TickTick API error: ${err.status} ${err.path}\n${err.body || "(no response body)"}`
			: err instanceof Error
				? err.message
				: String(err);
	return { content: [{ type: "text" as const, text }], isError: true };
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

const taskCreateFields = {
	title: z.string().min(1),
	projectId: z.string().optional(),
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
	tags: z.array(z.string()).optional(),
};

const taskPatchFields = {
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
	tags: z.array(z.string()).optional(),
};

function summarizeError(err: unknown): string {
	if (err instanceof TickTickError) {
		return `${err.status} ${err.path}: ${err.body || "(no body)"}`;
	}
	return err instanceof Error ? err.message : String(err);
}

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
				groupId: z
					.string()
					.optional()
					.describe(
						"Folder id to nest the project under. Folders must already exist — create them in the TickTick app, then read existing groupIds from list_projects.",
					),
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
			"Update fields on an existing TickTick project. Only the fields provided are changed; the rest are preserved (the tool GETs the project first, merges your patch, then POSTs the full record).",
			{
				projectId: z.string().describe("Project id to update."),
				name: z.string().optional(),
				color: z.string().optional(),
				viewMode: z.enum(["list", "kanban", "timeline"]).optional(),
				kind: z.enum(["TASK", "NOTE"]).optional(),
				sortOrder: z.number().int().optional(),
				groupId: z
					.string()
					.optional()
					.describe(
						"Folder id to move the project into. Pass an empty string to move it to the top level.",
					),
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
				tags: z
					.array(z.string())
					.optional()
					.describe("Tag names. TickTick lowercases them on the server."),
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
			"Update fields on an existing TickTick task. Only the fields you pass are changed — the tool GETs the current task and merges your patch on top, so omitting `isAllDay`, `reminders`, `tags`, etc. leaves them intact. To explicitly clear a list field, pass `[]`.",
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
				tags: z
					.array(z.string())
					.optional()
					.describe(
						"Replaces the tag set on the task. Pass `[]` to clear all tags; omit to leave them untouched.",
					),
			},
			async ({ projectId, taskId, ...patch }) => {
				try {
					return jsonText(
						await this.client().updateTask(
							taskId,
							projectId,
							patch as Partial<Parameters<TickTickClient["createTask"]>[0]>,
						),
					);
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

		// ── Bulk ─────────────────────────────────────────────────────────────────
		// All bulk tools fan out via Promise.allSettled so one bad item never aborts
		// the batch. The response is the same shape across the three tools so the
		// model can write one branch of handling logic.
		this.server.tool(
			"bulk_create_tasks",
			"Create many TickTick tasks in a single MCP round-trip. Each task in `tasks[]` is created independently and in parallel against the TickTick API; failures are reported per-item without aborting the rest. Use this when migrating from another todo app or seeding a project.",
			{
				tasks: z
					.array(z.object(taskCreateFields))
					.min(1)
					.describe("Tasks to create. Same fields as create_task."),
			},
			async ({ tasks }) => {
				const client = this.client();
				const settled = await Promise.allSettled(
					tasks.map((t) =>
						client.createTask(t as Parameters<TickTickClient["createTask"]>[0]),
					),
				);
				const results = settled.map((r, i) =>
					r.status === "fulfilled"
						? { ok: true as const, task: r.value }
						: { ok: false as const, input: tasks[i], error: summarizeError(r.reason) },
				);
				return jsonText({
					ok: results.filter((r) => r.ok).length,
					failed: results.filter((r) => !r.ok).length,
					results,
				});
			},
		);

		this.server.tool(
			"bulk_update_tasks",
			"Apply many task updates in a single MCP round-trip. Each entry runs through the same merge-safe path as update_task. Failures are reported per-item.",
			{
				updates: z
					.array(
						z.object({
							taskId: z.string(),
							projectId: z.string(),
							patch: z.object(taskPatchFields),
						}),
					)
					.min(1),
			},
			async ({ updates }) => {
				const client = this.client();
				const settled = await Promise.allSettled(
					updates.map((u) =>
						client.updateTask(
							u.taskId,
							u.projectId,
							u.patch as Partial<Parameters<TickTickClient["createTask"]>[0]>,
						),
					),
				);
				const results = settled.map((r, i) =>
					r.status === "fulfilled"
						? { ok: true as const, task: r.value }
						: {
								ok: false as const,
								input: updates[i],
								error: summarizeError(r.reason),
							},
				);
				return jsonText({
					ok: results.filter((r) => r.ok).length,
					failed: results.filter((r) => !r.ok).length,
					results,
				});
			},
		);

		this.server.tool(
			"bulk_delete_tasks",
			"Delete many TickTick tasks in a single MCP round-trip. Irreversible. Failures are reported per-item without aborting the rest.",
			{
				items: z
					.array(
						z.object({
							taskId: z.string(),
							projectId: z.string(),
						}),
					)
					.min(1),
			},
			async ({ items }) => {
				const client = this.client();
				const settled = await Promise.allSettled(
					items.map((i) => client.deleteTask(i.projectId, i.taskId)),
				);
				const results = settled.map((r, i) =>
					r.status === "fulfilled"
						? { ok: true as const, taskId: items[i].taskId }
						: {
								ok: false as const,
								input: items[i],
								error: summarizeError(r.reason),
							},
				);
				return jsonText({
					ok: results.filter((r) => r.ok).length,
					failed: results.filter((r) => !r.ok).length,
					results,
				});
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
