import type {
  OpenDialogOptions,
  OpenDialogReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue
} from 'electron'

// The Electron dialog calls a handler may make, one port per call so a domain
// asks for only what it uses. Electron's `dialog` fits each of them.
export interface SaveDialog {
  showSaveDialog(options: SaveDialogOptions): Promise<SaveDialogReturnValue>
}

export interface OpenDialog {
  showOpenDialog(options: OpenDialogOptions): Promise<OpenDialogReturnValue>
}

export interface OpenExternal {
  openExternal(url: string): Promise<void>
}

export interface OpenPath {
  openPath(path: string): Promise<string>
}

export interface ShowItemInFolder {
  showItemInFolder(fullPath: string): void
}
