import type { ApprovalInfo } from '@shared/types'
import { useApp } from '../store'
import { TerminalIcon } from './icons'

/** Path of `cwd` relative to the project, for display. */
export function relativeCwd(cwd: string, workspace: string | null): string {
  if (!workspace || cwd === workspace) return 'the project folder'
  return cwd.startsWith(`${workspace}/`) ? cwd.slice(workspace.length + 1) : cwd
}

/** Asks the user whether the agent may run a shell command. */
export function ApprovalCard({ approval }: { approval: ApprovalInfo }) {
  const workspace = useApp((state) => state.workspace)
  const respond = useApp((state) => state.respondApproval)

  return (
    <div className="approval" role="group" aria-label="Command approval">
      <div className="approval-title">
        {approval.background ? 'The agent wants to start a command that keeps running' : 'The agent wants to run a command'}
      </div>
      <pre className="command-block">{approval.command}</pre>
      <div className="approval-meta">Runs in {relativeCwd(approval.cwd, workspace)}</div>
      <div className="approval-actions">
        <button type="button" className="button primary" onClick={() => respond(approval.id, 'run')}>
          Run
        </button>
        <button type="button" className="button" onClick={() => respond(approval.id, 'reject')}>
          Reject
        </button>
        {approval.allowPrefix && (
          <button
            type="button"
            className="button"
            title={`Run this now, and from now on run every command in this project that starts with "${approval.allowPrefix}" without asking. You can undo this in Settings.`}
            onClick={() => respond(approval.id, 'always')}
          >
            Always allow <code>{approval.allowPrefix}</code>
          </button>
        )}
        <span className="spacer" />
        <button
          type="button"
          className="button ghost"
          title="Run this command yourself in the Mac Terminal app instead. The agent will not see its output."
          onClick={() => respond(approval.id, 'terminal')}
        >
          <TerminalIcon size={14} />
          Open in Terminal
        </button>
      </div>
    </div>
  )
}
