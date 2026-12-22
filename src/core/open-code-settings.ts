import * as vscode from "vscode"
import { getModelVariant, mergeProviders, modelConfigValue, parseModelConfigValue, redactConfigSecrets, resolveSettingsModel, saveOpenCodeConfig, setAgentModelVariant, setConfigModel, setConfigPlugins, setProviderMeta, setProviderModel, setModelVariant } from "./opencode-config"
import { deleteSettingsDefinition, editGlobalSettings, editWorkspaceSettings, readSettingsConfig, type SettingsDeletion } from "./opencode-settings-files"
import type { Client } from "./sdk"
import type { WorkspaceManager } from "./workspace"

export async function openOpenCodeSettings(mgr: WorkspaceManager) {
  const runtimes = mgr.list().filter((runtime) => runtime.state === "ready" && runtime.sdk)
  if (runtimes.length === 0) {
    await vscode.window.showInformationMessage("OpenCode settings are available after a workspace server is ready.")
    return
  }

  const selected = runtimes.length === 1
    ? runtimes[0]
    : await vscode.window.showQuickPick(runtimes.map((runtime) => ({ label: runtime.name, description: runtime.dir, runtime })), {
      placeHolder: "Choose a workspace to configure",
    }).then((item) => item?.runtime)
  if (!selected?.sdk) return

  const panel = vscode.window.createWebviewPanel("opencode-ui.settings", "OpenCode Settings", vscode.ViewColumn.Active, {
    enableScripts: true,
  })
  const deletions = new WeakMap<Client, SettingsDeletion[]>()
  const load = async () => {
    const runtime = mgr.get(selected.workspaceId)
    if (!runtime?.sdk || runtime.state !== "ready") {
      throw new Error("The OpenCode workspace server is unavailable. Refresh once it is ready.")
    }
    const [globalConfig, workspaceConfig, effective, providers, auth, agents] = await Promise.all([
      readSettingsConfig(runtime.dir, "global"),
      readSettingsConfig(runtime.dir, "workspace"),
      runtime.sdk.config.get({ directory: runtime.dir }),
      runtime.sdk.config.providers({ directory: runtime.dir }),
      runtime.sdk.provider.auth({ directory: runtime.dir }),
      runtime.sdk.app.agents({ directory: runtime.dir }),
    ])
    const providerData = providers.data
    // A running OpenCode process may still have the old catalog cached. Restore
    // definitions from the remaining config layers after filtering that catalog.
    const removed = deletions.get(runtime.sdk) ?? []
    const catalog = (providerData?.providers ?? []).flatMap(({ id, name, source, models }) => {
      const targets = removed.filter(target => target.providerID === id)
      if (targets.some(target => target.modelID === undefined)) return []
      return [{ id, name, source, models: Object.fromEntries(Object.entries(models ?? {}).filter(([key]) => !targets.some(target => target.modelID === key))) }]
    })
    const mergedProviders = mergeProviders(catalog, globalConfig, workspaceConfig)
    const defaults = Object.fromEntries(Object.entries(providerData?.default ?? {}).filter(([providerID, modelID]) =>
      mergedProviders.some(provider => provider.id === providerID && Object.values(provider.models ?? {}).some(model => model.id === modelID))))
    const configuredModel = resolveSettingsModel(workspaceConfig, globalConfig, undefined, mergedProviders)
    const effectiveModel = parseModelConfigValue(effective.data?.model)
    const selectedModel = configuredModel ?? (effectiveModel && mergedProviders.some(provider => provider.id === effectiveModel.providerID
      && Object.values(provider.models ?? {}).some(model => model.id === effectiveModel.modelID))
      ? { ...effectiveModel, source: "opencode-default" as const }
      : resolveSettingsModel(undefined, undefined, defaults, mergedProviders))
    panel.webview.postMessage({
      type: "state",
      payload: {
        globalConfig: redactConfigSecrets(globalConfig),
        workspaceConfig: redactConfigSecrets(workspaceConfig),
        providers: mergedProviders,
        defaults,
        auth: auth.data ?? {},
        agents: agents.data ?? [],
        providerMeta: { global: providerMeta(globalConfig), workspace: providerMeta(globalConfig, workspaceConfig) },
        selectedModel,
        selectedVariant: selectedModel ? getModelVariant(workspaceConfig, selectedModel.providerID, selectedModel.modelID)
          ?? getModelVariant(globalConfig, selectedModel.providerID, selectedModel.modelID) : undefined,
      },
    })
  }

  let deleting = false
  panel.webview.onDidReceiveMessage(async (message: {
    type?: string
    mode?: "provider" | "modelDef" | "model" | "general" | "agent"
    scope?: "global" | "workspace"
    providerID?: string
    modelID?: string
    variant?: string
    apiKey?: string
    defaultAgent?: string
    smallModel?: string
    plugins?: unknown[]
    providerName?: string
    baseURL?: string
    modelName?: string
    contextLength?: number
    outputLength?: number
    agentName?: string
    agentProviderID?: string
    agentModelID?: string
    agentVariant?: string
    variants?: string[]
  }) => {
    const runtime = mgr.get(selected.workspaceId)
    if (message.type === "ready") {
      try {
        await load()
      } catch (error) {
        panel.webview.postMessage({ type: "error", message: errorText(error) })
      }
      return
    }
    if (message.type === "showOutput") {
      await vscode.commands.executeCommand("opencode-ui.openOutput")
      return
    }
    const scope = message.scope === "workspace" ? "workspace" : "global"
    if (deleting) return
    if (message.type === "deleteProvider" || message.type === "deleteModel") {
      deleting = true
      try {
        if (!runtime?.sdk || runtime.state !== "ready") throw new Error("OpenCode 工作区服务尚未就绪，请刷新后重试。")
        const providerID = message.providerID
        const modelID = message.type === "deleteModel" ? message.modelID : undefined
        if (typeof providerID !== "string" || !providerID.trim() || (message.type === "deleteModel" && (typeof modelID !== "string" || !modelID.trim()))) {
          throw new Error("请选择要删除的供应商或模型。")
        }
        const scopeName = scope === "global" ? "全局" : "当前工作区"
        const label = modelID ? `模型「${providerID}/${modelID}」` : `供应商「${providerID}」及其模型`
        const action = await vscode.window.showWarningMessage(`从${scopeName}配置中删除${label}？`, {
          modal: true, detail: "此范围内引用该项的默认模型、小模型和智能体模型设置也会清除。",
        }, "删除")
        if (action !== "删除") return
        const target = { providerID, modelID }
        await deleteSettingsDefinition(runtime.dir, scope, target)
        deletions.set(runtime.sdk, [...(deletions.get(runtime.sdk) ?? []), target])
        await load()
        panel.webview.postMessage({ type: "deleted", message: `已从${scopeName}配置删除${label}。` })
        void Promise.resolve(vscode.window.showInformationMessage("配置已更新。请在任务结束后重启 OpenCode 服务以应用改动。", "重启服务"))
          .then(async (restart) => {
            if (restart !== "重启服务") return
            await mgr.restart(selected.workspaceId)
            await load()
          }).catch((error) => panel.webview.postMessage({ type: "error", message: errorText(error) }))
      } catch (error) {
        panel.webview.postMessage({ type: "error", message: errorText(error) })
      } finally {
        deleting = false
      }
      return
    }
    if (message.type === "authorize" && message.providerID && runtime?.sdk) {
      try {
        const auth = await runtime.sdk.provider.auth({ directory: runtime.dir })
        const methods = auth.data?.[message.providerID] ?? []
        const oauthIndex = methods.findIndex((method) => method.type === "oauth")
        if (oauthIndex < 0) {
          await vscode.commands.executeCommand("opencode-ui.openProviderDocs")
          return
        }
        const result = await runtime.sdk.provider.oauth.authorize({
          providerID: message.providerID,
          directory: runtime.dir,
          method: oauthIndex,
        })
        if (result.data?.url) {
          await vscode.env.openExternal(vscode.Uri.parse(result.data.url))
          if (result.data.method === "code" && result.data.instructions.trim()) {
            await vscode.window.showInformationMessage(result.data.instructions)
          }
        }
      } catch (error) {
        panel.webview.postMessage({ type: "error", message: errorText(error) })
      }
      return
    }
    if (message.type === "saveApiKey" && message.providerID && message.apiKey && runtime?.sdk) {
      try {
        await runtime.sdk.auth.set({ providerID: message.providerID, auth: { type: "api", key: message.apiKey } })
        panel.webview.postMessage({ type: "apiKeySaved" })
        await load()
      } catch (error) {
        panel.webview.postMessage({ type: "error", message: errorText(error) })
      }
      return
    }
    if (message.type === "saveGraphical" && runtime?.sdk) {
      try {
        const update = (current: Record<string, unknown>) => {
          if (message.mode === "provider") {
            if (!message.providerID || !message.providerName || !message.baseURL) {
              throw new Error("Provider ID, name and API Base URL are required to save a provider.")
            }
            return setProviderMeta(current, {
              id: message.providerID,
              name: message.providerName,
              baseURL: message.baseURL,
              apiKey: message.apiKey || undefined,
            })
          }
          if (message.mode === "modelDef") {
            if (!message.providerID || !message.modelID) {
              throw new Error("Select a provider and enter a model ID to save a model.")
            }
            return setProviderModel(current, message.providerID, {
              modelID: message.modelID,
              modelName: message.modelName?.trim() || message.modelID,
              contextLength: message.contextLength,
              outputLength: message.outputLength,
              variants: message.variants,
            })
          }
          if (message.mode === "agent") {
            if (!message.agentName || !message.agentProviderID || !message.agentModelID) {
              throw new Error("Select an agent, provider and model to save the agent model.")
            }
            return setAgentModelVariant(current, message.agentName, message.agentProviderID, message.agentModelID, message.agentVariant)
          }
          if (message.mode === "general") {
            const next = { ...current }
            if (message.defaultAgent !== undefined) next.default_agent = message.defaultAgent.trim() || undefined
            if (message.smallModel !== undefined) {
              const model = parseModelConfigValue(message.smallModel)
              next.small_model = model ? modelConfigValue(model.providerID, model.modelID) : undefined
            }
            return next
          }
          if (!message.providerID || !message.modelID) throw new Error("Select a provider and model to save the default.")
          const next = setConfigModel(current, message.providerID, message.modelID)
          return message.variant === undefined ? next : setModelVariant(next, message.providerID, message.modelID, message.variant)
        }
        let restartRequired = scope === "workspace"
        if (scope === "workspace") await editWorkspaceSettings(runtime.dir, update)
        else {
          const { patch, removed } = await editGlobalSettings(runtime.dir, update)
          if (Object.keys(patch).length) await saveOpenCodeConfig(runtime.sdk, runtime.dir, scope, patch)
          restartRequired = removed
        }
        panel.webview.postMessage({ type: "saved" })
        if (restartRequired) {
          const action = await vscode.window.showInformationMessage("OpenCode settings saved. Restart the workspace server to apply changes.", "Restart Server")
          if (action === "Restart Server") await mgr.restart(selected.workspaceId)
        }
        await load()
      } catch (error) {
        panel.webview.postMessage({ type: "error", message: errorText(error) })
      }
      return
    }
    if (message.type === "installPlugins" && runtime?.sdk) {
      try {
        panel.webview.postMessage({ type: "pluginProgress", status: "saving", message: `Saving plugin configuration to ${scope === "global" ? "global" : "workspace"} settings…` })
        const requested = message.plugins ?? []
        if (scope === "workspace") await editWorkspaceSettings(runtime.dir, current => setConfigPlugins(current, restorePluginValues(current, requested)))
        else {
          const current = await readSettingsConfig(runtime.dir, scope)
          await saveOpenCodeConfig(runtime.sdk, runtime.dir, scope, { plugin: restorePluginValues(current, requested) })
        }
        panel.webview.postMessage({ type: "pluginProgress", status: "restarting", message: "Configuration saved. Restarting OpenCode to load plugins…" })
        await mgr.restart(selected.workspaceId)
        const restarted = mgr.get(selected.workspaceId)
        if (restarted?.state === "ready") {
          panel.webview.postMessage({ type: "pluginProgress", status: "ready", message: "OpenCode server is running again. Check the OpenCode output for each plugin's load result." })
          await load()
        } else {
          panel.webview.postMessage({ type: "pluginProgress", status: "error", message: restarted?.err ?? "OpenCode server failed to restart." })
        }
      } catch (error) {
        panel.webview.postMessage({ type: "pluginProgress", status: "error", message: errorText(error) })
      }
      return
    }
    if (message.type === "assistPlugin" && runtime?.sdk && message.agentName) {
      try {
        const agents = await runtime.sdk.app.agents({ directory: runtime.dir })
        const agent = agents.data?.find((item) => item.name === message.agentName)
        if (!agent) throw new Error(`Agent ${message.agentName} is unavailable`)
        const agentModel = message.agentProviderID && message.agentModelID
          ? { providerID: message.agentProviderID, modelID: message.agentModelID }
          : agent.model
        if (!agentModel) throw new Error(`Agent ${message.agentName} does not have a model assigned`)
        const session = await runtime.sdk.session.create({ directory: runtime.dir, title: "OpenCode plugin setup assistance" })
        if (!session.data?.id) throw new Error("Could not create a setup assistance session")
        panel.webview.postMessage({ type: "agentProgress", message: `Asking ${agent.name} (${agentModel.providerID}/${agentModel.modelID}${message.agentVariant ? ` · ${message.agentVariant}` : ""}) to configure plugins…` })
        const result = await runtime.sdk.session.prompt({
          sessionID: session.data.id,
          directory: runtime.dir,
          agent: agent.name,
          model: agentModel,
          variant: message.agentVariant,
          parts: [{ type: "text", text: `Install and configure these OpenCode plugins ${scope === "global" ? "in the global OpenCode configuration only" : "in the current workspace configuration only"}: ${pluginsDescription(message.plugins ?? [])}. Report progress and any errors clearly.` }],
        })
        const text = result.data?.parts?.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? "Agent completed without a text response."
        panel.webview.postMessage({ type: "agentResult", message: text })
      } catch (error) {
        panel.webview.postMessage({ type: "agentError", message: errorText(error) })
      }
      return
    }
    if (message.type !== "copyJson" || !runtime?.sdk) return

    try {
      const config = await readSettingsConfig(runtime.dir, scope)
      await vscode.env.clipboard.writeText(JSON.stringify(redactConfigSecrets(config), null, 2))
      panel.webview.postMessage({ type: "copied" })
    } catch (error) {
      panel.webview.postMessage({ type: "error", message: errorText(error) })
    }
  }, undefined, [])
  panel.webview.html = settingsHtml()
}

