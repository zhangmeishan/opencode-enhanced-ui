export type FilePreviewContent =
  | { kind: "text" | "markdown" | "html"; text: string }
  | { kind: "image"; src: string }
  | { kind: "pdf"; base64: string }
  | { kind: "notice"; text: string }

export type FilePreviewHostMessage =
  | { type: "tabs"; tabs: Array<{ id: string; name: string }>; active?: string }
  | { type: "content"; id: string; content: FilePreviewContent }

export type FilePreviewMessage =
  | { type: "ready" | "pick" }
  | { type: "select" | "close" | "refresh" | "openEditor"; id: string }
