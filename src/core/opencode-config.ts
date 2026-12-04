import type { Client, ProviderInfo } from "./sdk"

export type OpenCodeConfig = Record<string, unknown>
export type SettingsModelSource = "global" | "workspace" | "opencode-default"
export type SettingsModel = {
  providerID: string
  modelID: string
  source: SettingsModelSource
}

export type ProviderMetaInput = {
  id: string
  name: string
  baseURL: string
  apiKey?: string
  sdkPackage?: string
}

export type ProviderModelInput = {
  modelID: string
  modelName: string
  contextLength?: number
  outputLength?: number
  variants?: string[]
}

export function setModelVariant(config: OpenCodeConfig, providerID: string, modelID: string, variant?: string) {
  const providers = isRecord(config.provider) ? config.provider : {}
  const provider = isRecord(providers[providerID]) ? providers[providerID] as Record<string, unknown> : {}
  const models = isRecord(provider.models) ? provider.models : {}
  const model = isRecord(models[modelID]) ? models[modelID] as Record<string, unknown> : {}
  const options = isRecord(model.options) ? model.options : {}
  return {
    ...config,
    provider: {
      ...providers,
      [providerID]: {
        ...provider,
        models: {
          ...models,
          [modelID]: {
            ...model,
            options: { ...options, variant: variant || undefined },
          },
        },
      },
    },
  }
}

export function getModelVariant(config: OpenCodeConfig | undefined, providerID: string, modelID: string) {
  if (!config || !isRecord(config.provider)) return undefined
  const provider = config.provider[providerID]
  if (!isRecord(provider) || !isRecord(provider.models)) return undefined
  const model = provider.models[modelID]
  if (!isRecord(model) || !isRecord(model.options)) return undefined
  return typeof model.options.variant === "string" ? model.options.variant : undefined
}

export function setAgentModelVariant(config: OpenCodeConfig, agentName: string, providerID: string, modelID: string, variant?: string) {
  if (!agentName) return { ...config }
  const agents = isRecord(config.agent) ? config.agent : {}
  const current = isRecord(agents[agentName]) ? agents[agentName] as Record<string, unknown> : {}
  const model = modelConfigValue(providerID, modelID)
  return {
    ...config,
    agent: {
      ...agents,
      [agentName]: {
        ...current,
        ...(model ? { model } : {}),
        variant: variant || undefined,
      },
    },
  }
}

export function parseOpenCodeConfig(text: string): OpenCodeConfig {
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("OpenCode config must be a JSON object")
  }
  return value as OpenCodeConfig
}

export function modelConfigValue(providerID: string, modelID: string) {
  return providerID.trim() && modelID.trim() ? `${providerID.trim()}/${modelID.trim()}` : undefined
}

export function parseModelConfigValue(value: unknown) {
  if (typeof value !== "string") {
    return undefined
  }
  const separator = value.indexOf("/")
  if (separator <= 0 || separator === value.length - 1) {
    return undefined
  }
  return {
    providerID: value.slice(0, separator),
    modelID: value.slice(separator + 1),
  }
}

export function resolveSettingsModel(
  workspaceConfig: OpenCodeConfig | undefined,
  globalConfig: OpenCodeConfig | undefined,
  defaults: Record<string, string> | undefined,
  providers: Array<{ id: string; models?: Record<string, { id: string }> }>,
): SettingsModel | undefined {
  const configured = [
    { value: workspaceConfig?.model, source: "workspace" as const },
    { value: globalConfig?.model, source: "global" as const },
  ]

  for (const item of configured) {
    const model = parseModelConfigValue(item.value)
    if (model && hasModel(providers, model.providerID, model.modelID)) {
      return { ...model, source: item.source }
    }
  }

  for (const provider of providers) {
    const modelID = defaults?.[provider.id]
    if (modelID && hasModel(providers, provider.id, modelID)) {
      return { providerID: provider.id, modelID, source: "opencode-default" }
    }
  }

  return undefined
}

export function setConfigModel(config: OpenCodeConfig, providerID: string, modelID: string) {
  const value = modelConfigValue(providerID, modelID)
  if (!value) {
    return { ...config }
  }
  return { ...config, model: value }
}

export function setConfigPlugins(config: OpenCodeConfig, plugins: unknown[]) {
  return { ...config, plugin: plugins }
}

export function setProviderMeta(config: OpenCodeConfig, input: ProviderMetaInput) {
  const providers: Record<string, unknown> = isRecord(config.provider) ? config.provider : {}
  const existing: Record<string, unknown> = isRecord(providers[input.id]) ? providers[input.id] as Record<string, unknown> : {}
  const options: Record<string, unknown> = isRecord(existing.options) ? existing.options : {}
  return {
    ...config,
    provider: {
      ...providers,
      [input.id]: {
        ...existing,
        name: input.name,
        npm: input.sdkPackage || "@ai-sdk/openai-compatible",
        options: {
          ...options,
          baseURL: input.baseURL,
          ...(input.apiKey ? { apiKey: input.apiKey } : {}),
        },
      },
    },
  }
}

