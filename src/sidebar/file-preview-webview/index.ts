import MarkdownIt from "markdown-it"
import { getDocument, PDFWorker } from "pdfjs-dist"
import type { FilePreviewContent, FilePreviewHostMessage, FilePreviewMessage } from "../../bridge/file-preview"
import "./preview.css"

declare function acquireVsCodeApi(): { postMessage(message: FilePreviewMessage): void }
const vscode = acquireVsCodeApi()
const host = document.querySelector<HTMLElement>("#previews")!
const tabs = document.querySelector<HTMLElement>("#tabs")!
const empty = document.querySelector<HTMLElement>("#empty")!
const refresh = document.querySelector<HTMLButtonElement>("#refresh")!
const openEditor = document.querySelector<HTMLButtonElement>("#openEditor")!
const markdown = new MarkdownIt({ html: false, linkify: false })
const panels = new Map<string, { node: HTMLElement; name: string; cleanup?: () => void }>()
let active: string | undefined

document.querySelector<HTMLButtonElement>("#pick")!.onclick = () => vscode.postMessage({ type: "pick" })
refresh.onclick = () => { if (active) vscode.postMessage({ type: "refresh", id: active }) }
openEditor.onclick = () => { if (active) vscode.postMessage({ type: "openEditor", id: active }) }

window.addEventListener("message", ({ data }: MessageEvent<FilePreviewHostMessage>) => {
  if (data?.type === "tabs") {
    const ids = new Set(data.tabs.map(({ id }) => id))
    for (const [id, panel] of panels) {
      if (ids.has(id)) continue
      panel.cleanup?.()
      panel.node.remove()
      panels.delete(id)
    }
    active = data.active
    empty.hidden = ids.size > 0
    refresh.disabled = openEditor.disabled = !active
    tabs.replaceChildren(...data.tabs.map(({ id, name }) => {
      let panel = panels.get(id)
      if (!panel) {
        const node = document.createElement("section")
        node.className = "preview"
        node.setAttribute("aria-label", name)
        node.textContent = "正在读取文件…"
        panel = { node, name }
        panels.set(id, panel)
        host.append(node)
      }
      // Keep the preview DOM (including an HTML frame or canvas) attached across switches.
      panel.node.hidden = id !== active
      const group = document.createElement("div")
      group.className = "file-tab"
      const tab = button(name, () => vscode.postMessage({ type: "select", id }))
      tab.title = id
      if (id === active) tab.setAttribute("aria-current", "true")
      const close = button("×", () => vscode.postMessage({ type: "close", id }))
      close.setAttribute("aria-label", `关闭 ${name}`)
      group.append(tab, close)
      return group
    }))
  } else if (data?.type === "content") {
    const panel = panels.get(data.id)
    if (!panel) return
    const top = panel.node.scrollTop
    const left = panel.node.scrollLeft
    panel.cleanup?.()
    panel.node.replaceChildren()
    panel.cleanup = showContent(panel, data.content)
    panel.node.scrollTo(left, top)
  }
})

function button(label: string, click: () => void) {
  const element = document.createElement("button")
  element.type = "button"
  element.textContent = label
  element.onclick = click
  return element
}

function showContent(panel: { node: HTMLElement; name: string }, content: FilePreviewContent) {
  const { node, name } = panel
  if (content.kind === "image") {
    const image = document.createElement("img")
    image.src = content.src
    image.alt = name
    node.append(image)
  } else if (content.kind === "html") {
    const frame = document.createElement("iframe")
    frame.title = name
    frame.setAttribute("sandbox", "")
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">${content.text}`
    node.append(frame)
  } else if (content.kind === "pdf") {
    return renderPdf(node, content.base64)
  } else {
    const text = document.createElement(content.kind === "text" ? "pre" : content.kind === "markdown" ? "article" : "p")
    if (content.kind === "markdown") {
      text.innerHTML = markdown.render(content.text)
      text.addEventListener("click", (event) => {
        if (event.target instanceof Element && event.target.closest("a")) event.preventDefault()
      })
    } else text.textContent = content.text
    node.append(text)
  }
}

let workerSource: Promise<Blob> | undefined

function renderPdf(node: HTMLElement, base64: string) {
  const status = document.createElement("p")
  status.textContent = "正在读取 PDF…"
  node.append(status)
  let closed = false
  let port: Worker | undefined
  let worker: PDFWorker | undefined
  let task: ReturnType<typeof getDocument> | undefined
  let observer: IntersectionObserver | undefined
  void (async () => {
    workerSource ??= fetch(document.body.dataset.pdfWorker!).then(response => {
      if (!response.ok) throw new Error("无法加载 PDF 渲染器")
      return response.blob()
    }).catch(error => { workerSource = undefined; throw error })
    const blob = await workerSource
    if (closed) return
    const url = URL.createObjectURL(new Blob([blob], { type: "text/javascript" }))
    try { port = new Worker(url, { type: "module" }) } finally { URL.revokeObjectURL(url) }
    worker = PDFWorker.create({ port })
    const assets = document.body.dataset.pdfAssets
    task = getDocument({ data: Uint8Array.from(atob(base64), char => char.charCodeAt(0)), worker,
      cMapUrl: assets && `${assets}cmaps/`, standardFontDataUrl: assets && `${assets}standard_fonts/`,
      cMapPacked: true, useWorkerFetch: false, useWasm: false, isEvalSupported: false, enableXfa: false, stopAtErrors: true, maxImageSize: 16_000_000 })
    const pdf = await task.promise
    const first = await pdf.getPage(1)
    if (closed) return
    const size = first.getViewport({ scale: 1 })
    status.remove()
    const maxPages = Math.min(pdf.numPages, 500)
    if (maxPages < pdf.numPages) {
      status.textContent = `仅预览前 ${maxPages} 页，共 ${pdf.numPages} 页。`
      node.append(status)
    }
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || closed) continue
        const page = entry.target as HTMLDivElement
        observer?.unobserve(page)
        void pdf.getPage(Number(page.dataset.page)).then(async (data) => {
          if (closed) return
          const natural = data.getViewport({ scale: 1 })
          const viewport = data.getViewport({ scale: Math.min(2, 1200 / Math.max(natural.width, natural.height)) })
          const canvas = document.createElement("canvas")
          canvas.width = Math.ceil(viewport.width)
          canvas.height = Math.ceil(viewport.height)
          await data.render({ canvas, viewport }).promise
          if (!closed) page.replaceChildren(canvas)
          data.cleanup()
        }).catch(() => { if (!closed) page.textContent = "此页无法预览。" })
      }
    }, { root: node, rootMargin: "200px" })
    for (let i = 1; i <= maxPages; i += 1) {
      const page = document.createElement("div")
      page.className = "pdf-page"
      page.dataset.page = String(i)
      page.style.aspectRatio = `${size.width} / ${size.height}`
      page.setAttribute("aria-label", `第 ${i} 页`)
      node.append(page)
      observer.observe(page)
    }
  })().catch(() => { if (!closed) status.textContent = "无法预览此 PDF。可以在编辑器或系统阅读器中打开。" })
  return () => {
    closed = true
    observer?.disconnect()
    void (task?.destroy() ?? Promise.resolve()).catch(() => {}).finally(() => { worker?.destroy(); port?.terminate() })
  }
}

vscode.postMessage({ type: "ready" })