function settingsHtml() {
  const nonce = Array.from({ length: 32 }, () => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[Math.floor(Math.random() * 62)]).join("")
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><title>OpenCode 设置</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;font-family:var(--vscode-font-family);font-size:13px;line-height:1.6;color:var(--vscode-foreground);background:var(--vscode-editor-background)}
header{padding:20px 26px 12px}
h1{margin:0 0 4px;font-size:20px;font-weight:600}
.sub{margin:0;font-size:12px;color:var(--vscode-descriptionForeground)}
nav{display:flex;gap:2px;padding:0 26px;border-bottom:1px solid var(--vscode-panel-border);position:sticky;top:0;z-index:2;background:var(--vscode-editor-background)}
.tab{font:inherit;color:var(--vscode-descriptionForeground);background:transparent;border:0;border-bottom:2px solid transparent;padding:10px 14px;cursor:pointer}
.tab:hover{color:var(--vscode-foreground);background:var(--vscode-toolbar-hoverBackground)}
.tab[data-active=true]{color:var(--vscode-foreground);border-bottom-color:var(--vscode-focusBorder);font-weight:600}
main{padding:20px 26px 80px;max-width:1080px}
.card{margin-bottom:14px;padding:16px 18px;border:1px solid var(--vscode-widget-border,var(--vscode-panel-border));border-radius:6px;background:var(--vscode-editorWidget-background)}
.card h2{margin:0 0 10px;font-size:14px;font-weight:600}
h3{margin:0;font-size:13px;font-weight:600}
.hint{margin:0 0 12px;font-size:12px;color:var(--vscode-descriptionForeground)}
.tag{margin-left:6px;padding:1px 7px;border-radius:9px;font-size:11px;font-weight:500;vertical-align:middle;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;max-width:560px}
.field{display:grid;gap:5px;margin-bottom:10px}
.field label{font-size:12px;color:var(--vscode-descriptionForeground)}
select,input{width:100%;padding:6px 8px;font:inherit;color:var(--vscode-input-foreground,var(--vscode-foreground));background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,var(--vscode-panel-border));border-radius:3px}
select:focus,input:focus{outline:1px solid var(--vscode-focusBorder);outline-offset:-1px;border-color:var(--vscode-focusBorder)}
select:disabled,input:disabled{opacity:.55;cursor:not-allowed}
button{padding:6px 12px;font:inherit;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground);border:1px solid transparent;border-radius:3px;cursor:pointer}
button:hover{background:var(--vscode-button-secondaryHoverBackground)}
button.primary{color:var(--vscode-button-foreground);background:var(--vscode-button-background)}
button.primary:hover{background:var(--vscode-button-hoverBackground)}
button.link{padding:6px 4px;color:var(--vscode-textLink-foreground);background:transparent}
button.link:hover{color:var(--vscode-textLink-activeForeground);text-decoration:underline;background:transparent}
button.danger{color:var(--vscode-errorForeground);background:transparent;border-color:var(--vscode-panel-border)}
button.danger:hover{background:var(--vscode-toolbar-hoverBackground)}
button:disabled{opacity:.5;cursor:default}
.actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:12px}
.actions select{width:auto;min-width:120px}
.inline{font-size:12px;color:var(--vscode-descriptionForeground)}
.toolbar{display:flex;gap:8px;align-items:center;margin-bottom:12px}
.toolbar select{width:auto;min-width:140px}
.split{display:grid;grid-template-columns:minmax(190px,250px) 1fr;gap:14px;align-items:start}
@media(max-width:620px){.split{grid-template-columns:1fr}}
.items{display:flex;flex-direction:column;gap:4px;margin:8px 0}
.item{display:flex;flex-direction:column;align-items:flex-start;gap:1px;padding:7px 10px;text-align:left;color:var(--vscode-foreground);background:transparent;border:1px solid transparent;border-radius:4px;cursor:pointer}
.item:hover{background:var(--vscode-list-hoverBackground)}
.itemActive{color:var(--vscode-list-activeSelectionForeground);background:var(--vscode-list-activeSelectionBackground);border-color:var(--vscode-focusBorder)}
.itemTitle{font-weight:600}
.itemMeta{font-size:11px;color:var(--vscode-descriptionForeground)}
.itemActive .itemMeta{color:inherit;opacity:.8}
.empty{margin:8px 0;font-size:12px;color:var(--vscode-descriptionForeground)}
.detailHead{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;margin-bottom:10px}
.detailHead h2{margin:0 0 2px}
.modelsHead{display:flex;justify-content:space-between;gap:12px;align-items:center;margin:16px 0 4px;padding-top:12px;border-top:1px solid var(--vscode-panel-border)}
.form{margin-top:12px;padding:14px;border:1px solid var(--vscode-panel-border);border-radius:4px;background:var(--vscode-editor-background)}
.wide{width:100%;margin-top:8px}
.layers{display:grid}
.layer{display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid var(--vscode-panel-border)}
.layer:last-child{border-bottom:0}
.layerLabel{color:var(--vscode-descriptionForeground)}
.layerValue{font-family:var(--vscode-editor-font-family,monospace)}
.layerActive .layerValue{color:var(--vscode-testing-iconPassed,#3fb950);font-weight:600}
.layerEffective{margin-top:4px;padding-top:9px;border-top:1px solid var(--vscode-panel-border);font-weight:600}
.layerEffective .layerValue{font-size:14px}
.result,.json{margin:12px 0 0;padding:12px 14px;max-height:360px;overflow:auto;font-family:var(--vscode-editor-font-family,monospace);font-size:12px;white-space:pre-wrap;word-break:break-word;border:1px solid var(--vscode-panel-border);border-radius:4px;background:var(--vscode-textCodeBlock-background)}
.json{max-height:60vh}
#status{position:fixed;left:0;right:0;bottom:0;padding:8px 26px;font-size:12px;color:var(--vscode-statusBar-foreground,var(--vscode-foreground));background:var(--vscode-statusBar-background,var(--vscode-editorWidget-background));border-top:1px solid var(--vscode-panel-border)}
#status:empty{display:none}
</style></head>
<body>
<header><h1>OpenCode 设置</h1><p class="sub">所有修改通过界面完成，配置 JSON 只读用于核对。</p></header>
<nav role="tablist"><button id="tab-model" class="tab" role="tab">模型</button><button id="tab-providers" class="tab" role="tab">供应商</button><button id="tab-agents" class="tab" role="tab">智能体</button><button id="tab-plugins" class="tab" role="tab">插件</button><button id="tab-json" class="tab" role="tab">配置 JSON</button></nav>
<main>
<section id="pane-model" class="pane" role="tabpanel">
<div class="card"><h2>当前生效模型</h2><div id="currentModel" class="layers"></div></div>
<div class="card"><h2>默认模型</h2><p class="hint">全局设置会被当前工作区的设置覆盖。</p><div class="field"><label for="modelScope">保存到</label><select id="modelScope"><option value="global">全局</option><option value="workspace">当前工作区</option></select></div><div class="grid"><div class="field"><label for="provider">供应商</label><select id="provider"></select></div><div class="field"><label for="model">模型</label><select id="model"></select></div><div class="field"><label for="modelVariant">变体</label><select id="modelVariant"></select></div></div><div class="actions"><button id="saveModel" class="primary">保存默认模型</button><button id="reload">重新载入</button></div></div>
<div class="card"><h2>小模型<span class="tag">可选</span></h2><p class="hint">用于生成标题等轻量任务，留空表示不设置。</p><div class="grid2"><div class="field"><label for="smallModel">模型</label><select id="smallModel"></select></div></div><div class="actions"><button id="saveSmallModel">保存小模型</button></div></div>
</section>
<section id="pane-providers" class="pane" role="tabpanel" hidden>
<div class="toolbar"><span class="inline">保存到</span><select id="providerScope"><option value="global">全局</option><option value="workspace">当前工作区</option></select></div>
<div class="split">
<aside class="card"><h2>供应商</h2><div id="providerList" class="items"></div><button id="newProvider" class="wide">+ 新建供应商</button></aside>
<div class="card">
<div class="detailHead"><div><h2 id="providerTitle">未选择供应商</h2><p id="providerSource" class="hint"></p></div><div class="actions"><button id="editProviderButton" hidden>编辑供应商</button><button id="deleteProvider" class="danger" hidden>删除供应商</button></div></div>
<form id="providerForm" class="form" hidden><div class="grid"><div class="field"><label for="customProviderId">供应商 ID</label><input id="customProviderId" placeholder="my-provider"></div><div class="field"><label for="customProviderName">名称</label><input id="customProviderName" placeholder="My Provider"></div><div class="field"><label for="baseURL">API Base URL</label><input id="baseURL" placeholder="https://api.example.com/v1"></div><div class="field"><label for="customApiKey">API Key</label><input id="customApiKey" type="password" autocomplete="off"></div></div><div class="actions"><button id="saveProvider" type="button" class="primary">保存供应商</button><button id="authorize" type="button">OAuth 登录</button><button id="cancelProvider" type="button" class="link">取消</button></div></form>
<div class="modelsHead"><h3>模型<span id="modelCount" class="tag"></span></h3><button id="newModel">+ 添加模型</button></div>
<div id="editModels" class="items"></div>
<form id="modelForm" class="form" hidden><div class="grid"><div class="field"><label for="customModelId">模型 ID</label><input id="customModelId" placeholder="model-name"></div><div class="field"><label for="customModelName">显示名称</label><input id="customModelName" placeholder="My Model"></div><div class="field"><label for="contextLength">上下文长度</label><input id="contextLength" type="number" min="1" placeholder="128000"></div><div class="field"><label for="outputLength">最大输出 tokens</label><input id="outputLength" type="number" min="1" placeholder="8192"></div><div class="field"><label for="customVariants">变体（逗号分隔）</label><input id="customVariants" placeholder="low, middle, high"></div></div><div class="actions"><button id="saveModelDef" type="button" class="primary">保存模型</button><button id="useModelDef" type="button">设为默认模型</button><button id="deleteModel" type="button" class="danger" hidden>删除模型</button><button id="cancelModel" type="button" class="link">取消</button></div></form>
</div>
</div>
</section>
<section id="pane-agents" class="pane" role="tabpanel" hidden>
<div class="card"><h2>默认智能体</h2><p class="hint">新会话默认使用的 agent。</p><div class="grid2"><div class="field"><label for="defaultAgent">Agent 名称</label><input id="defaultAgent" placeholder="build"></div></div><div class="actions"><select id="agentDefaultScope"><option value="global">全局</option><option value="workspace">当前工作区</option></select><button id="saveAgentDefault" class="primary">保存默认智能体</button></div></div>
<div class="card"><h2>智能体模型</h2><div class="grid"><div class="field"><label for="setupAgent">Agent</label><select id="setupAgent"></select></div><div class="field"><label for="agentModel">模型</label><select id="agentModel"></select></div><div class="field"><label for="agentVariant">变体</label><select id="agentVariant"></select></div></div><div class="actions"><select id="agentScope"><option value="global">全局</option><option value="workspace">当前工作区</option></select><button id="saveAgent" class="primary">保存智能体模型</button></div></div>
</section>
<section id="pane-plugins" class="pane" role="tabpanel" hidden>
<div class="card"><h2>插件</h2><p class="hint">默认安装到全局配置，所有工作区可用。只有显式选择“当前工作区”时才写入本项目。</p><div class="actions"><input id="pluginInput" placeholder="npm 包名或插件名"><button id="addPlugin">添加</button></div><div id="pluginList" class="items"></div><div class="actions"><span class="inline">安装到</span><select id="pluginScope"><option value="global">全局</option><option value="workspace">当前工作区</option></select><button id="installPlugins" class="primary">保存并重启 OpenCode</button><button id="showOutput">查看安装日志</button></div></div>
<div class="card"><h2>让智能体协助安装</h2><p class="hint">由 agent 调用工具完成插件安装与配置。</p><div class="grid"><div class="field"><label for="pluginAgent">Agent</label><select id="pluginAgent"></select></div><div class="field"><label for="pluginAgentModel">模型</label><select id="pluginAgentModel"></select></div><div class="field"><label for="pluginAgentVariant">变体</label><select id="pluginAgentVariant"></select></div></div><div class="actions"><button id="assistPlugin">让智能体安装</button></div><pre id="agentResult" class="result" hidden></pre></div>
</section>
<section id="pane-json" class="pane" role="tabpanel" hidden>
<div class="card"><div class="detailHead"><div><h2>配置 JSON</h2><p class="hint">只读快照。外部修改配置后点刷新。</p></div><div class="actions"><select id="jsonScope" aria-label="配置范围"><option value="global">全局</option><option value="workspace">当前工作区</option></select><button id="refreshJson">刷新</button><button id="copyJson">复制</button></div></div><pre id="config" class="json" aria-label="OpenCode JSON configuration"></pre></div>
</section>
</main>
<div id="status" role="status"></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi()
const el = id => document.getElementById(id)
const PANES = ['model', 'providers', 'agents', 'plugins', 'json']
let data, plugins = [], selectedProvider = '', pluginsDirty = false

function showTab(name) {
  for (const id of PANES) {
    el('tab-' + id).dataset.active = id === name ? 'true' : 'false'
    el('pane-' + id).hidden = id !== name
  }
}
function showForm(id) { el(id).hidden = false }
function hideForm(id) { el(id).hidden = true }
function setStatus(text) { el('status').textContent = text }
function configFor(scope) { return (scope === 'workspace' ? data?.workspaceConfig : data?.globalConfig) ?? {} }
function scopedProviders() { return configFor(el('providerScope').value).provider ?? {} }
function hasDefinition(map, id) { return Object.hasOwn(map ?? {}, id) }
function modelsOf(pid) { const found = data.providers.find(p => p.id === pid); return Object.values((found && found.models) || {}) }
function variantsOf(pid, mid) { const found = modelsOf(pid).find(m => m.id === mid); return Object.keys((found && found.variants) || {}) }
function parseRef(value) { const at = String(value).indexOf('/'); return at > 0 ? { providerID: String(value).slice(0, at), modelID: String(value).slice(at + 1) } : undefined }
function refParts(value) { const ref = parseRef(value); return ref ? { agentProviderID: ref.providerID, agentModelID: ref.modelID } : {} }
function parseVariants(value) { return value.split(',').map(item => item.trim()).filter(Boolean) }
function providerOptions() { return data.providers.map(p => ({ value: p.id, label: (p.name || p.id) + ' (' + p.id + ')' })) }
function modelOptions(pid) { return modelsOf(pid).map(m => ({ value: m.id, label: (m.name || m.id) + ' · ' + m.id + (data.defaults && data.defaults[pid] === m.id ? ' · 供应商默认' : '') })) }
function allModelRefs() { const options = []; for (const p of data.providers) { for (const m of Object.values(p.models || {})) options.push({ value: p.id + '/' + m.id, label: (p.name || p.id) + ' · ' + (m.name || m.id) }) } return options }

function fill(select, options, keepValue) {
  const previous = keepValue ? select.value : undefined
  select.innerHTML = ''
  for (const option of options) {
    const item = document.createElement('option')
    item.value = option.value
    item.textContent = option.label
    select.append(item)
  }
  if (previous !== undefined && Array.from(select.options).some(item => item.value === previous)) select.value = previous
}
function ensureValue(select, value) {
  if (!value) return
  if (Array.from(select.options).some(item => item.value === value)) { select.value = value; return }
  const item = document.createElement('option')
  item.value = value
  item.textContent = value
  select.append(item)
  select.value = value
}

function renderCurrentModel() {
  const root = el('currentModel')
  const selected = data.selectedModel
  const row = (label, value, cls) => {
    const line = document.createElement('div')
    line.className = 'layer' + (cls ? ' ' + cls : '')
    const key = document.createElement('span')
    key.className = 'layerLabel'
    key.textContent = label
    const val = document.createElement('span')
    val.className = 'layerValue'
    val.textContent = value
    line.append(key, val)
    return line
  }
  root.innerHTML = ''
  root.append(
    row('全局配置', data.globalConfig.model || '未设置', selected && selected.source === 'global' ? 'layerActive' : ''),
    row('工作区配置', data.workspaceConfig.model || '未设置', selected && selected.source === 'workspace' ? 'layerActive' : ''),
    row('供应商默认', selected && selected.source === 'opencode-default' ? selected.providerID + '/' + selected.modelID : '无', selected && selected.source === 'opencode-default' ? 'layerActive' : ''),
    row('生效模型', selected ? selected.providerID + '/' + selected.modelID + (data.selectedVariant ? ' · 变体 ' + data.selectedVariant : '') : '尚未配置模型', 'layerEffective'),
  )
}

function updateVariants() {
  const options = variantsOf(el('provider').value, el('model').value)
  const configured = config => { const p = config.provider && config.provider[el('provider').value]; const m = p && p.models && p.models[el('model').value]; return m && m.options && m.options.variant }
  const current = configured(configFor(el('modelScope').value)) || (el('modelScope').value === 'workspace' ? configured(data.globalConfig) : undefined)
  const select = el('modelVariant')
  fill(select, options.map(value => ({ value: value, label: value })), false)
  ensureValue(select, current)
  select.disabled = select.options.length === 0
}

function renderModelSelects() {
  const cfg = configFor(el('modelScope').value) || {}
  const selected = parseRef(cfg.model || '') || data.selectedModel
  fill(el('provider'), providerOptions(), false)
  ensureValue(el('provider'), selected && selected.providerID)
  fill(el('model'), modelOptions(el('provider').value), false)
  ensureValue(el('model'), selected && selected.modelID)
  updateVariants()
  fill(el('smallModel'), [{ value: '', label: '(未设置)' }].concat(allModelRefs()), false)
  ensureValue(el('smallModel'), typeof cfg.small_model === 'string' ? cfg.small_model : '')
}

function renderProviderList() {
  const root = el('providerList')
  root.innerHTML = ''
  if (!data.providers.length) {
    const empty = document.createElement('p')
    empty.className = 'empty'
    empty.textContent = '还没有供应商，点击下方新建。'
    root.append(empty)
    return
  }
  for (const p of data.providers) {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'item' + (p.id === selectedProvider ? ' itemActive' : '')
    const title = document.createElement('span')
    title.className = 'itemTitle'
    title.textContent = p.name || p.id
    const meta = document.createElement('span')
    meta.className = 'itemMeta'
    meta.textContent = p.id + ' · ' + Object.keys(p.models || {}).length + ' 个模型'
    row.append(title, meta)
    row.onclick = () => { selectedProvider = p.id; hideForm('providerForm'); hideForm('modelForm'); renderProviderDetail(); renderProviderList() }
    root.append(row)
  }
}

function renderProviderDetail() {
  const provider = data.providers.find(p => p.id === selectedProvider)
  el('providerTitle').textContent = provider ? (provider.name || provider.id) : '未选择供应商'
  el('providerSource').textContent = provider ? 'ID: ' + provider.id + ' · 来源: ' + (provider.source || 'config') : '从左侧选择一个供应商，或新建一个。'
  el('modelCount').textContent = provider ? String(Object.keys(provider.models || {}).length) : ''
  el('editProviderButton').hidden = !provider
  el('deleteProvider').hidden = !provider || !hasDefinition(scopedProviders(), selectedProvider)
  el('newModel').disabled = !provider
  renderEditModels()
}

function renderEditModels() {
  const root = el('editModels')
  root.innerHTML = ''
  const provider = data.providers.find(p => p.id === selectedProvider)
  const models = Object.entries(provider?.models ?? {})
  if (!models.length) {
    const empty = document.createElement('p')
    empty.className = 'empty'
    empty.textContent = selectedProvider === '__new__' ? '先保存供应商，再为它添加模型。' : '该供应商下还没有模型。'
    root.append(empty)
    return
  }
  for (const [key, m] of models) {
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'item'
    const title = document.createElement('span')
    title.className = 'itemTitle'
    title.textContent = m.name || m.id
    const meta = document.createElement('span')
    meta.className = 'itemMeta'
    meta.textContent = key + (m.id !== key ? ' · ' + m.id : '') + (m.limit?.context ? ' · 上下文 ' + m.limit.context : '')
    row.append(title, meta)
    row.onclick = () => { hideForm('providerForm'); fillModelForm(key, m); showForm('modelForm') }
    root.append(row)
  }
}

function renderProviderPane() {
  const preferred = parseRef(String((configFor(el('providerScope').value) || {}).model || ''))
  if (!selectedProvider || (selectedProvider !== '__new__' && !data.providers.some(p => p.id === selectedProvider))) {
    selectedProvider = preferred && data.providers.some(p => p.id === preferred.providerID) ? preferred.providerID : (data.providers[0] ? data.providers[0].id : '')
  }
  renderProviderList()
  renderProviderDetail()
}

function fillProviderForm() {
  const isNew = selectedProvider === '__new__'
  const found = data.providers.find(p => p.id === selectedProvider) || {}
  const meta = data.providerMeta[el('providerScope').value]?.[selectedProvider] || {}
  el('customProviderId').value = isNew ? '' : selectedProvider
  el('customProviderId').disabled = !isNew
  el('customProviderName').value = isNew ? '' : (meta.name || found.name || '')
  el('baseURL').value = isNew ? '' : (meta.baseURL || '')
  el('customApiKey').value = ''
  el('customApiKey').placeholder = meta.hasApiKey ? '留空则保留已保存的 key' : 'API Key'
}

function fillModelForm(key, m) {
  const configured = scopedProviders()[selectedProvider]?.models?.[key]
  el('customModelId').value = key
  el('customModelId').disabled = true
  el('customModelName').value = configured?.name ?? m.name ?? ''
  el('contextLength').value = configured?.limit?.context ?? m.limit?.context ?? ''
  el('outputLength').value = configured?.limit?.output ?? m.limit?.output ?? ''
  el('customVariants').value = Object.keys(configured?.variants ?? m.variants ?? {}).join(', ')
  el('deleteModel').hidden = !hasDefinition(scopedProviders()[selectedProvider]?.models, key)
}
function clearModelForm() {
  hideForm('deleteModel')
  el('customModelId').disabled = false
  for (const id of ['customModelId', 'customModelName', 'contextLength', 'outputLength', 'customVariants']) el(id).value = ''
}

function fillAgentSelects(agentId, modelId, variantId) {
  const agent = data.agents.find(a => a.name === el(agentId).value)
  const config = agentId === 'setupAgent' ? configFor(el('agentScope').value).agent?.[el(agentId).value] : undefined
  const preferred = config?.model || (agent && agent.model ? agent.model.providerID + '/' + agent.model.modelID : (data.selectedModel ? data.selectedModel.providerID + '/' + data.selectedModel.modelID : ''))
  fill(el(modelId), allModelRefs(), false)
  ensureValue(el(modelId), preferred)
  updateAgentVariants(modelId, variantId, config ? config.variant : agent && agent.variant)
}

function updateAgentVariants(modelId, variantId, current) {
  const ref = parseRef(el(modelId).value)
  const options = ref ? variantsOf(ref.providerID, ref.modelID) : []
  if (current && options.indexOf(current) < 0) options.push(current)
  fill(el(variantId), [{ value: '', label: '(默认)' }].concat(options.map(value => ({ value: value, label: value }))), false)
  if (current) el(variantId).value = current
}

function renderAgentPane() {
  const options = data.agents.map(a => ({ value: a.name, label: a.name }))
  fill(el('setupAgent'), options, true)
  fill(el('pluginAgent'), options, true)
  if (!el('setupAgent').value && options.length) el('setupAgent').value = options[0].value
  if (!el('pluginAgent').value && options.length) el('pluginAgent').value = options[0].value
  el('defaultAgent').value = String((configFor(el('agentDefaultScope').value) || {}).default_agent || '')
  fillAgentSelects('setupAgent', 'agentModel', 'agentVariant')
  fillAgentSelects('pluginAgent', 'pluginAgentModel', 'pluginAgentVariant')
}

function syncPlugins() { const value = (configFor(el('pluginScope').value) || {}).plugin; plugins = Array.isArray(value) ? value.slice() : []; pluginsDirty = false }
function renderPlugins() {
  const root = el('pluginList')
  root.innerHTML = ''
  if (!plugins.length) {
    const empty = document.createElement('p')
    empty.className = 'empty'
    empty.textContent = '还没有插件。'
    root.append(empty)
    return
  }
  for (const value of plugins) {
    const row = document.createElement('div')
    row.className = 'item'
    const label = document.createElement('span')
    label.className = 'itemTitle'
    label.textContent = typeof value === 'string' ? value : JSON.stringify(value)
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'link'
    remove.textContent = '移除'
    remove.onclick = () => { plugins = plugins.filter(item => item !== value); pluginsDirty = true; renderPlugins() }
    row.append(label, remove)
    root.append(row)
  }
}

function renderJson() { el('config').textContent = JSON.stringify(configFor(el('jsonScope').value) || {}, null, 2) }

function renderAll() {
  renderCurrentModel()
  renderModelSelects()
  renderProviderPane()
  renderAgentPane()
  if (!pluginsDirty) syncPlugins()
  renderPlugins()
  renderJson()
}

function saveGraphical(mode, extra, scope) { vscode.postMessage(Object.assign({ type: 'saveGraphical', mode: mode, scope: scope }, extra)) }

for (const id of PANES) el('tab-' + id).onclick = () => showTab(id)
el('modelScope').addEventListener('change', renderModelSelects)
el('provider').addEventListener('change', () => { fill(el('model'), modelOptions(el('provider').value), true); updateVariants() })
el('model').addEventListener('change', updateVariants)
el('providerScope').addEventListener('change', () => {
  if (!data) return
  hideForm('providerForm')
  hideForm('modelForm')
  if (selectedProvider === '__new__') selectedProvider = ''
  renderProviderPane()
})
el('agentDefaultScope').addEventListener('change', () => { el('defaultAgent').value = String((configFor(el('agentDefaultScope').value) || {}).default_agent || '') })
el('setupAgent').addEventListener('change', () => fillAgentSelects('setupAgent', 'agentModel', 'agentVariant'))
el('agentScope').addEventListener('change', () => { if (data) fillAgentSelects('setupAgent', 'agentModel', 'agentVariant') })
el('agentModel').addEventListener('change', () => { if (data) updateAgentVariants('agentModel', 'agentVariant') })
el('pluginAgent').addEventListener('change', () => fillAgentSelects('pluginAgent', 'pluginAgentModel', 'pluginAgentVariant'))
el('pluginAgentModel').addEventListener('change', () => { if (data) updateAgentVariants('pluginAgentModel', 'pluginAgentVariant') })
el('pluginScope').addEventListener('change', () => { syncPlugins(); renderPlugins() })
el('jsonScope').addEventListener('change', renderJson)
el('reload').onclick = () => vscode.postMessage({ type: 'ready' })
el('refreshJson').onclick = () => vscode.postMessage({ type: 'ready' })
el('saveModel').onclick = () => saveGraphical('model', { providerID: el('provider').value, modelID: el('model').value, variant: el('modelVariant').value || undefined }, el('modelScope').value)
el('saveSmallModel').onclick = () => saveGraphical('general', { smallModel: el('smallModel').value }, el('modelScope').value)
el('newProvider').onclick = () => { selectedProvider = '__new__'; renderProviderPane(); fillProviderForm(); showForm('providerForm'); hideForm('modelForm'); el('providerTitle').textContent = '新建供应商'; el('providerSource').textContent = '填写 ID、名称和 API Base URL 后保存。' }
el('editProviderButton').onclick = () => { hideForm('modelForm'); fillProviderForm(); showForm('providerForm') }
el('deleteProvider').onclick = () => {
  if (hasDefinition(scopedProviders(), selectedProvider)) vscode.postMessage({ type: 'deleteProvider', scope: el('providerScope').value, providerID: selectedProvider })
}
el('cancelProvider').onclick = () => hideForm('providerForm')
el('saveProvider').onclick = () => {
  const isNew = selectedProvider === '__new__'
  const id = isNew ? el('customProviderId').value.trim() : selectedProvider
  if (!id) { setStatus('请填写供应商 ID。'); return }
  selectedProvider = id
  saveGraphical('provider', { providerID: id, providerName: el('customProviderName').value.trim(), baseURL: el('baseURL').value.trim(), apiKey: el('customApiKey').value || undefined }, el('providerScope').value)
}
el('authorize').onclick = () => { if (selectedProvider && selectedProvider !== '__new__') vscode.postMessage({ type: 'authorize', providerID: selectedProvider }); else setStatus('请先选择一个已有供应商。') }
el('newModel').onclick = () => { hideForm('providerForm'); clearModelForm(); showForm('modelForm') }
el('cancelModel').onclick = () => hideForm('modelForm')
el('deleteModel').onclick = () => {
  const modelID = el('customModelId').value
  if (el('customModelId').disabled && hasDefinition(scopedProviders()[selectedProvider]?.models, modelID)) {
    vscode.postMessage({ type: 'deleteModel', scope: el('providerScope').value, providerID: selectedProvider, modelID })
  }
}
el('saveModelDef').onclick = () => {
  if (!selectedProvider || selectedProvider === '__new__') { setStatus('请先选择一个已有供应商。'); return }
  saveGraphical('modelDef', { providerID: selectedProvider, modelID: el('customModelId').value.trim(), modelName: el('customModelName').value.trim(), contextLength: Number(el('contextLength').value) || undefined, outputLength: Number(el('outputLength').value) || undefined, variants: parseVariants(el('customVariants').value) }, el('providerScope').value)
}
el('useModelDef').onclick = () => {
  if (!selectedProvider || selectedProvider === '__new__') { setStatus('请先选择一个已有供应商。'); return }
  saveGraphical('model', { providerID: selectedProvider, modelID: el('customModelId').value.trim() }, el('modelScope').value)
  showTab('model')
}
el('saveAgentDefault').onclick = () => saveGraphical('general', { defaultAgent: el('defaultAgent').value }, el('agentDefaultScope').value)
el('saveAgent').onclick = () => saveGraphical('agent', Object.assign({ agentName: el('setupAgent').value, agentVariant: el('agentVariant').value || undefined }, refParts(el('agentModel').value)), el('agentScope').value)
el('addPlugin').onclick = () => { const value = el('pluginInput').value.trim(); if (value && plugins.indexOf(value) < 0) { plugins.push(value); pluginsDirty = true; renderPlugins() } el('pluginInput').value = '' }
el('installPlugins').onclick = () => { pluginsDirty = false; vscode.postMessage({ type: 'installPlugins', scope: el('pluginScope').value, plugins: plugins }) }
el('showOutput').onclick = () => vscode.postMessage({ type: 'showOutput' })
el('assistPlugin').onclick = () => {
  if (!el('pluginAgent').value) { setStatus('请先选择一个 agent。'); return }
  setStatus('智能体正在处理…')
  vscode.postMessage(Object.assign({ type: 'assistPlugin', scope: el('pluginScope').value, agentName: el('pluginAgent').value, plugins: plugins, agentVariant: el('pluginAgentVariant').value || undefined }, refParts(el('pluginAgentModel').value)))
}
el('copyJson').onclick = () => vscode.postMessage({ type: 'copyJson', scope: el('jsonScope').value })
window.addEventListener('message', event => {
  const message = event.data
  if (message.type === 'state') { data = message.payload; renderAll() }
  else if (message.type === 'saved') setStatus('已保存，并从 OpenCode 重新载入配置。')
  else if (message.type === 'deleted') { hideForm('providerForm'); hideForm('modelForm'); setStatus(message.message) }
  else if (message.type === 'copied') setStatus('JSON 已复制到剪贴板。')
  else if (message.type === 'apiKeySaved') setStatus('API Key 已由 OpenCode 安全保存。')
  else if (message.type === 'error') setStatus(message.message)
  else if (message.type === 'pluginProgress') setStatus(message.message)
  else if (message.type === 'agentProgress') setStatus(message.message)
  else if (message.type === 'agentResult') { const result = el('agentResult'); result.hidden = false; result.textContent = message.message; setStatus('智能体已完成。') }
  else if (message.type === 'agentError') setStatus(message.message)
})
showTab('model')
vscode.postMessage({ type: 'ready' })
</script></body></html>`
}

function parsePluginValue(value: string) {
  if (!value.trim().startsWith("[")) {
    return value
  }
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : value
  } catch {
    return value
  }
}

function providerMeta(...configs: Record<string, unknown>[]) {
  const meta: Record<string, ProviderMetaEntry> = Object.create(null)
  const apply = (config: Record<string, unknown>) => {
    const providers = config.provider
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) return
    for (const [id, raw] of Object.entries(providers)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
      const value = raw as { name?: unknown; options?: { baseURL?: unknown; apiKey?: unknown } }
      const current = meta[id] ?? {}
      meta[id] = {
        ...current,
        ...(typeof value.name === "string" ? { name: value.name } : {}),
        ...(typeof value.options?.baseURL === "string" ? { baseURL: value.options.baseURL } : {}),
        ...(typeof value.options?.apiKey === "string" && value.options.apiKey ? { hasApiKey: true } : {}),
      }
    }
  }
  for (const config of configs) apply(config)
  return meta
}

type ProviderMetaEntry = { name?: string; baseURL?: string; hasApiKey?: boolean }

function restorePluginValues(config: Record<string, unknown>, requested: unknown[]) {
  const original = Array.isArray(config.plugin) ? config.plugin : []
  const redacted = redactConfigSecrets({ plugin: original }).plugin as unknown[]
  return requested.flatMap(entry => {
    if (typeof entry === "string" && entry.trim()) return [parsePluginValue(entry.trim())]
    if (Array.isArray(entry)) {
      const match = redacted.findIndex(item => JSON.stringify(item) === JSON.stringify(entry))
      if (match >= 0) return [original[match]]
      throw new Error("OpenCode plugin options have changed. Reload settings before saving.")
    }
    return []
  })
}

function pluginsDescription(plugins: unknown[]) {
  const names = plugins.flatMap(entry => typeof entry === "string" ? [entry] : Array.isArray(entry) && typeof entry[0] === "string" ? [entry[0]] : [])
  return names.length ? names.join(", ") : "the configured plugins"
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
