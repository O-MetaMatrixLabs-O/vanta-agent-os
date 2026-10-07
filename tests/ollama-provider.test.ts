import { describe, expect, it, vi } from "vitest";
import { OllamaProvider, type FetchLike } from "../src/model/providers/ollama.js";
import { ModelError } from "../src/model/types.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("[1] OllamaProvider — successful local model interaction (mocked HTTP)", () => {
  it("sends the expected /api/chat request and normalizes the reply", async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({
        model: "llama3.2",
        message: { role: "assistant", content: "Hello from Ollama" },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 12,
        eval_count: 5,
      }),
    );
    const provider = new OllamaProvider({ baseUrl: "http://pi5.local:11434/", model: "llama3.2", fetch: fetchMock });

    const result = await provider.generate({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      temperature: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://pi5.local:11434/api/chat");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      model: "llama3.2",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      stream: false,
      options: { temperature: 0 },
    });
    expect(body.tools).toBeUndefined();

    expect(result).toMatchObject({
      content: "Hello from Ollama",
      finishReason: "stop",
      model: "llama3.2",
      usage: { promptTokens: 12, completionTokens: 5, totalTokens: 17 },
    });
    expect(result.toolCalls).toBeUndefined();
    expect(provider.id).toBe("ollama:llama3.2");
  });

  it("advertises tools in Ollama format and parses tool_calls (object and string args)", async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            { function: { name: "get_time", arguments: { timezone: "Asia/Tokyo" } } },
            { function: { name: "get_time", arguments: '{"timezone":"UTC"}' } },
          ],
        },
        done: true,
      }),
    );
    const provider = new OllamaProvider({ baseUrl: "http://x", model: "m", fetch: fetchMock });
    const params = { type: "object", properties: { timezone: { type: "string" } } };
    const result = await provider.generate({
      messages: [{ role: "user", content: "time?" }],
      tools: [{ name: "get_time", description: "time", parameters: params }],
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body.tools).toEqual([{ type: "function", function: { name: "get_time", description: "time", parameters: params } }]);
    expect(result.toolCalls).toEqual([
      { id: "call_0", name: "get_time", arguments: { timezone: "Asia/Tokyo" } },
      { id: "call_1", name: "get_time", arguments: { timezone: "UTC" } },
    ]);
  });

  it("serializes assistant tool_calls and tool results (tool_name) in history", () => {
    const provider = new OllamaProvider({ baseUrl: "http://x", model: "m", fetch: vi.fn() });
    const body = provider.buildRequestBody({
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "get_time", arguments: {} }] },
        { role: "tool", name: "get_time", toolCallId: "c1", content: "{}" },
      ],
    });
    expect(body.messages).toEqual([
      { role: "assistant", content: "", tool_calls: [{ function: { name: "get_time", arguments: {} } }] },
      { role: "tool", content: "{}", tool_name: "get_time" },
    ]);
  });

  it("normalizes errors into ModelError codes", async () => {
    const cases: Array<[FetchLike, string]> = [
      [async () => jsonResponse({ error: 'model "nope" not found, try pulling it first' }, 404), "MODEL_NOT_FOUND"],
      [async () => jsonResponse({ error: "registry.ollama.ai/library/x does not support tools" }, 400), "UNSUPPORTED"],
      [async () => jsonResponse({ error: "boom" }, 500), "UNAVAILABLE"],
      [async () => new Response("not json", { status: 200 }), "INVALID_RESPONSE"],
      [async () => { throw new TypeError("fetch failed"); }, "UNAVAILABLE"],
    ];
    for (const [impl, code] of cases) {
      const provider = new OllamaProvider({ baseUrl: "http://x", model: "nope", fetch: impl });
      const err = await provider.generate({ messages: [{ role: "user", content: "x" }] }).catch((e) => e);
      expect(err).toBeInstanceOf(ModelError);
      expect((err as ModelError).code).toBe(code);
    }
  });

  it("times out with ModelError TIMEOUT", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    const provider = new OllamaProvider({ baseUrl: "http://x", model: "m", fetch: hanging, timeoutMs: 20 });
    const err = await provider.generate({ messages: [{ role: "user", content: "x" }] }).catch((e) => e);
    expect((err as ModelError).code).toBe("TIMEOUT");
  });
});
