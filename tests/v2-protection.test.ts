import assert from "node:assert/strict"
import test from "node:test"
import { defaultConfig, type PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { createSessionState, syncToolCache, type WithParts } from "../lib/state"
import { deduplicate } from "../lib/strategies/deduplication"
import { purgeErrors } from "../lib/strategies/purge-errors"
import { appendProtectedTools } from "../lib/compress/protected-content"
import { buildSearchContext, resolveSelection } from "../lib/compress/search"
import { isToolProtected } from "../lib/protected-patterns"
import { getSubAgentId, mergeSubagentResult } from "../lib/subagents/subagent-results"

const logger = new Logger(false)
const config = {
    manualMode: { automaticStrategies: true },
    turnProtection: { enabled: false, turns: 4 },
    protectedFilePatterns: ["**/protected.txt"],
    strategies: {
        deduplication: { enabled: true, protectedTools: [] },
        purgeErrors: { enabled: true, turns: 1, protectedTools: [] },
    },
} as PluginConfig

test("Code Mode protections survive caching, strategy selection, and compression", async () => {
    const state = createSessionState()
    state.currentTurn = 10
    const messages = ["first", "second", "failed"].map((id) => ({
        info: { id, role: "assistant", time: { created: 1 } },
        parts: [
            {
                type: "tool",
                tool: "execute",
                callID: id,
                state: {
                    status: id === "failed" ? "error" : "completed",
                    input: { code: "return await tools.read({path: 'protected.txt'})" },
                    output: "PROTECTED_OUTPUT and another tool's output",
                    error: "Failed operation",
                    metadata: {
                        toolCalls: [
                            {
                                tool: "read",
                                input: { path: "/project/protected.txt" },
                                status: "completed",
                            },
                        ],
                    },
                },
            },
        ],
    })) as unknown as WithParts[]
    syncToolCache(state, config, logger, messages)
    state.toolIdList = ["first", "second", "failed"]
    deduplicate(state, logger, config, messages)
    purgeErrors(state, logger, config, messages)
    assert.equal(state.prune.tools.size, 0)

    const context = buildSearchContext(state, messages)
    const boundary = { kind: "message" as const, rawIndex: 0, messageId: "first" }
    const selection = resolveSelection(context, boundary, boundary)
    const summary = await appendProtectedTools(
        {},
        state,
        false,
        "SUMMARY",
        selection,
        context,
        [],
        config.protectedFilePatterns,
    )
    assert.match(summary, /PROTECTED_OUTPUT and another tool's output/)

    const unprotected = { ...config, protectedFilePatterns: [] }
    deduplicate(state, logger, unprotected, messages)
    purgeErrors(state, logger, unprotected, messages)
    assert.deepEqual([...state.prune.tools.keys()], ["first", "second", "failed"])
})

test("Code Mode honors protected tool names as well as file paths", () => {
    const metadata = { toolCalls: [{ tool: "skill", input: { name: "example" } }] }
    assert.equal(isToolProtected("execute", {}, ["skill"], [], metadata), true)
    assert.equal(isToolProtected("execute", {}, [], [], metadata), false)
    assert.equal(
        isToolProtected(
            "read",
            { path: "/project/protected.txt" },
            [],
            config.protectedFilePatterns,
        ),
        true,
    )
})

test("compress defaults do not protect task or subagent outputs", async () => {
    const protectedTools = defaultConfig.compress.protectedTools
    assert.deepEqual(protectedTools, ["skill", "todowrite", "todoread"])

    const state = createSessionState()
    const messages = ["task", "subagent"].map((tool) => ({
        info: { id: `${tool}-call`, role: "assistant", time: { created: 1 } },
        parts: [
            {
                type: "tool",
                tool,
                callID: `${tool}-call`,
                state: { status: "completed", input: {}, output: `${tool} output` },
            },
        ],
    })) as unknown as WithParts[]
    const context = buildSearchContext(state, messages)
    const start = { kind: "message" as const, rawIndex: 0, messageId: "task-call" }
    const end = { kind: "message" as const, rawIndex: 1, messageId: "subagent-call" }
    const selection = resolveSelection(context, start, end)

    const summary = await appendProtectedTools(
        {},
        state,
        false,
        "SUMMARY",
        selection,
        context,
        protectedTools,
    )

    assert.equal(summary, "SUMMARY")

    const optedIn = await appendProtectedTools({}, state, false, "SUMMARY", selection, context, [
        "task",
    ])
    assert.match(optedIn, /### Tool: task\ntask output/)
})

test("protected tool outputs are appended at most once", async () => {
    const state = createSessionState()
    const outputs = ["REPEATED BODY", "REPEATED BODY", "DISTINCT BODY"]
    const messages = outputs.map((output, index) => ({
        info: { id: `message-${index}`, role: "assistant", time: { created: 1 } },
        parts: [
            {
                type: "tool",
                tool: "skill",
                callID: `call-${index}`,
                state: { status: "completed", input: {}, output },
            },
        ],
    })) as unknown as WithParts[]
    const context = buildSearchContext(state, messages)
    const start = { kind: "message" as const, rawIndex: 0, messageId: "message-0" }
    const end = { kind: "message" as const, rawIndex: 2, messageId: "message-2" }
    const selection = resolveSelection(context, start, end)

    const repeatedSection = "\n### Tool: skill\nREPEATED BODY"
    const existing = `SUMMARY${repeatedSection}`
    const merged = await appendProtectedTools({}, state, false, existing, selection, context, [
        "skill",
    ])
    assert.equal(merged.match(/### Tool: skill\nREPEATED BODY/g)?.length, 1)
    assert.equal(merged.match(/### Tool: skill\nDISTINCT BODY/g)?.length, 1)

    const fresh = await appendProtectedTools({}, state, false, "SUMMARY", selection, context, [
        "skill",
    ])
    assert.equal(fresh.match(/### Tool: skill\nREPEATED BODY/g)?.length, 1)
    assert.equal(fresh.match(/### Tool: skill\nDISTINCT BODY/g)?.length, 1)
})

test("subagent expansion preserves both host wrapper formats", () => {
    for (const [metadata, original, expected] of [
        [
            { sessionId: "ses_child" },
            "<task_result>old</task_result>",
            "<task_result>new</task_result>",
        ],
        [
            { sessionID: "ses_child" },
            '<subagent sessionID="ses_child" state="completed">old</subagent>',
            '<subagent sessionID="ses_child" state="completed">new</subagent>',
        ],
    ] as const) {
        assert.equal(getSubAgentId({ state: { metadata } }), "ses_child")
        assert.equal(mergeSubagentResult(original, "new"), expected)
    }
})
