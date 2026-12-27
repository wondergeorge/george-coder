import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC_EVENT_CHANNEL, type Api } from '@shared/api'
import type { AgentEvent } from '@shared/types'

type Invokable = Exclude<keyof Api, 'onEvent'>

/** Forward a call to the main process handler of the same name. */
function invoke<K extends Invokable>(channel: K): Api[K] {
  return ((...args: unknown[]) => ipcRenderer.invoke(channel, ...args)) as Api[K]
}

const api: Api = {
  getBootstrap: invoke('getBootstrap'),
  pickWorkspace: invoke('pickWorkspace'),
  openWorkspace: invoke('openWorkspace'),
  closeWorkspace: invoke('closeWorkspace'),
  listDir: invoke('listDir'),
  readFile: invoke('readFile'),
  getIndexStatus: invoke('getIndexStatus'),
  searchFiles: invoke('searchFiles'),
  listModels: invoke('listModels'),
  updateSettings: invoke('updateSettings'),
  setApiKey: invoke('setApiKey'),
  fetchProviderModels: invoke('fetchProviderModels'),
  rememberSelection: invoke('rememberSelection'),
  removeAllowlistEntry: invoke('removeAllowlistEntry'),
  setAllowlist: invoke('setAllowlist'),
  getAllowlist: invoke('getAllowlist'),
  listChats: invoke('listChats'),
  createChat: invoke('createChat'),
  loadChat: invoke('loadChat'),
  deleteChat: invoke('deleteChat'),
  sendMessage: invoke('sendMessage'),
  stopTurn: invoke('stopTurn'),
  respondApproval: invoke('respondApproval'),
  stopProcess: invoke('stopProcess'),
  openInTerminal: invoke('openInTerminal'),
  revertTurn: invoke('revertTurn'),
  getTurnDiff: invoke('getTurnDiff'),
  onEvent(listener: (event: AgentEvent) => void) {
    const handler = (_event: IpcRendererEvent, payload: AgentEvent): void => listener(payload)
    ipcRenderer.on(IPC_EVENT_CHANNEL, handler)
    return () => {
      ipcRenderer.removeListener(IPC_EVENT_CHANNEL, handler)
    }
  }
}

contextBridge.exposeInMainWorld('api', api)
