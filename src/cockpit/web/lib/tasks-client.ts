/**
 * tasks-client — typed fetcher for the cockpit's `/api/tasks` list endpoint.
 *
 * The count hooks (useReadyCount, useWorkLoopCounts, useTaskBacklogCounts)
 * share this fetch and keep only their own status-counting logic.
 *
 * Builds `?project=` by hand rather than going through `apiFetch`: `apiFetch`
 * appends the persisted project, which would change which project param is sent.
 */

export interface TaskListItem {
  id: string;
  title: string;
  status: string;
}

export interface TaskListResponse {
  tasks: TaskListItem[];
}

export async function fetchTaskList(queryParam?: { project: string }): Promise<TaskListItem[]> {
  const qs = queryParam ? `?project=${encodeURIComponent(queryParam.project)}` : "";
  const res = await fetch(`/api/tasks${qs}`);
  if (!res.ok) throw new Error(`tasks API: ${res.status}`);
  const body = (await res.json()) as TaskListResponse;
  return body.tasks;
}
