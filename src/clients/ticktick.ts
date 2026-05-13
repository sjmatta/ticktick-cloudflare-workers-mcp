const BASE = 'https://api.ticktick.com/open/v1'

export interface Project {
	id: string
	name: string
	color?: string
	sortOrder?: number
	closed?: boolean
	groupId?: string
	viewMode?: 'list' | 'kanban' | 'timeline'
	permission?: 'read' | 'write' | 'comment'
	kind?: 'TASK' | 'NOTE'
}

export interface ChecklistItem {
	id?: string
	title: string
	status?: 0 | 1
	completedTime?: string
	isAllDay?: boolean
	sortOrder?: number
	startDate?: string
	timeZone?: string
}

export interface Task {
	id: string
	projectId: string
	title: string
	content?: string
	desc?: string
	isAllDay?: boolean
	startDate?: string
	dueDate?: string
	timeZone?: string
	reminders?: string[]
	repeatFlag?: string
	priority?: 0 | 1 | 3 | 5
	status?: 0 | 2
	completedTime?: string
	sortOrder?: number
	items?: ChecklistItem[]
	tags?: string[]
}

export interface Column {
	id: string
	projectId: string
	name: string
	sortOrder?: number
}

export interface ProjectData {
	project: Project
	tasks: Task[]
	columns?: Column[]
}

export interface CreateProjectBody {
	name: string
	color?: string
	sortOrder?: number
	viewMode?: 'list' | 'kanban' | 'timeline'
	kind?: 'TASK' | 'NOTE'
	groupId?: string
}

export type UpdateProjectBody = Partial<CreateProjectBody>

export interface CreateTaskBody {
	projectId?: string
	title: string
	content?: string
	desc?: string
	isAllDay?: boolean
	startDate?: string
	dueDate?: string
	timeZone?: string
	reminders?: string[]
	repeatFlag?: string
	priority?: 0 | 1 | 3 | 5
	sortOrder?: number
	items?: ChecklistItem[]
	tags?: string[]
}

export interface UpdateTaskBody extends Partial<CreateTaskBody> {
	id: string
	projectId: string
}

export class TickTickError extends Error {
	constructor(
		public readonly status: number,
		public readonly path: string,
		public readonly body: string,
	) {
		super(`TickTick ${path} → ${status}: ${body}`)
	}
}

export class TickTickClient {
	constructor(private readonly accessToken: string) {}

	private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
		const res = await fetch(`${BASE}${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${this.accessToken}`,
				'Content-Type': 'application/json',
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		})
		if (!res.ok) {
			const text = await res.text().catch(() => '')
			throw new TickTickError(res.status, path, text)
		}
		if (res.status === 204) return undefined as T
		const text = await res.text()
		if (!text) return undefined as T
		return JSON.parse(text) as T
	}

	listProjects() {
		return this.req<Project[]>('GET', '/project')
	}
	getProject(id: string) {
		return this.req<Project>('GET', `/project/${id}`)
	}
	getProjectData(id: string) {
		return this.req<ProjectData>('GET', `/project/${id}/data`)
	}
	createProject(body: CreateProjectBody) {
		return this.req<Project>('POST', '/project', body)
	}
	async updateProject(id: string, patch: UpdateProjectBody): Promise<Project> {
		const current = await this.getProject(id)
		const merged = { ...current, ...patch, id }
		return this.req<Project>('POST', `/project/${id}`, merged)
	}
	deleteProject(id: string) {
		return this.req<void>('DELETE', `/project/${id}`)
	}

	getTask(projectId: string, taskId: string) {
		return this.req<Task>('GET', `/project/${projectId}/task/${taskId}`)
	}
	createTask(body: CreateTaskBody) {
		return this.req<Task>('POST', '/task', body)
	}
	async updateTask(taskId: string, projectId: string, patch: Partial<CreateTaskBody>): Promise<Task> {
		const current = await this.getTask(projectId, taskId)
		const merged = { ...current, ...patch, id: taskId, projectId }
		return this.req<Task>('POST', `/task/${taskId}`, merged)
	}
	completeTask(projectId: string, taskId: string) {
		return this.req<void>('POST', `/project/${projectId}/task/${taskId}/complete`)
	}
	deleteTask(projectId: string, taskId: string) {
		return this.req<void>('DELETE', `/project/${projectId}/task/${taskId}`)
	}
}
