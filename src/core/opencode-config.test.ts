import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { mergeProviders, modelConfigValue, parseModelConfigValue, parseOpenCodeConfig, redactConfigSecrets, resolveSettingsModel, setAgentModelVariant, setConfigModel, setConfigPlugins, setProviderMeta, setProviderModel, setModelVariant } from "./opencode-config"

describe("OpenCode config helpers", () => {
  test("parses a JSON object while rejecting arrays and primitive values", () => {
    assert.deepEqual(parseOpenCodeConfig('{"model":"openai/gpt-4.1","plugin":["sample"]}'), {
      model: "openai/gpt-4.1",
      plugin: ["sample"],
    })
    assert.throws(() => parseOpenCodeConfig("[]"), /JSON object/)
    assert.throws(() => parseOpenCodeConfig("null"), /JSON object/)
  })

  test("builds the OpenCode model reference from provider and model ids", () => {
    assert.equal(modelConfigValue("openai", "gpt-4.1"), "openai/gpt-4.1")
    assert.equal(modelConfigValue("", "gpt-4.1"), undefined)
    assert.equal(modelConfigValue("openai", ""), undefined)
  })

  test("sets and clears the configured default variant", () => {
    const config = { provider: { custom: { models: { one: { id: "one", variants: { low: {}, high: {} } } } } } }
    assert.deepEqual(setModelVariant(config, "custom", "one", "high"), {
      provider: { custom: { models: { one: { id: "one", variants: { low: {}, high: {} }, options: { variant: "high" } } } } },
    })
    assert.deepEqual(setAgentModelVariant({}, "helper", "custom", "one", "low"), {
      agent: { helper: { model: "custom/one", variant: "low" } },
    })
  })

  test("uses the current config before OpenCode's provider default", () => {
    const providers: Array<{ id: string; models: Record<string, { id: string }> }> = [
      { id: "openai", models: { "gpt-4.1": { id: "gpt-4.1" } } },
      { id: "anthropic", models: { "claude-sonnet": { id: "claude-sonnet" } } },
    ]

    assert.deepEqual(parseModelConfigValue("openai/gpt-4.1"), { providerID: "openai", modelID: "gpt-4.1" })
    assert.equal(parseModelConfigValue("invalid"), undefined)
    assert.deepEqual(resolveSettingsModel({ model: "openai/gpt-4.1" }, undefined, { anthropic: "claude-sonnet" }, providers), {
      providerID: "openai",
      modelID: "gpt-4.1",
      source: "workspace",
    })
    assert.deepEqual(resolveSettingsModel({}, {}, { anthropic: "claude-sonnet" }, providers), {
      providerID: "anthropic",
      modelID: "claude-sonnet",
      source: "opencode-default",
    })
  })

  test("updates graphical settings without discarding other configuration", () => {
    const config = {
      model: "old/model",
      mcp: { docs: { type: "remote", url: "https://example.com" } },
      plugin: ["old-plugin"],
    }

    assert.deepEqual(setConfigModel(config, "openai", "gpt-4.1"), {
      model: "openai/gpt-4.1",
      mcp: config.mcp,
      plugin: config.plugin,
    })
    assert.deepEqual(setConfigPlugins(config, ["one", ["two", { enabled: true }]]), {
      model: config.model,
      mcp: config.mcp,
      plugin: ["one", ["two", { enabled: true }]],
    })
  })

  test("updates provider metadata without touching its models or the configured model", () => {
    const config = { model: "custom/one", provider: { custom: { name: "Old", models: { one: { name: "One" } } } } }
    assert.deepEqual(setProviderMeta(config, {
      id: "custom",
      name: "My API",
      baseURL: "https://api.example/v1",
      apiKey: "secret",
    }), {
      model: "custom/one",
      provider: { custom: {
        name: "My API",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://api.example/v1", apiKey: "secret" },
        models: { one: { name: "One" } },
      } },
    })
  })

  test("adds a model under an existing provider without changing provider metadata", () => {
    const config = { model: "custom/old", provider: { custom: { name: "Custom", npm: "custom-sdk", options: { baseURL: "https://api.example" }, models: { old: { name: "Old" } } } } }
    assert.deepEqual(setProviderModel(config, "custom", {
      modelID: "new-model",
      modelName: "New Model",
      contextLength: 1000,
      variants: ["low", "high"],
    }), {
      model: "custom/old",
      provider: { custom: {
        name: "Custom",
        npm: "custom-sdk",
        options: { baseURL: "https://api.example" },
        models: {
          old: { name: "Old" },
          "new-model": { id: "new-model", name: "New Model", variants: { low: {}, high: {} }, limit: { context: 1000 } },
        },
      } },
    })
  })

  test("merges configured providers into discovered providers while keeping variants", () => {
    const discovered = [{ id: "custom", models: { one: { id: "one", variants: { high: {} } } } }]
    const merged = mergeProviders(discovered, {
      provider: {
        custom: { name: "Custom", models: { one: { variants: { low: {} } }, two: { id: "two", variants: { medium: {} } } } },
        solo: { name: "Solo", models: { solo: { id: "solo" } } },
      },
    })
    assert.deepEqual(merged, [
      { id: "custom", name: "Custom", models: {
        one: { id: "one", name: undefined, variants: { high: {}, low: {} } },
        two: { id: "two", name: undefined, variants: { medium: {} } },
      } },
      { id: "solo", name: "Solo", models: { solo: { id: "solo", name: undefined } } },
    ])
  })

  test("editing a model by its config key preserves the upstream model ID", () => {
    const config = { provider: { custom: { models: { alias: { id: "vendor/actual", name: "Before" } } } } }
    assert.deepEqual(setProviderModel(config, "custom", { modelID: "alias", modelName: "After" }), {
      provider: { custom: { models: { alias: { id: "vendor/actual", name: "After" } } } },
    })
  })

  test("redacts credentials from JSON display and clipboard data", () => {
    assert.deepEqual(redactConfigSecrets({
      provider: { custom: { options: { apiKey: "secret", baseURL: "https://api.example" } } },
      mcp: { service: { token: "token-value" } },
    }), {
      provider: { custom: { options: { apiKey: "••••••••", baseURL: "https://api.example" } } },
      mcp: { service: { token: "••••••••" } },
    })
  })
})
