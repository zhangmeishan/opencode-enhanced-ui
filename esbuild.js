const esbuild = require("esbuild")
const { cp, mkdir } = require("node:fs/promises")

const production = process.argv.includes("--production")
const watch = process.argv.includes("--watch")

const plugin = {
  name: "esbuild-problem-matcher",
  setup(build) {
    build.onStart(() => {
      console.log("[watch] build started")
    })

    build.onEnd((result) => {
      result.errors.forEach(({ text, location }) => {
        if (!location) {
          console.error(`✘ [ERROR] ${text}`)
          return
        }

        console.error(`✘ [ERROR] ${text}`)
        console.error(`    ${location.file}:${location.line}:${location.column}:`)
      })

      console.log("[watch] build finished")
    })
  },
}

async function main() {
  // Keep PDF rendering local, including fonts used by PDFs without embedded fonts.
  await mkdir("dist/file-preview-pdf", { recursive: true })
  await Promise.all(["cmaps", "standard_fonts", "LICENSE"].map(name =>
    cp(`node_modules/pdfjs-dist/${name}`, `dist/file-preview-pdf/${name}`, { recursive: true }),
  ))
  const ctx = await Promise.all([
    esbuild.context({
      entryPoints: ["src/extension.ts"],
      bundle: true,
      format: "cjs",
      minify: production,
      sourcemap: !production,
      sourcesContent: false,
      platform: "node",
      outfile: "dist/extension.js",
      external: ["vscode"],
      // The UMD entry hides its internal require calls from esbuild.
      alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
      logLevel: "silent",
      plugins: [plugin],
    }),
    esbuild.context({
      entryPoints: ["src/panel/webview/index.tsx"],
      bundle: true,
      format: "iife",
      minify: production,
      sourcemap: !production,
      sourcesContent: false,
      platform: "browser",
      target: ["es2022"],
      jsx: "automatic",
      entryNames: "panel-webview",
      assetNames: "panel-webview-[name]",
      outdir: "dist",
      loader: {
        ".css": "css",
      },
      logLevel: "silent",
      plugins: [plugin],
    }),
    esbuild.context({
      entryPoints: { "file-preview": "src/sidebar/file-preview-webview/index.ts" },
      bundle: true,
      format: "iife",
      minify: production,
      platform: "browser",
      target: ["es2022"],
      outdir: "dist",
      logLevel: "silent",
      plugins: [plugin],
    }),
    esbuild.context({
      entryPoints: { "file-preview-worker": "node_modules/pdfjs-dist/build/pdf.worker.mjs" },
      bundle: true,
      format: "esm",
      minify: production,
      platform: "browser",
      target: ["es2022"],
      outdir: "dist",
      logLevel: "silent",
      plugins: [plugin],
    }),
    esbuild.context({
      entryPoints: ["src/sidebar/webview/index.tsx"],
      bundle: true,
      format: "iife",
      minify: production,
      sourcemap: !production,
      sourcesContent: false,
      platform: "browser",
      target: ["es2022"],
      jsx: "automatic",
      entryNames: "sidebar-webview",
      assetNames: "sidebar-webview-[name]",
      outdir: "dist",
      loader: {
        ".css": "css",
      },
      logLevel: "silent",
      plugins: [plugin],
    }),
  ])

  if (watch) {
    await Promise.all(ctx.map((item) => item.watch()))
    return
  }

  await Promise.all(ctx.map((item) => item.rebuild()))
  await Promise.all(ctx.map((item) => item.dispose()))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
