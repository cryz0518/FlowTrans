import { afterEach, describe, expect, it, vi } from "vitest";

import { synthesizeTts, synthesizeTtsStream } from "./ttsClient";

describe("synthesizeTts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts text to the TTS endpoint and returns audio metadata", async () => {
    const audio = new Blob(["audio-bytes"], { type: "audio/mpeg" });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(audio, {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "X-Audio-Format": "mp3",
          "X-Sample-Rate": "24000",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await synthesizeTts("欢迎使用 FlowTrans。", {
      apiBaseUrl: "http://127.0.0.1:8000",
      sessionId: "session-a",
    });

    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:8000/api/tts/synthesize", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "欢迎使用 FlowTrans。", session_id: "session-a" }),
    });
    expect(result.audio.type).toBe("audio/mpeg");
    expect(result.audio.size).toBeGreaterThan(0);
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.format).toBe("mp3");
    expect(result.sampleRate).toBe(24000);
  });

  it("synthesizes packaged Electron subtitles through IPC with audio metadata", async () => {
    const synthesize = vi.fn(async () => ({
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "audio/mpeg", "X-Audio-Format": "mp3", "X-Sample-Rate": "24000" },
      body: new Uint8Array([1, 2, 3]).buffer,
    }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("flowtransBackend", { synthesizeTts: synthesize });
    vi.stubGlobal("location", new URL("file:///D:/code/FlowTrans/frontend/dist/index.html"));

    const audio = await synthesizeTts("translated subtitle", { sessionId: "session-a" });

    expect(synthesize).toHaveBeenCalledWith({ text: "translated subtitle", session_id: "session-a" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(audio.audio.size).toBe(3);
    expect(audio.format).toBe("mp3");
    expect(audio.sampleRate).toBe(24000);
  });

  it("rejects blank text without sending a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(synthesizeTts(" ")).rejects.toThrow("TTS text must not be empty");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards cancellation to the request and rejects empty audio", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, {
      status: 200,
      headers: { "Content-Type": "audio/mpeg" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(synthesizeTts("中文", { signal: controller.signal })).rejects.toThrow("空音频");
    expect(fetchMock).toHaveBeenCalledWith("/api/tts/synthesize", expect.objectContaining({ signal: controller.signal }));
  });

  it("throws a readable error when synthesis fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ detail: "DashScope TTS request failed" }), {
          status: 502,
          headers: {
            "Content-Type": "application/json",
          },
        }),
      ),
    );

    await expect(synthesizeTts("欢迎使用 FlowTrans。")).rejects.toThrow(
      "TTS synthesis failed: DashScope TTS request failed",
    );
  });
});

describe("synthesizeTtsStream", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exposes audio before the HTTP body completes", async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const audio = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    const fetchMock = vi.fn(async () => new Response(audio, { headers: { "Content-Type": "audio/mpeg" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await synthesizeTtsStream("你好", { sessionId: "s1" });
    if (!("getReader" in result)) throw new Error("Expected a stream");
    const reader = result.getReader();
    source.enqueue(new Uint8Array([1, 2]));
    expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([1, 2]) });
    expect(fetchMock).toHaveBeenCalledWith("/api/tts/stream", expect.objectContaining({
      body: JSON.stringify({ text: "你好", session_id: "s1" }),
    }));
    source.close();
    expect((await reader.read()).done).toBe(true);
  });

  it("uses complete audio for unsupported streaming instead of retrying upstream failures", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 415 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "audio/wav" } }))
      .mockResolvedValueOnce(Response.json({ detail: "语音服务超时" }, { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);

    const audio = await synthesizeTtsStream("你好");
    expect(audio).toMatchObject({ type: "audio/wav", size: 2 });
    await expect(synthesizeTtsStream("下一句")).rejects.toThrow("语音服务超时");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/tts/stream", "/api/tts/synthesize", "/api/tts/stream",
    ]);
  });

  it("pulls packaged audio over IPC and cancels the request if playback stops", async () => {
    const request = new AbortController();
    const openTtsStream = vi.fn(async () => ({
      status: 200, statusText: "OK", contentType: "audio/mpeg", hasBody: true,
    }));
    const readTtsStream = vi.fn(async () => new Uint8Array([7, 8]).buffer);
    const cancelTtsStream = vi.fn(async () => undefined);
    vi.stubGlobal("crypto", { randomUUID: () => "stream-1" });
    vi.stubGlobal("location", new URL("file:///flowtrans/index.html"));
    vi.stubGlobal("flowtransBackend", { openTtsStream, readTtsStream, cancelTtsStream });

    const result = await synthesizeTtsStream("你好", { signal: request.signal });
    if (!("getReader" in result)) throw new Error("Expected a stream");
    expect(openTtsStream).toHaveBeenCalledWith("stream-1", { text: "你好", session_id: undefined });
    expect(readTtsStream).not.toHaveBeenCalled();
    const reader = result.getReader();
    expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([7, 8]) });

    request.abort();
    await expect(reader.read()).rejects.toThrow();
    expect(cancelTtsStream.mock.calls).toEqual([["stream-1"]]);
  });
});