export function setProviderModel(config: OpenCodeConfig, providerID: string, input: ProviderModelInput) {
  const providers: Record<string, unknown> = isRecord(config.provider) ? config.provider : {}
  const existing: Record<string, unknown> = isRecord(providers[providerID]) ? providers[providerID] as Record<string, unknown> : {}
  const models: Record<string, unknown> = isRecord(existing.models) ? existing.models : {}
  const existingModel = isRecord(models[input.modelID]) ? models[input.modelID] as Record<string, unknown> : {}
  const existingLimit = isRecord(existingModel.limit) ? existingModel.limit : {}
  const limit = {
    ...existingLimit,
    ...(input.contextLength ? { context: input.contextLength } : {}),
    ...(input.outputLength ? { output: input.outputLength } : {}),
  }
  return {
    ...config,
    provider: {
      ...providers,
      [providerID]: {
        ...existing,
        models: {
          ...models,
          [input.modelID]: {
            ...existingModel,
            id: existingModel.id ?? input.modelID,
            name: input.modelName,
            ...(input.variants?.length ? {
              variants: {
                ...(isRecord(existingModel.variants) ? existingModel.variants : {}),
                ...Object.fromEntries(input.variants.map((variant) => [variant, {}])),
              },
            } : {}),
            ...(Object.keys(limit).length ? { limit } : {}),
          },
        },
      },
    },
  }
}

export function mergeProviders(providers: ProviderInfo[], ...configs: OpenCodeConfig[]): ProviderInfo[] {
  const merged = new Map<string, ProviderInfo>(providers.map((provider) => [provider.id, { ...provider, models: { ...(provider.models ?? {}) } }]))
  for (const config of configs) {
    const configuredProviders = config.provider
    if (!isRecord(configuredProviders)) continue
    for (const [id, raw] of Object.entries(configuredProviders)) {
      if (!isRecord(raw)) continue
      const current: ProviderInfo = merged.get(id) ?? { id, models: {} }
      const models = current.models ?? {}
      for (const [modelID, model] of Object.entries(isRecord(raw.models) ? raw.models : {})) {
        if (!isRecord(model)) continue
        const base = models[modelID]
        const variants = { ...base?.variants }
        for (const [name, value] of Object.entries(isRecord(model.variants) ? model.variants : {})) {
          if (isRecord(value)) variants[name] = value
        }
        models[modelID] = {
          ...base,
          id: typeof model.id === "string" && model.id ? model.id : base?.id ?? modelID,
          name: typeof model.name === "string" ? model.name : base?.name,
          ...(Object.keys(variants).length ? { variants } : {}),
          ...(isRecord(model.limit) ? {
            limit: {
              ...base?.limit,
              ...(typeof model.limit.context === "number" ? { context: model.limit.context } : {}),
              ...(typeof model.limit.output === "number" ? { output: model.limit.output } : {}),
            },
          } : {}),
        }
      }
      merged.set(id, { ...current, models, name: typeof raw.name === "string" ? raw.name : current.name })
    }
  }
  return [...merged.values()]
}

export function parsePluginInstallState(config: OpenCodeConfig, installed: string[]) {
  const configured = Array.isArray(config.plugin) ? config.plugin.map(pluginName) : []
  return configured.map((name) => ({
    name,
    status: installed.includes(name) ? "loaded" as const : "configured" as const,
  }))
}

export function redactConfigSecrets(config: OpenCodeConfig): OpenCodeConfig {
  const redact = (value: unknown, key?: string): unknown => {
    if (key && /(?:api.?key|token|secret|password|authorization)/i.test(key)) {
      return typeof value === "string" && value.length > 0 ? "••••••••" : value
    }
    if (Array.isArray(value)) return value.map((item) => redact(item))
    if (!isRecord(value)) return value
    return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redact(child, childKey)]))
  }
  return redact(config) as OpenCodeConfig
}

export async function loadOpenCodeSettings(client: Client, directory: string) {
  const [global, workspace, providers] = await Promise.all([
    client.global.config.get(),
    client.config.get({ directory }),
    client.config.providers({ directory }),
  ])
  return {
    globalConfig: global.data,
    workspaceConfig: workspace.data,
    providers: providers.data?.providers ?? [],
    defaults: providers.data?.default ?? {},
  }
}

export async function saveOpenCodeConfig(client: Client, directory: string, scope: "global" | "workspace", config: OpenCodeConfig) {
  if (scope === "global") {
    return await client.global.config.update({ config })
  }
  return await client.config.update({ directory, config })
}

function hasModel(providers: Array<{ id: string; models?: Record<string, { id: string }> }>, providerID: string, modelID: string) {
  return providers.some((provider) => provider.id === providerID && Object.values(provider.models ?? {}).some((model) => model.id === modelID))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function pluginName(plugin: unknown): string {
  if (typeof plugin === "string") return plugin
  if (Array.isArray(plugin) && typeof plugin[0] === "string") return plugin[0]
  return String(plugin)
}
