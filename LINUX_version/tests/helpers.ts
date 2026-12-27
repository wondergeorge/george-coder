import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProcessManager } from '../src/main/agent/processes'
import type { ShellApproval, ToolContext } from '../src/main/agent/tools/types'
import type { ImageRef, ToolItem } from '../src/shared/types'

/** A fresh temporary folder (canonical path) that is removed by `cleanup`. */
export function tempDir(prefix = 'lc-test-'): { dir: string; cleanup: () => void } {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export interface TestContext extends ToolContext {
  /** Paths passed to recordBeforeWrite, in order. */
  recorded: string[]
  /** Commands that went through requestApproval. */
  approvalsAsked: string[]
  patches: Partial<ToolItem>[]
}

export function makeContext(
  workspace: string,
  options: { approval?: ShellApproval; webSearch?: (query: string, apiKey?: string) => Promise<{ title: string; url: string; snippet: string }[]> } = {}
): TestContext {
  const recorded: string[] = []
  const approvalsAsked: string[] = []
  const patches: Partial<ToolItem>[] = []
  return {
    workspace,
    signal: new AbortController().signal,
    processes: new ProcessManager(async () => process.env),
    tempDir: path.join(workspace, '.tmp-test'),
    recorded,
    approvalsAsked,
    patches,
    recordBeforeWrite: async (absPath) => {
      recorded.push(absPath)
    },
    requestApproval: async ({ command }) => {
      approvalsAsked.push(command)
      return options.approval ?? 'run'
    },
    patchItem: (patch) => {
      patches.push(patch)
    },
    saveImage: async (): Promise<ImageRef> => ({ id: 'test.png', mime: 'image/png' }),
    index: null,
    webSearch: options.webSearch
  }
}
