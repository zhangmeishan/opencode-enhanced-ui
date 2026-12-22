import type { SessionPanelRef, WorkspaceRef } from "../bridge/types"
import type { SessionInfo } from "./sdk"

export async function openWorkspaceSession(workspace: WorkspaceRef, input: {
  refresh(): Promise<readonly SessionInfo[] | undefined>
  remembered?: string
  canOpen(): boolean
  create(): Promise<SessionInfo>
  open(ref: SessionPanelRef, title: string): Promise<void>
}) {
  const sessions = await input.refresh()
  if (!sessions || !input.canOpen()) return
  const session = sessions.find(item => item.id === input.remembered) ?? sessions[0] ?? await input.create()
  if (input.canOpen()) await input.open({ ...workspace, sessionId: session.id }, session.title)
}
