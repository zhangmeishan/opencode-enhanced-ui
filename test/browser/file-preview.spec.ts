import path from "node:path"
import { expect, test } from "@playwright/test"
import type { FilePreviewHostMessage, FilePreviewMessage } from "../../src/bridge/file-preview"

test.use({
  launchOptions: process.env.OPENCODE_UI_CHROMIUM_PATH
    ? { executablePath: process.env.OPENCODE_UI_CHROMIUM_PATH }
    : {},
})

test("keeps each file's scroll position when switching tabs, including a static HTML frame", async ({ page }) => {
  await page.setContent('<header><button id="pick"></button><button id="refresh"></button><button id="openEditor"></button></header><main id="previews"><p id="empty"></p></main><nav id="tabs"></nav>')
  await page.evaluate(() => {
    Object.assign(window, {
      previewMessages: [],
      acquireVsCodeApi: () => ({
        postMessage: (message: FilePreviewMessage) => {
          const state = window as unknown as { previewMessages: FilePreviewMessage[] }
          state.previewMessages.push(message)
        },
      }),
    })
  })
  await page.addStyleTag({ path: path.resolve("dist/file-preview.css") })
  await page.addScriptTag({ path: path.resolve("dist/file-preview.js") })
  const publish = (data: FilePreviewHostMessage) => page.evaluate(message => {
    window.dispatchEvent(new MessageEvent("message", { data: message }))
  }, data)
  const tabs = [{ id: "a", name: "notes.txt" }, { id: "b", name: "report.html" }]
  const select = async (id: string, name: string) => {
    await page.getByRole("button", { name, exact: true }).click()
    const lastMessage = await page.evaluate(() => (window as unknown as { previewMessages: FilePreviewMessage[] }).previewMessages.at(-1))
    expect(lastMessage).toEqual({ type: "select", id })
    await publish({ type: "tabs", tabs, active: id })
  }

  await publish({ type: "tabs", tabs, active: "a" })
  await publish({ type: "content", id: "a", content: { kind: "text", text: "Line of text\n".repeat(300) } })
  const panel = page.locator('section[aria-label="notes.txt"]')
  await panel.evaluate(node => { node.scrollTop = 210 })

  await select("b", "report.html")
  await publish({ type: "content", id: "b", content: { kind: "html", text: '<h1>Report</h1>' + '<p>Line</p>'.repeat(180) + '<script>document.querySelector("h1").textContent="Script ran"</script>' } })
  const heading = page.frameLocator(".preview iframe").getByRole("heading", { name: "Report" })
  await expect(heading).toBeVisible()
  await heading.evaluate(node => { node.ownerDocument.scrollingElement!.scrollTop = 520 })

  await select("a", "notes.txt")
  expect(await panel.evaluate(node => node.scrollTop)).toBe(210)
  await select("b", "report.html")
  expect(await heading.evaluate(node => node.ownerDocument.scrollingElement!.scrollTop)).toBe(520)
})
