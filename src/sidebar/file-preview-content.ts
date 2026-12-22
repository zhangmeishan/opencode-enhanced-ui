import { extname } from "node:path"
import type { FilePreviewContent } from "../bridge/file-preview"

const imageTypes = new Map([
  [".png", "png"], [".jpg", "jpeg"], [".jpeg", "jpeg"], [".gif", "gif"],
  [".webp", "webp"], [".bmp", "bmp"], [".svg", "svg+xml"], [".avif", "avif"],
  [".ico", "x-icon"],
])

export function filePreviewByteLimit(name: string) {
  return (/\.pdf$/i.test(name) ? 20 : 5) * 1024 * 1024
}

export function previewFileContent(name: string, bytes: Uint8Array): FilePreviewContent {
  const limit = filePreviewByteLimit(name)
  if (bytes.byteLength > limit) return { kind: "notice", text: `文件过大，预览上限为 ${limit / (1024 * 1024)} MiB。` }
  const extension = extname(name).toLowerCase()
  if (extension === ".pdf") return { kind: "pdf", base64: Buffer.from(bytes).toString("base64") }
  const mime = imageTypes.get(extension)
  if (mime) return { kind: "image", src: `data:image/${mime};base64,${Buffer.from(bytes).toString("base64")}` }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    if (Array.from(text).some((char) => char.charCodeAt(0) < 32 && !"\t\n\r\f".includes(char))) {
      return { kind: "notice", text: "不支持预览此二进制文件。" }
    }
    return { kind: /^\.(md|markdown|mdown|mkd)$/i.test(extension) ? "markdown" : /^\.html?$/i.test(extension) ? "html" : "text", text }
  } catch {
    return { kind: "notice", text: "不支持预览此文件或非 UTF-8 文本。" }
  }
}
