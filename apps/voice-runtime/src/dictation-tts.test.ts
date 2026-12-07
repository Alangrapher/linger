import { describe, expect, it, vi } from "vitest";
import type { AudioFrame } from "@livekit/rtc-node";

import {
  DictationBargeInGate,
  DictationTtsController,
  dictationTtsTopic,
  parseClientDictationTtsPacket,
  type DictationTtsAudioSink,
} from "./dictation-tts.js";
import { encodePcm16Wav } from "./local-asr.js";
import {
  createLocalTtsStreamer,
  createLocalTtsSynthesizer,
  decodeWavToMonoPcm16,
  DICTATION_TTS_TARGET_SAMPLE_RATE,
  isLocalTtsStreamUnsupportedError,
  resamplePcm16,
  StreamingPcm16Resampler,
} from "./local-tts.js";
import { VoiceFailure } from "./voice-failure.js";
import {
  chunkSpeechText,
  interSegmentPauseMs,
  sanitizeTextForSpeech,
  weightedSpeechLength,
} from "./tts-text.js";
import type {
  SpeechActivity,
  SpeechActivityDetector,
} from "./voice-activity.js";

describe("tts-text sanitizer and adaptive chunker", () => {
  it("strips Markdown syntax, fenced code blocks, and bare URLs while preserving prose", () => {
    const raw = [
      "# Summary",
      "Here is **important** news from [Linger](https://example.com/docs).",
      "```ts",
      "const secret = 42;",
      "```",
      "- Check `status` at https://status.example.com now.",
    ].join("\n");

    const cleaned = sanitizeTextForSpeech(raw);
    expect(cleaned).not.toContain("```");
    expect(cleaned).not.toContain("secret");
    expect(cleaned).not.toContain("https://");
    expect(cleaned).toContain("Summary");
    expect(cleaned).toContain("important news from Linger.");
    expect(cleaned).toContain("Check status at now.");
  });

  it("splits an early first clause for low TTFA and keeps subsequent chunks under budget", () => {
    const longReply =
      "First clause is short enough to start fast, while the rest of this sentence keeps explaining all the details in full depth. Second sentence follows right behind. Third sentence wraps it up cleanly.";
    const chunks = chunkSpeechText(longReply, {
      firstChunkMaxWeight: 60,
      maxWeight: 140,
    });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]).toBe("First clause is short enough to start fast,");
    for (const chunk of chunks) {
      expect(weightedSpeechLength(chunk)).toBeLessThanOrEqual(140);
    }
  });

  it("handles dense non-ASCII scripts within the conservative WAV weight ceiling", () => {
    // Escaped CJK prose separated by comma and full stop.
    const sentence =
      "\u4f60\u597d\uff0c\u8fd9\u662f\u4e00\u6bb5\u7528\u4e8e\u6d4b\u8bd5\u672c\u5730\u8bed\u97f3\u5408\u6210\u7684\u8f83\u957f\u56de\u590d\u3002".repeat(
        6,
      );
    const chunks = chunkSpeechText(sentence, {
      sampleRate: 48_000,
      speed: 1.0,
    });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(weightedSpeechLength(chunk)).toBeLessThanOrEqual(150);
    }
  });

  it("speaks a short first fragment in streaming mode and grows later chunks", () => {
    // Engines that synthesize whole sentences emit nothing until the first
    // chunk is computed, so it stays short even when the reply would fit in
    // one streaming chunk.
    expect(
      chunkSpeechText(
        "Weather looks great today. Currently mild with light clouds and sun later. Bring a light jacket for tonight.",
        { streaming: true },
      ),
    ).toEqual([
      "Weather looks great today.",
      "Currently mild with light clouds and sun later.",
      "Bring a light jacket for tonight.",
    ]);

    // A tiny opener joins the next sentence instead of playing as a fragment.
    expect(
      chunkSpeechText("OK. Sure thing, here you go.", { streaming: true }),
    ).toEqual(["OK. Sure thing, here you go."]);

    // Each chunk is computed while the previous one plays, so a chunk after a
    // short opener splits at a clause instead of leaving silence, and later
    // chunks grow.
    expect(
      chunkSpeechText(
        "Sure. I moved the meeting to Thursday at three in the afternoon, and I already notified everyone who was invited to join. If you need it, I can also draft a short agenda for the discussion.",
        { streaming: true },
      ),
    ).toEqual([
      "Sure.",
      "I moved the meeting to Thursday at three in the afternoon,",
      "and I already notified everyone who was invited to join. If you need it, I can also draft a short agenda for the discussion.",
    ]);

    // A run-on first sentence splits at its first clause; growth never splits
    // inside a clause.
    expect(
      chunkSpeechText(
        "First clause opens quickly, while this very long continuation keeps describing every single detail across the whole paragraph before finally reaching a period. Next sentence follows cleanly.",
        { streaming: true },
      ),
    ).toEqual([
      "First clause opens quickly,",
      "while this very long continuation keeps describing every single detail across the whole paragraph before finally reaching a period.",
      "Next sentence follows cleanly.",
    ]);

    // Dense scripts split at the first clause too and rejoin without spaces
    // (escaped CJK).
    const cjk =
      "\u8fd9\u662f\u4e00\u6bb5\u5f00\u5934\uff0c\u540e\u9762\u8fd8\u6709\u4e00\u6bb5\u66f4\u957f\u7684\u8bf4\u660e\u5185\u5bb9\u7528\u6765\u6d4b\u8bd5\u5408\u6210\u3002";
    const cjkChunks = chunkSpeechText(cjk, { streaming: true });
    expect(cjkChunks[0]).toBe("\u8fd9\u662f\u4e00\u6bb5\u5f00\u5934\uff0c");
    expect(cjkChunks.join("")).toBe(cjk);
    const cjkRunOn =
      "\u4e00\u4e8c\u4e09\u56db\u4e94\u516d".repeat(6) + "\u3002";
    expect(chunkSpeechText(cjkRunOn, { streaming: true }).join("")).toBe(
      cjkRunOn,
    );

    const longMultiSentence =
      "First sentence starts quickly. Second sentence adds detailed context about the recent schedule and upcoming milestones for the team. Third sentence continues with another set of updates and reminders so the reply crosses the single-chunk streaming ceiling.";
    const longSplit = chunkSpeechText(longMultiSentence, { streaming: true });
    expect(longSplit[0]).toBe("First sentence starts quickly.");
    for (const chunk of longSplit) {
      expect(weightedSpeechLength(chunk)).toBeLessThanOrEqual(220);
    }

    // Punctuation-aware inter-segment silence scales with speed and quantizes to 20 ms.
    expect(interSegmentPauseMs("Done.", 1.0)).toBe(360);
    expect(interSegmentPauseMs("First clause,", 1.0)).toBe(160);
    expect(interSegmentPauseMs("No punctuation", 1.0)).toBe(120);
    expect(interSegmentPauseMs("Done.", 1.5)).toBe(240);
  });
});

describe("local-tts WAV decoding, resampling, and relay client", () => {
  it("decodes mono PCM16 WAV and downsamples 48 kHz to 24 kHz cleanly", () => {
    const samples48k = new Int16Array(960);
    for (let i = 0; i < samples48k.length; i += 1) {
      samples48k[i] = Math.round(
        Math.sin((2 * Math.PI * 440 * i) / 48_000) * 10_000,
      );
    }
    const wav = encodePcm16Wav(samples48k, 48_000);
    const decoded = decodeWavToMonoPcm16(wav);
    expect(decoded.sampleRate).toBe(48_000);
    expect(decoded.pcm.length).toBe(960);

    const resampled = resamplePcm16(
      decoded.pcm,
      decoded.sampleRate,
      DICTATION_TTS_TARGET_SAMPLE_RATE,
    );
    expect(resampled.length).toBe(480);
  });

  it("upsamples 16 kHz PCM16 to 24 kHz via linear interpolation", () => {
    const samples16k = new Int16Array([0, 1000, 2000, 3000]);
    const resampled = resamplePcm16(samples16k, 16_000, 24_000);
    expect(resampled.length).toBe(6);
    expect(resampled[0]).toBe(0);
    expect(resampled[resampled.length - 1]).toBe(3000);
  });

  it("calls the internal node-services local-tts relay with bearer auth and resamples output", async () => {
    const wav = encodePcm16Wav(new Int16Array(960).fill(1200), 48_000);
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            audio_wav_base64: wav.toString("base64"),
            content_type: "audio/wav",
            sample_rate: 48_000,
            duration_seconds: 0.02,
            model: "moss-tts-nano-100m",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const synth = createLocalTtsSynthesizer(
      {
        url: "http://127.0.0.1:4319",
        token: "secret-token",
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "comp-1",
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    const result = await synth({
      text: "Hello world",
      modelId: "moss-tts-nano-100m",
      speed: 1.0,
      signal: new AbortController().signal,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      "http://127.0.0.1:4319/internal/v1/voice/local-tts/synthesize",
    );
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer secret-token",
    );
    expect(result.sampleRate).toBe(24_000);
    expect(result.pcm.length).toBe(480);
  });

  it("resamples streamed 48 kHz PCM across odd-byte chunks bit-for-bit identically to batch resampling", () => {
    const samples48k = new Int16Array(960);
    for (let i = 0; i < samples48k.length; i += 1) {
      samples48k[i] = Math.round(
        Math.sin((2 * Math.PI * 523.25 * i) / 48_000) * 18_000,
      );
    }
    const expected = resamplePcm16(samples48k, 48_000, 24_000);

    const rawBytes = new Uint8Array(
      samples48k.buffer,
      samples48k.byteOffset,
      samples48k.byteLength,
    );
    const resampler = new StreamingPcm16Resampler(48_000, 24_000);
    const streamed: number[] = [];
    // Feed uneven odd-byte chunks (7, 13, 19, ...) to exercise both byte and sample carry.
    const sizes = [7, 13, 19, 3, 511, 257, 1109];
    let cursor = 0;
    let sizeIndex = 0;
    while (cursor < rawBytes.byteLength) {
      const next = Math.min(
        rawBytes.byteLength,
        cursor + sizes[sizeIndex % sizes.length]!,
      );
      sizeIndex += 1;
      const out = resampler.pushBytes(rawBytes.subarray(cursor, next));
      for (let i = 0; i < out.length; i += 1) streamed.push(out[i]!);
      cursor = next;
    }
    const tail = resampler.flush();
    for (let i = 0; i < tail.length; i += 1) streamed.push(tail[i]!);

    expect(streamed).toEqual(Array.from(expected));
  });

  it("streams PCM from /internal/v1/voice/local-tts/stream and recognizes 501 unsupported", async () => {
    const samples48k = new Int16Array(960).fill(2400);
    const raw = Buffer.from(
      samples48k.buffer,
      samples48k.byteOffset,
      samples48k.byteLength,
    );
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as { input?: string };
      if (body.input === "unsupported") {
        return new Response(
          JSON.stringify({
            error: { code: "LOCAL_TTS_STREAM_UNSUPPORTED", message: "no" },
          }),
          { status: 501, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(raw.subarray(0, 333)));
            controller.enqueue(new Uint8Array(raw.subarray(333)));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "audio/pcm",
            "x-audio-sample-rate": "48000",
            "x-tts-model": "moss-tts-nano-100m",
          },
        },
      );
    });
    const streamer = createLocalTtsStreamer(
      {
        url: "http://127.0.0.1:4319",
        token: "secret-token",
        tenantId: "tenant-1",
        ownerActorId: "actor-1",
        computerId: "comp-1",
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    const chunks: Int16Array[] = [];
    for await (const part of streamer({
      text: "Stream test",
      modelId: "moss-tts-nano-100m",
      signal: new AbortController().signal,
    })) {
      expect(part.sampleRate).toBe(24_000);
      expect(part.model).toBe("moss-tts-nano-100m");
      chunks.push(part.pcm);
    }
    const totalSamples = chunks.reduce((sum, c) => sum + c.length, 0);
    expect(totalSamples).toBe(480);

    let caught: unknown;
    try {
      for await (const _ of streamer({
        text: "unsupported",
        signal: new AbortController().signal,
      })) {
        // unreachable
      }
    } catch (error) {
      caught = error;
    }
    expect(isLocalTtsStreamUnsupportedError(caught)).toBe(true);
  });

  it("bounds and cancels the read of a stalled stream error body", async () => {
    // Like undici, aborting the request errors a response body still being read.
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"error":'));
              init?.signal?.addEventListener(
                "abort",
                () => controller.error(new Error("request aborted")),
                { once: true },
              );
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
    );
    const target = {
      url: "http://127.0.0.1:4319",
      token: "secret-token",
      tenantId: "tenant-1",
      ownerActorId: "actor-1",
      computerId: "comp-1",
    };
    const collect = async (stream: AsyncIterable<unknown>) => {
      for await (const _ of stream) {
        // unreachable
      }
    };

    // Without a cancel, the deadline gives up on the body and keeps the status.
    const bounded = createLocalTtsStreamer(target, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      errorBodyTimeoutMs: 20,
    });
    const timedOut = await collect(
      bounded({ text: "Stall", signal: new AbortController().signal }),
    ).catch((error: unknown) => error);
    expect(timedOut).toBeInstanceOf(VoiceFailure);
    expect((timedOut as VoiceFailure).code).toBe("local_tts_http_503");
    expect((timedOut as VoiceFailure).recoverable).toBe(true);

    // A cancel ends the read at once with the cancel's reason.
    const cancellable = createLocalTtsStreamer(target, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      errorBodyTimeoutMs: 60_000,
    });
    const reply = new AbortController();
    const pending = collect(
      cancellable({ text: "Stall", signal: reply.signal }),
    ).catch((error: unknown) => error);
    await new Promise((r) => setTimeout(r, 10));
    const reason = new Error("barge_in");
    reply.abort(reason);
    expect(await pending).toBe(reason);
  });
});

describe("dictation-tts packet parser and playback controller", () => {
  it("accepts valid tts_speak and tts_cancel packets only from the session publisher", () => {
    const encoder = new TextEncoder();
    const speakBytes = encoder.encode(
      JSON.stringify({
        type: "tts_speak",
        message_id: "msg_1",
        text: "Hello there",
        model_id: "kokoro-v1.1-zh",
        speed: 1.2,
      }),
    );
    expect(
      parseClientDictationTtsPacket(
        speakBytes,
        "other-participant",
        "publisher-voice_session_1",
        dictationTtsTopic,
      ),
    ).toBeUndefined();

    const parsed = parseClientDictationTtsPacket(
      speakBytes,
      "publisher-voice_session_1",
      "publisher-voice_session_1",
      dictationTtsTopic,
    );
    expect(parsed).toEqual({
      type: "tts_speak",
      messageId: "msg_1",
      text: "Hello there",
      modelId: "kokoro-v1.1-zh",
      speed: 1.2,
    });

    const cancelParsed = parseClientDictationTtsPacket(
      encoder.encode(
        JSON.stringify({ type: "tts_cancel", reason: "sound_off" }),
      ),
      "publisher-voice_session_1",
      "publisher-voice_session_1",
      dictationTtsTopic,
    );
    expect(cancelParsed).toEqual({ type: "tts_cancel", reason: "sound_off" });
  });

  it("prefetches the next chunk while streaming and aborts in-flight synthesis immediately on cancel", async () => {
    const capturedFrames: AudioFrame[] = [];
    let clearedCount = 0;
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(() => {
        clearedCount += 1;
      }),
      close: vi.fn(async () => undefined),
    };

    const abortedSignals: boolean[] = [];
    let resolveSecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    let callIndex = 0;
    const synthesize = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      const idx = callIndex++;
      if (idx === 0) {
        return { pcm: new Int16Array(960).fill(500), sampleRate: 24_000 };
      }
      resolveSecond();
      return new Promise<{ pcm: Int16Array; sampleRate: number }>(
        (_resolve, reject) => {
          signal.addEventListener("abort", () => {
            abortedSignals.push(true);
            reject(new Error("aborted"));
          });
        },
      );
    });

    const statuses: string[] = [];
    const controller = new DictationTtsController({
      synthesize,
      publishTrack: async () => sink,
      publishStatus: (event) => statuses.push(event.state),
    });

    const speakTask = controller.speak({
      messageId: "msg_1",
      text: "First clause is short enough to start fast, and then a second much longer clause follows right behind it to ensure a second chunk is synthesized.",
    });

    await secondStarted;
    expect(capturedFrames.length).toBeGreaterThan(0);
    expect(controller.isPlaying).toBe(true);

    controller.cancel("barge_in");
    await speakTask;

    expect(abortedSignals).toEqual([true]);
    expect(clearedCount).toBeGreaterThan(0);
    expect(controller.isPlaying).toBe(false);
    expect(statuses).toContain("speaking");
    expect(statuses).toContain("interrupted");
  });

  it("gives every captured AudioFrame its own zero-offset backing buffer", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const pcm = new Int16Array(1200);
    pcm.fill(0, 0, 480);
    pcm.fill(1234, 480, 960);
    pcm.fill(-2345, 960, 1200);

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({ pcm, sampleRate: 24_000 })),
      publishTrack: async () => sink,
    });

    await controller.speak({ messageId: "msg_offset", text: "Short reply." });

    expect(capturedFrames).toHaveLength(3);
    expect(capturedFrames.map((frame) => frame.data.byteOffset)).toEqual([
      0, 0, 0,
    ]);
    expect(capturedFrames.map((frame) => frame.data.buffer.byteLength)).toEqual(
      [480 * 2, 480 * 2, 240 * 2],
    );
    expect(capturedFrames.map((frame) => frame.data[0])).toEqual([
      0, 1234, -2345,
    ]);
  });

  it("streams 20 ms zero-offset frames from synthesizeStream, coalesces prepublish, and aborts on cancel", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const publishTrack = vi.fn(async () => sink);
    const batchSynthesize = vi.fn(async () => ({
      pcm: new Int16Array(480),
      sampleRate: 24_000,
    }));

    let streamAborted = false;
    let releaseFirstChunk!: () => void;
    const firstChunkEmitted = new Promise<void>((resolve) => {
      releaseFirstChunk = resolve;
    });

    const synthesizeStream = vi.fn(async function* ({
      text,
      signal,
    }: {
      readonly text: string;
      readonly signal: AbortSignal;
    }) {
      // Emit uneven PCM sizes (300 + 300 + 400 = 1000 -> 480 + 480 + 40 tail).
      yield { pcm: new Int16Array(300).fill(111), sampleRate: 24_000 };
      yield { pcm: new Int16Array(300).fill(222), sampleRate: 24_000 };
      if (text.includes("cancel")) {
        releaseFirstChunk();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              streamAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      }
      yield { pcm: new Int16Array(400).fill(333), sampleRate: 24_000 };
    });

    const controller = new DictationTtsController({
      synthesize: batchSynthesize,
      synthesizeStream,
      publishTrack,
    });

    // Pre-publishing eagerly on join publishes the track once.
    await controller.prepublish();
    await controller.speak({
      messageId: "msg_stream",
      text: "Stream smoothly.",
    });

    expect(publishTrack).toHaveBeenCalledTimes(1);
    expect(batchSynthesize).not.toHaveBeenCalled();
    expect(capturedFrames).toHaveLength(3);
    expect(capturedFrames.map((f) => f.samplesPerChannel)).toEqual([
      480, 480, 40,
    ]);
    expect(capturedFrames.map((f) => f.data.byteOffset)).toEqual([0, 0, 0]);
    expect(capturedFrames[0]!.data[0]).toBe(111);
    expect(capturedFrames[0]!.data[300]).toBe(222);
    expect(capturedFrames[2]!.data[0]).toBe(333);

    // Cancel aborts the active stream immediately.
    const cancelTask = controller.speak({
      messageId: "msg_cancel",
      text: "Please cancel mid stream.",
    });
    await firstChunkEmitted;
    controller.cancel("barge_in");
    await cancelTask;
    expect(streamAborted).toBe(true);
  });

  it("falls back to batch synthesize when streaming reports unsupported and remembers it", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const synthesizeStream = vi.fn(() => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new VoiceFailure(
            "local_tts_stream_unsupported",
            "Stream endpoint returned 501",
          );
        },
      }),
    }));
    const synthesize = vi.fn(async () => ({
      pcm: new Int16Array(480).fill(777),
      sampleRate: 24_000,
    }));

    const controller = new DictationTtsController({
      synthesize,
      synthesizeStream,
      publishTrack: async () => sink,
    });

    await controller.speak({ messageId: "msg_fb_1", text: "First reply." });
    await controller.speak({ messageId: "msg_fb_2", text: "Second reply." });

    expect(synthesizeStream).toHaveBeenCalledTimes(1);
    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(capturedFrames).toHaveLength(2);
    expect(capturedFrames[0]!.data[0]).toBe(777);
  });

  it("warms the model with a discarded utterance only when it may have been evicted", async () => {
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async () => undefined),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    const requests: { text: string; modelId?: string; voice?: string }[] = [];
    const synthesizeStream = vi.fn(async function* (input: {
      text: string;
      modelId?: string;
      voice?: string;
      keepLoadedSeconds?: number;
    }) {
      requests.push({
        text: input.text,
        modelId: input.modelId,
        voice: input.voice,
      });
      yield { pcm: new Int16Array(480).fill(9), sampleRate: 24_000 };
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const controller = new DictationTtsController({
      synthesize: vi.fn(),
      synthesizeStream,
      defaults: { modelId: "kokoro", voice: "zf_001", keepLoadedSeconds: 600 },
      publishTrack: async () => sink,
    });

    controller.warm();
    controller.warm();
    await settle();
    expect(requests).toEqual([
      { text: "Hi.", modelId: "kokoro", voice: "zf_001" },
    ]);
    expect(sink.captureFrame).not.toHaveBeenCalled();

    // A fresh warm-up or reply means the model is still resident.
    controller.warm();
    await controller.speak({
      messageId: "msg_w",
      text: "Reply text.",
      modelId: "moss",
      voice: "Zhiming",
    });
    controller.warm();
    await settle();
    expect(requests).toHaveLength(2);

    // After a long silence the next warm-up loads the model the user last heard.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 121_000);
    try {
      controller.warm();
      await settle();
    } finally {
      clock.mockRestore();
    }
    expect(requests[2]).toEqual({
      text: "Hi.",
      modelId: "moss",
      voice: "Zhiming",
    });

    // A voice without a model yields to the dispatched default voice.
    await controller.speak({
      messageId: "msg_unscoped",
      text: "Another reply.",
      voice: "vivian",
    });
    expect(requests.at(-1)).toMatchObject({
      modelId: "kokoro",
      voice: "zf_001",
    });
    requests.length = 3;

    const unloaded = new DictationTtsController({
      synthesize: vi.fn(),
      synthesizeStream,
      defaults: { keepLoadedSeconds: 0 },
      publishTrack: async () => sink,
    });
    unloaded.warm();
    await settle();
    expect(requests).toHaveLength(3);
    await controller.close();
  });

  it("pipelines the next streaming clause while the consumer is still pacing the first clause", async () => {
    let releaseFirstCapture!: () => void;
    const firstCaptureBlocked = new Promise<void>((resolve) => {
      releaseFirstCapture = resolve;
    });
    let captureCalls = 0;
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async () => {
        captureCalls += 1;
        if (captureCalls === 1) {
          await firstCaptureBlocked;
        }
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };

    const openedSegments: string[] = [];
    let resolveSecondOpened!: () => void;
    const secondOpened = new Promise<void>((resolve) => {
      resolveSecondOpened = resolve;
    });
    const synthesizeStream = vi.fn(async function* ({
      text,
    }: {
      readonly text: string;
    }) {
      openedSegments.push(text);
      if (openedSegments.length === 2) resolveSecondOpened();
      yield { pcm: new Int16Array(480).fill(500), sampleRate: 24_000 };
    });

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream,
      publishTrack: async () => sink,
    });

    const speakTask = controller.speak({
      messageId: "msg_pipeline",
      text: "First clause starts quickly, and then a second much longer sentence follows right behind it to ensure a second streaming clause is opened while the first clause is playing.",
    });

    // Producer must already open clause 2 even while captureFrame #1 is still blocked.
    await secondOpened;
    expect(openedSegments.length).toBeGreaterThanOrEqual(2);
    releaseFirstCapture();
    await speakTask;
  });

  it("flushes partial trailing frames and inserts punctuation-aware silence between streamed segments", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };

    let callIndex = 0;
    const synthesizeStream = vi.fn(async function* () {
      const marker = callIndex === 0 ? 1111 : 2222;
      callIndex += 1;
      // 300 samples (< 480) exercises trailing partial-frame zero padding before silence.
      yield { pcm: new Int16Array(300).fill(marker), sampleRate: 24_000 };
    });

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream,
      publishTrack: async () => sink,
    });

    // Three normal-length sentences totaling > 220 weight so chunk 0 packs
    // sentences A+B (ending on a period) and chunk 1 carries sentence C.
    const sentenceA =
      "First sentence opens cleanly with normal pacing and finishes on time.";
    const sentenceB =
      "Second sentence stays grouped in chunk zero so prosody remains smooth.";
    const sentenceC =
      "Third sentence spills cleanly into chunk one right after the period so we can verify the exact 360 ms inter-sentence pause.";
    await controller.speak({
      messageId: "msg_pause_gap",
      text: `${sentenceA} ${sentenceB} ${sentenceC}`,
    });

    expect(callIndex).toBe(2);
    // Frame 0: 300 samples of 1111 + 180 zero-padded tail samples (total 480).
    expect(capturedFrames[0]!.samplesPerChannel).toBe(480);
    expect(capturedFrames[0]!.data[0]).toBe(1111);
    expect(capturedFrames[0]!.data[299]).toBe(1111);
    expect(capturedFrames[0]!.data[300]).toBe(0);
    // Frames 1..18: 18 silent 20 ms frames = 360 ms inter-sentence pause.
    const pauseFrames = capturedFrames.slice(1, 19);
    expect(pauseFrames).toHaveLength(18);
    for (const frame of pauseFrames) {
      expect(frame.samplesPerChannel).toBe(480);
      expect(frame.data.every((sample) => sample === 0)).toBe(true);
    }
    // Frame 19: final segment's 300 samples of 2222 with no extra trailing silence.
    expect(capturedFrames).toHaveLength(20);
    expect(capturedFrames[19]!.samplesPerChannel).toBe(300);
    expect(capturedFrames[19]!.data[0]).toBe(2222);
  });

  it("plays at most 400 ms of a long silence the model generated mid-segment", async () => {
    const capturedFrames: AudioFrame[] = [];
    const sink: DictationTtsAudioSink = {
      queuedDuration: 0,
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedFrames.push(frame);
      }),
      waitForPlayout: vi.fn(async () => undefined),
      clearQueue: vi.fn(),
      close: vi.fn(async () => undefined),
    };
    // 100 ms speech, 2 s silence, 100 ms speech, delivered in odd-sized pieces.
    const pcm = new Int16Array(2_400 + 48_000 + 2_400);
    pcm.fill(3_000, 0, 2_400);
    pcm.fill(3_000, 50_400);
    const synthesizeStream = vi.fn(async function* () {
      for (let offset = 0; offset < pcm.length; offset += 1_234)
        yield {
          pcm: pcm.slice(offset, offset + 1_234),
          sampleRate: 24_000,
        };
    });
    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream,
      publishTrack: async () => sink,
    });

    await controller.speak({ messageId: "msg_long_gap", text: "Short reply." });

    const played = capturedFrames.flatMap((frame) => [...frame.data]);
    expect(played).toHaveLength(2_400 + 9_600 + 2_400);
    expect(played.slice(0, 2_400).every((sample) => sample === 3_000)).toBe(
      true,
    );
    expect(played.slice(2_400, 12_000).every((sample) => sample === 0)).toBe(
      true,
    );
    expect(played.slice(12_000).every((sample) => sample === 3_000)).toBe(true);
  });
});

describe("DictationBargeInGate", () => {
  function makeStubDetector(
    script: (frameIndex: number) => SpeechActivity[],
  ): SpeechActivityDetector {
    let idx = 0;
    return {
      pushPCM: async () => script(idx++),
      close: vi.fn(),
    };
  }

  it("admits foreground listening speech after 64 ms onset, rejects quiet echo during playback, and flushes pre-roll on foreground barge-in", async () => {
    let playing = false;
    let bargeInCount = 0;
    let sampleCursor = 0;

    // Script:
    // frames 0..3 (idle): user calibrates at -20 dBFS
    // frames 4..12 (idle quiet, 288 ms): completes track calibration
    // frames 13..18 (playing): quiet speaker echo at -38 dBFS (18 dB below user -> rejected!)
    // frames 19..28 (playing): foreground user speech at -21 dBFS (within 10 dB -> triggers barge-in!)
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 3) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -20,
            probability: 0.9,
          },
        ];
      }
      if (frameIdx <= 12) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -60,
            probability: 0.05,
          },
        ];
      }
      if (frameIdx <= 18) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -38,
            probability: 0.75,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -21,
          probability: 0.85,
        },
      ];
    });

    const gate = new DictationBargeInGate({
      detector,
      isPlaybackActive: () => playing,
      onBargeIn: () => {
        bargeInCount += 1;
        playing = false;
      },
    });

    const makeFrame = (marker: number) => new Int16Array(512).fill(marker);

    // Calibrate during idle listening: opening foreground speech confirms after
    // two 32 ms windows (64 ms), flushing frame 0 intact with 1:1 sample count,
    // and the 9th quiet window (288 ms) closes the gate and locks calibration.
    const idleMarkers: number[] = [];
    for (let i = 0; i <= 12; i += 1) {
      const marker = i <= 3 ? 100 + i : 20 + i;
      const out = await gate.processFrame(makeFrame(marker));
      for (const chunk of out) idleMarkers.push(chunk[0]!);
    }
    expect(idleMarkers).toEqual([
      100, 101, 102, 103, 24, 25, 26, 27, 28, 29, 30, 31, 0,
    ]);

    // Start TTS playback: echo frames must be silenced and never trigger barge-in.
    playing = true;
    for (let i = 13; i <= 18; i += 1) {
      const out = await gate.processFrame(makeFrame(200 + i));
      for (const chunk of out) {
        expect(chunk[0]).toBe(0);
      }
    }
    expect(bargeInCount).toBe(0);

    // Foreground user speaks over playback: should trigger barge-in and flush
    // the buffered pre-roll frames (non-zero markers 319..) into ASR!
    const flushedMarkers: number[] = [];
    let totalInSamples = 0;
    let totalOutSamples = 0;
    for (let i = 19; i <= 28; i += 1) {
      const input = makeFrame(300 + i);
      totalInSamples += input.length;
      const out = await gate.processFrame(input);
      for (const chunk of out) {
        totalOutSamples += chunk.length;
        if (chunk[0] !== 0) flushedMarkers.push(chunk[0]!);
      }
    }
    const trailing = gate.drainTrailing();
    for (const chunk of trailing) totalOutSamples += chunk.length;

    expect(bargeInCount).toBe(1);
    expect(playing).toBe(false);
    // Exact 1:1 sample preservation across gating + pre-roll flush.
    expect(totalOutSamples).toBe(totalInSamples);
    // Opening syllable (marker 319) was preserved via pre-roll and never clipped!
    expect(flushedMarkers[0]).toBe(319);
    expect(flushedMarkers[flushedMarkers.length - 1]).toBe(328);
  });

  it("recovers from loud speaker echo via two-stage pause + echo-RTT guard without canceling TTS or leaking echo to ASR", async () => {
    let playing = false;
    let paused = false;
    let pauseCount = 0;
    let resumeCount = 0;
    let bargeInCount = 0;
    let sampleCursor = 0;

    // Script:
    // frames 0..3: user calibrates at -20 dBFS
    // frames 4..12: 288 ms quiet completes calibration
    // frames 13..22: loud speaker echo (-21 dBFS, prob 0.92) leaks past AEC until playback pauses!
    //   Once paused, speaker echo dies out after 2 in-flight frames,
    //   then remaining frames are quiet -> must RESUME playback, never cancel, and emit ONLY silence!
    let pausedAtFrame: number | undefined;
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 3) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -20,
            probability: 0.9,
          },
        ];
      }
      if (frameIdx <= 12) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -60,
            probability: 0.05,
          },
        ];
      }
      // Once paused, residual in-flight speaker echo persists for 2 windows then goes silent.
      if (pausedAtFrame !== undefined && frameIdx >= pausedAtFrame + 2) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -58,
            probability: 0.04,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -21,
          probability: 0.92,
        },
      ];
    });

    let currentFrameIdx = 0;
    const gate = new DictationBargeInGate({
      detector,
      isPlaybackActive: () => playing,
      onPause: () => {
        pauseCount += 1;
        paused = true;
        pausedAtFrame = currentFrameIdx;
        return true;
      },
      onResume: () => {
        resumeCount += 1;
        paused = false;
      },
      onBargeIn: () => {
        bargeInCount += 1;
        playing = false;
      },
    });

    const makeFrame = (marker: number) => new Int16Array(512).fill(marker);

    for (let i = 0; i <= 12; i += 1) {
      currentFrameIdx = i;
      await gate.processFrame(makeFrame(i <= 3 ? 100 + i : 20 + i));
    }

    playing = true;
    let totalInSamples = 0;
    let totalOutSamples = 0;
    let nonZeroLeaked = 0;
    for (let i = 13; i <= 40; i += 1) {
      currentFrameIdx = i;
      const input = makeFrame(200 + i);
      totalInSamples += input.length;
      const out = await gate.processFrame(input);
      for (const chunk of out) {
        totalOutSamples += chunk.length;
        if (chunk[0] !== 0) nonZeroLeaked += 1;
      }
    }
    for (const chunk of gate.drainTrailing()) totalOutSamples += chunk.length;

    expect(pauseCount).toBe(1);
    expect(resumeCount).toBe(1);
    expect(bargeInCount).toBe(0);
    expect(playing).toBe(true);
    expect(paused).toBe(false);
    expect(nonZeroLeaked).toBe(0);
    expect(totalOutSamples).toBe(totalInSamples);
  });

  it("confirms real user speech past the echo guard and preserves opening words in the 800 ms pre-roll", async () => {
    let playing = false;
    let pauseCount = 0;
    let resumeCount = 0;
    let bargeInCount = 0;
    let sampleCursor = 0;

    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 3) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -20,
            probability: 0.9,
          },
        ];
      }
      if (frameIdx <= 12) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -60,
            probability: 0.05,
          },
        ];
      }
      // Real user keeps speaking continuously past pause + 256 ms echo guard + 96 ms confirm.
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -21,
          probability: 0.9,
        },
      ];
    });

    const gate = new DictationBargeInGate({
      detector,
      isPlaybackActive: () => playing,
      onPause: () => {
        pauseCount += 1;
        return true;
      },
      onResume: () => {
        resumeCount += 1;
      },
      onBargeIn: () => {
        bargeInCount += 1;
        playing = false;
      },
    });

    const makeFrame = (marker: number) => new Int16Array(512).fill(marker);

    for (let i = 0; i <= 12; i += 1) {
      await gate.processFrame(makeFrame(i <= 3 ? 100 + i : 20 + i));
    }

    playing = true;
    const flushedMarkers: number[] = [];
    let totalInSamples = 0;
    let totalOutSamples = 0;
    for (let i = 13; i <= 35; i += 1) {
      const input = makeFrame(300 + i);
      totalInSamples += input.length;
      const out = await gate.processFrame(input);
      for (const chunk of out) {
        totalOutSamples += chunk.length;
        if (chunk[0] !== 0) flushedMarkers.push(chunk[0]!);
      }
    }
    for (const chunk of gate.drainTrailing()) totalOutSamples += chunk.length;

    expect(pauseCount).toBe(1);
    expect(resumeCount).toBe(0);
    expect(bargeInCount).toBe(1);
    expect(playing).toBe(false);
    expect(totalOutSamples).toBe(totalInSamples);
    // Opening frame (313) survived the entire pause + echo guard + confirm window!
    expect(flushedMarkers[0]).toBe(313);
    expect(flushedMarkers[flushedMarkers.length - 1]).toBe(335);
  });

  it("rejects quiet echo when playback starts before the user has calibrated the mic", async () => {
    let bargeInCount = 0;
    let sampleCursor = 0;
    const detector = makeStubDetector(() => {
      sampleCursor += 512;
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -40,
          probability: 0.9,
        },
      ];
    });

    const gate = new DictationBargeInGate({
      detector,
      isPlaybackActive: () => true,
      onBargeIn: () => {
        bargeInCount += 1;
      },
    });

    for (let i = 0; i < 16; i += 1) {
      const out = await gate.processFrame(new Int16Array(512).fill(50 + i));
      for (const chunk of out) {
        expect(chunk[0]).toBe(0);
      }
    }
    expect(bargeInCount).toBe(0);
  });

  it("silences distant room speakers during idle listening while preserving foreground speech and opening consonants", async () => {
    let sampleCursor = 0;
    // Script (512 samples = 32 ms per frame):
    // 0: unvoiced opening consonant /s/ (-36 dBFS, speech=false) -> held in pre-roll
    // 1..4: foreground user speech (-20 dBFS, speech=true) -> confirms at frame 2, flushes consonant 0..4
    // 5..14: 10 quiet windows (320 ms >= 288 ms) -> closes gate and calibrates user at -20 dBFS
    // 15..24: distant coworker (-34 dBFS, with one brief -28 dBFS vowel peak at frame 19) -> 100% silenced
    // 25: unvoiced consonant for turn 2 (-36 dBFS, speech=false) -> held in pre-roll
    // 26..29: foreground user turn 2 (-22 dBFS, speech=true) -> reopens gate, flushes consonant + turn 2
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx === 0 || frameIdx === 25) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -36,
            probability: 0.2,
          },
        ];
      }
      if (frameIdx >= 1 && frameIdx <= 4) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -20,
            probability: 0.9,
          },
        ];
      }
      if (frameIdx >= 5 && frameIdx <= 14) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -62,
            probability: 0.04,
          },
        ];
      }
      if (frameIdx >= 15 && frameIdx <= 24) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: frameIdx === 19 ? -28 : -34,
            probability: 0.85,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -22,
          probability: 0.9,
        },
      ];
    });

    const gate = new DictationBargeInGate({ detector });
    const makeFrame = (amplitude: number) =>
      new Int16Array(512).fill(amplitude);

    let totalInSamples = 0;
    const emitted: Int16Array[] = [];
    for (let i = 0; i <= 29; i += 1) {
      // Opening consonants have realistic amplitude (~520 = -36 dBFS);
      // quiet windows are digital quiet (~10 = -70 dBFS);
      // distant speaker frames carry distinct markers 600..609;
      // foreground frames carry markers 3000+i.
      const value =
        i === 0
          ? 520
          : i === 25
            ? 525
            : i >= 5 && i <= 14
              ? 10
              : i >= 15 && i <= 24
                ? 600 + (i - 15)
                : 3_000 + i;
      const input = makeFrame(value);
      totalInSamples += input.length;
      emitted.push(...(await gate.processFrame(input)));
    }
    emitted.push(...gate.drainTrailing());

    const totalOutSamples = emitted.reduce(
      (sum, chunk) => sum + chunk.length,
      0,
    );
    expect(totalOutSamples).toBe(totalInSamples);

    const markers = emitted.map((chunk) => chunk[0]!);
    // Opening consonant (520) and turn 1 foreground speech (3001..3004) passed intact.
    expect(markers.slice(0, 5)).toEqual([520, 3_001, 3_002, 3_003, 3_004]);
    // Distant speaker frames (600..609), including the single-window -28 dBFS spike, never leaked.
    expect(markers.some((m) => m >= 600 && m <= 609)).toBe(false);
    expect(markers.slice(15, 25).every((m) => m === 0)).toBe(true);
    // Turn 2 opening consonant (525) and foreground speech (3026..3029) passed intact.
    expect(markers.slice(25, 30)).toEqual([525, 3_026, 3_027, 3_028, 3_029]);
  });

  it("rejects faint distant chatter above room noise even before foreground calibration", async () => {
    let sampleCursor = 0;
    // 0..5: office ambient noise floor at -46 dBFS (non-speech) -> sets ambient SNR gate to -40 dBFS
    // 6..11: distant speaker at -42 dBFS before user has ever spoken -> rejected and never calibrates!
    // 12..15: foreground user at -22 dBFS -> admitted cleanly
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 5) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -46,
            probability: 0.05,
          },
        ];
      }
      if (frameIdx <= 11) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -42,
            probability: 0.85,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -22,
          probability: 0.9,
        },
      ];
    });

    const gate = new DictationBargeInGate({ detector });
    const emitted: Int16Array[] = [];
    for (let i = 0; i <= 15; i += 1) {
      const value = i <= 5 ? 160 : i <= 11 ? 260 + i : 2_600 + i;
      emitted.push(
        ...(await gate.processFrame(new Int16Array(512).fill(value))),
      );
    }
    emitted.push(...gate.drainTrailing());

    const markers = emitted.map((chunk) => chunk[0]!);
    expect(markers.slice(0, 12).every((m) => m === 0)).toBe(true);
    expect(markers.slice(12, 16)).toEqual([2_612, 2_613, 2_614, 2_615]);
  });

  it("levels admitted quiet foreground speech with post-gate makeup gain without amplifying gated noise", async () => {
    let sampleCursor = 0;
    // Quiet USB mic: foreground user at -40 dBFS (amplitude 328), room quiet at -68 dBFS,
    // distant speaker at -54 dBFS (below -50 dBFS floor).
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 5) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -40,
            probability: 0.9,
          },
        ];
      }
      if (frameIdx <= 15) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -68,
            probability: 0.02,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -54,
          probability: 0.85,
        },
      ];
    });

    const gate = new DictationBargeInGate({ detector });
    const emitted: Int16Array[] = [];
    for (let i = 0; i <= 20; i += 1) {
      const amplitude = i <= 5 ? 328 : i <= 15 ? 12 : 65;
      emitted.push(
        ...(await gate.processFrame(new Int16Array(512).fill(amplitude))),
      );
    }
    emitted.push(...gate.drainTrailing());

    // Admitted foreground frames were boosted well above raw 328 without clipping.
    expect(emitted[5]![0]).toBeGreaterThan(1_000);
    expect(emitted[5]![0]).toBeLessThanOrEqual(30_000);
    // Distant speaker frames (16..20) remained pure digital zero.
    expect(emitted.slice(16, 21).every((chunk) => chunk[0] === 0)).toBe(true);
  });

  it("allows calibrated quiet microphones (-40 dBFS) to barge in during TTS playback while rejecting quieter echo", async () => {
    let playing = false;
    let pauseCount = 0;
    let bargeInCount = 0;
    let sampleCursor = 0;

    // Script (512 samples = 32 ms):
    // 0..3: quiet USB mic user calibrates at -40 dBFS (amplitude 328)
    // 4..12: 9 quiet windows (288 ms) lock track calibration at -40 dBFS
    // 13..18 (playing): quiet speaker echo at -54 dBFS (below -50 dBFS floor) -> rejected
    // 19..40 (playing): calibrated user speaks at -40 dBFS -> pauses and confirms barge-in
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 3) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -40,
            probability: 0.9,
          },
        ];
      }
      if (frameIdx <= 12) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -68,
            probability: 0.02,
          },
        ];
      }
      if (frameIdx <= 18) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -54,
            probability: 0.85,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -40,
          probability: 0.9,
        },
      ];
    });

    const gate = new DictationBargeInGate({
      detector,
      isPlaybackActive: () => playing,
      onPause: () => {
        pauseCount += 1;
        return true;
      },
      onBargeIn: () => {
        bargeInCount += 1;
        playing = false;
      },
    });

    for (let i = 0; i <= 12; i += 1) {
      await gate.processFrame(new Int16Array(512).fill(i <= 3 ? 328 : 12));
    }

    playing = true;
    for (let i = 13; i <= 18; i += 1) {
      const out = await gate.processFrame(new Int16Array(512).fill(65));
      for (const chunk of out) expect(chunk[0]).toBe(0);
    }
    expect(pauseCount).toBe(0);
    expect(bargeInCount).toBe(0);

    let totalInSamples = 0;
    let totalOutSamples = 0;
    const admittedAmplitudes: number[] = [];
    for (let i = 19; i <= 40; i += 1) {
      const input = new Int16Array(512).fill(328);
      totalInSamples += input.length;
      const out = await gate.processFrame(input);
      for (const chunk of out) {
        totalOutSamples += chunk.length;
        if (chunk[0] !== 0) admittedAmplitudes.push(chunk[0]!);
      }
    }
    for (const chunk of gate.drainTrailing()) totalOutSamples += chunk.length;

    expect(pauseCount).toBe(1);
    expect(bargeInCount).toBe(1);
    expect(playing).toBe(false);
    expect(totalOutSamples).toBe(totalInSamples);
    // All 22 barge-in frames (19..40) flushed intact and leveled by makeup gain.
    expect(admittedAmplitudes).toHaveLength(22);
    expect(admittedAmplitudes.at(-1)).toBeGreaterThan(1_000);
    expect(admittedAmplitudes.at(-1)).toBeLessThanOrEqual(30_000);
  });

  it("does not lock calibration prematurely on a 32 ms pause after a loud opening burst", async () => {
    let sampleCursor = 0;
    // 0..2: 96 ms loud throat clear / exclamation at -14 dBFS
    // 3: 32 ms quiet pause at -62 dBFS (must NOT lock calibration at -14 dBFS)
    // 4..15: normal foreground speech at -25 dBFS (must all pass and pull calibration to -25 dBFS)
    // 16..30: 480 ms quiet completes turn calibration around -25 dBFS
    // 31..36: distant speaker at -38 dBFS (13 dB below -25 dBFS) -> rejected
    // 37..40: normal user turn 2 at -25 dBFS -> admitted
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 2) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -14,
            probability: 0.95,
          },
        ];
      }
      if (frameIdx === 3 || (frameIdx >= 16 && frameIdx <= 30)) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -62,
            probability: 0.03,
          },
        ];
      }
      if (frameIdx <= 15 || frameIdx >= 37) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -25,
            probability: 0.9,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -38,
          probability: 0.85,
        },
      ];
    });

    const gate = new DictationBargeInGate({ detector });
    const emitted: Int16Array[] = [];
    for (let i = 0; i <= 40; i += 1) {
      const value =
        i === 3 || (i >= 16 && i <= 30)
          ? 10
          : i >= 31 && i <= 36
            ? 410 + (i - 31)
            : 2_000 + i;
      emitted.push(
        ...(await gate.processFrame(new Int16Array(512).fill(value))),
      );
    }
    emitted.push(...gate.drainTrailing());

    const markers = emitted.map((chunk) => chunk[0]!);
    // Every -25 dBFS frame after the 32 ms pause was admitted (never muted).
    expect(markers.slice(4, 16).every((m) => m >= 2_004)).toBe(true);
    // Distant -38 dBFS speech was silenced after the turn calibrated at -25 dBFS.
    expect(markers.slice(31, 37).every((m) => m === 0)).toBe(true);
    // Follow-up -25 dBFS user speech reopens the gate cleanly.
    expect(markers.slice(37, 41).every((m) => m >= 2_037)).toBe(true);
  });

  it("adapts listening calibration downward immediately from admitted speech tails", async () => {
    let sampleCursor = 0;
    // 0..5: loud Turn 1 at -16 dBFS
    // 6..20: 480 ms quiet locks calibration at -16 dBFS (baseThreshold = -26 dBFS)
    // 21..23: Turn 2 starts at -24 dBFS (admitted via baseSpeech)
    // 24..33: user leans back to -28 dBFS (admitted via followTail hysteresis, not baseSpeech)
    // 34..48: 480 ms quiet adapts calibration downward immediately to -28 dBFS
    // 49..53: Turn 3 at -28 dBFS must reopen cleanly instead of staying locked out
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 5) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -16,
            probability: 0.95,
          },
        ];
      }
      if (
        (frameIdx >= 6 && frameIdx <= 20) ||
        (frameIdx >= 34 && frameIdx <= 48)
      ) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -62,
            probability: 0.03,
          },
        ];
      }
      if (frameIdx <= 23) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -24,
            probability: 0.9,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -28,
          probability: 0.9,
        },
      ];
    });

    const gate = new DictationBargeInGate({ detector });
    const emitted: Int16Array[] = [];
    for (let i = 0; i <= 53; i += 1) {
      const value =
        (i >= 6 && i <= 20) || (i >= 34 && i <= 48) ? 10 : 1_300 + i;
      emitted.push(
        ...(await gate.processFrame(new Int16Array(512).fill(value))),
      );
    }
    emitted.push(...gate.drainTrailing());

    const markers = emitted.map((chunk) => chunk[0]!);
    // Turn 3 frames (49..53) at -28 dBFS passed (not muted at -26 dBFS).
    expect(markers.slice(49, 54).every((m) => m >= 1_349)).toBe(true);
  });

  it("clears partial turn level samples across long pauses so isolated loud bursts cannot calibrate the gate", async () => {
    let sampleCursor = 0;
    // Three isolated 32 ms loud bursts (-10 dBFS, rejected by the 64 ms onset gate)
    // separated by 480 ms quiet pauses (frames 0, 16, 32) must not accumulate into
    // a locked -10 dBFS calibration before normal -26 dBFS speech starts at frame 48.
    const burstFrames = new Set([0, 16, 32]);
    const detector = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (burstFrames.has(frameIdx)) {
        return [
          {
            throughSample: sampleCursor,
            speech: true,
            levelDb: -10,
            probability: 0.95,
          },
        ];
      }
      if (frameIdx < 48) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -62,
            probability: 0.03,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -26,
          probability: 0.9,
        },
      ];
    });

    const gate = new DictationBargeInGate({ detector });
    const emitted: Int16Array[] = [];
    for (let i = 0; i <= 52; i += 1) {
      const value = burstFrames.has(i) ? 8_000 : i < 48 ? 10 : 2_000 + i;
      emitted.push(
        ...(await gate.processFrame(new Int16Array(512).fill(value))),
      );
    }
    emitted.push(...gate.drainTrailing());

    const markers = emitted.map((chunk) => chunk[0]!);
    // Isolated 32 ms bursts stayed gated; normal -26 dBFS speech passed intact.
    expect(markers.slice(0, 48).every((m) => m === 0)).toBe(true);
    expect(markers.slice(48, 53).every((m) => m >= 2_048)).toBe(true);
  });

  it("preserves multi-window unvoiced opening consonants longer than 64 ms while still flushing pure quiet", async () => {
    // Part 1: 4 consecutive 32 ms (128 ms) unvoiced /s/ fricatives at -36 dBFS,
    // followed by voiced foreground vowel at -20 dBFS.
    let sampleCursor = 0;
    const detector32 = makeStubDetector((frameIdx) => {
      sampleCursor += 512;
      if (frameIdx <= 3) {
        return [
          {
            throughSample: sampleCursor,
            speech: false,
            levelDb: -36,
            probability: 0.18,
          },
        ];
      }
      return [
        {
          throughSample: sampleCursor,
          speech: true,
          levelDb: -20,
          probability: 0.92,
        },
      ];
    });

    const gate32 = new DictationBargeInGate({ detector: detector32 });
    const emitted32: Int16Array[] = [];
    for (let i = 0; i <= 6; i += 1) {
      const value = i <= 3 ? 520 + i : 3_000 + i;
      emitted32.push(
        ...(await gate32.processFrame(new Int16Array(512).fill(value))),
      );
    }
    emitted32.push(...gate32.drainTrailing());
    expect(emitted32.map((chunk) => chunk[0])).toEqual([
      520, 521, 522, 523, 3_004, 3_005, 3_006,
    ]);

    // Part 2: Real 20 ms (320-sample) TrackAudioInput cadence buffering 512-sample
    // Silero windows: 6 frames (120 ms) of unvoiced /s/ followed by 5 voiced frames.
    let bufferedSamples = 0;
    let through20 = 0;
    let totalIn20 = 0;
    const detector20: SpeechActivityDetector = {
      async pushPCM(pcm: Int16Array) {
        bufferedSamples += pcm.length;
        const activities: SpeechActivity[] = [];
        while (bufferedSamples >= 512) {
          bufferedSamples -= 512;
          through20 += 512;
          const voiced = pcm[0]! >= 3_000;
          activities.push({
            throughSample: through20,
            speech: voiced,
            levelDb: voiced ? -20 : -36,
            probability: voiced ? 0.92 : 0.15,
          });
        }
        return activities;
      },
      close: () => undefined,
    };
    const gate20 = new DictationBargeInGate({ detector: detector20 });
    const emitted20: Int16Array[] = [];
    for (let i = 0; i < 11; i += 1) {
      const value = i < 6 ? 510 + i : 3_100 + (i - 6);
      const frame = new Int16Array(320).fill(value);
      totalIn20 += frame.length;
      emitted20.push(...(await gate20.processFrame(frame)));
    }
    emitted20.push(...gate20.drainTrailing());
    expect(emitted20.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(
      totalIn20,
    );
    expect(emitted20.map((chunk) => chunk[0])).toEqual([
      510, 511, 512, 513, 514, 515, 3_100, 3_101, 3_102, 3_103, 3_104,
    ]);

    // Part 3: A non-speech knock followed by 2 pure quiet windows (-62 dBFS)
    // flushes held pre-roll as silence within 64 ms.
    let knockCursor = 0;
    const knockDetector = makeStubDetector((frameIdx) => {
      knockCursor += 512;
      return [
        {
          throughSample: knockCursor,
          speech: false,
          levelDb: frameIdx === 0 ? -30 : -62,
          probability: 0.05,
        },
      ];
    });
    const knockGate = new DictationBargeInGate({ detector: knockDetector });
    expect(
      await knockGate.processFrame(new Int16Array(512).fill(1_000)),
    ).toEqual([]);
    expect(await knockGate.processFrame(new Int16Array(512).fill(10))).toEqual(
      [],
    );
    const flushedQuiet = await knockGate.processFrame(
      new Int16Array(512).fill(10),
    );
    expect(flushedQuiet).toHaveLength(3);
    expect(flushedQuiet.every((chunk) => chunk[0] === 0)).toBe(true);
  });

  it("resets makeup gain and passes raw audio unmodified if the dictation VAD fails during inference", async () => {
    const close = vi.fn();
    let frameIdx = 0;
    const detector: SpeechActivityDetector = {
      async pushPCM() {
        const current = frameIdx;
        frameIdx += 1;
        if (current < 6) {
          return [
            {
              throughSample: (current + 1) * 512,
              speech: true,
              levelDb: -40,
              probability: 0.9,
            },
          ];
        }
        throw new Error("Inference unavailable");
      },
      close,
    };

    const gate = new DictationBargeInGate({ detector });
    const emitted: Int16Array[] = [];
    for (let i = 0; i < 8; i += 1) {
      emitted.push(...(await gate.processFrame(new Int16Array(512).fill(328))));
    }

    expect(close).toHaveBeenCalledOnce();
    // Before inference failure, quiet foreground speech was leveled above 328.
    expect(emitted[5]![0]).toBeGreaterThan(1_000);
    // On and after failure, ungated audio passes raw without makeup gain.
    expect(emitted[6]![0]).toBe(328);
    expect(emitted[7]![0]).toBe(328);
  });

  it("pauses and resumes DictationTtsController without aborting synthesis or losing unheard frames", async () => {
    const capturedMarkers: number[] = [];
    let queuedDuration = 0;
    let resolvePlayout!: () => void;
    let playoutWaitCount = 0;
    const sink: DictationTtsAudioSink = {
      get queuedDuration() {
        return queuedDuration;
      },
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedMarkers.push(frame.data[0]!);
        // rtc-node reports queued playout in milliseconds.
        queuedDuration += 20;
      }),
      waitForPlayout: vi.fn(async () => {
        playoutWaitCount += 1;
        if (playoutWaitCount === 1) {
          await new Promise<void>((resolve) => {
            resolvePlayout = resolve;
          });
        }
        queuedDuration = 0;
      }),
      clearQueue: vi.fn(() => {
        queuedDuration = 0;
        resolvePlayout?.();
      }),
      close: vi.fn(async () => undefined),
    };

    let streamAborted = false;
    let releaseSynth!: () => void;
    const synthGate = new Promise<void>((resolve) => {
      releaseSynth = resolve;
    });

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream: vi.fn(async function* ({
        signal,
      }: {
        readonly signal: AbortSignal;
      }) {
        signal.addEventListener("abort", () => {
          streamAborted = true;
        });
        await synthGate;
        yield { pcm: new Int16Array(480).fill(101), sampleRate: 24_000 };
        yield { pcm: new Int16Array(480).fill(202), sampleRate: 24_000 };
        yield { pcm: new Int16Array(480).fill(303), sampleRate: 24_000 };
      }),
      publishTrack: async () => sink,
    });

    const speakTask = controller.speak({
      messageId: "msg_pause_resume",
      text: "Hello pause and resume.",
    });

    // While still synthesizing chunk 0 before any audio is emitted, isAudioActive is false.
    expect(controller.isPlaying).toBe(true);
    expect(controller.isAudioActive).toBe(false);
    expect(controller.pause()).toBe(false);

    releaseSynth();
    // Wait until all 3 frames are queued and waitForPlayout is active.
    for (let i = 0; i < 20 && playoutWaitCount === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(controller.isAudioActive).toBe(true);
    expect(capturedMarkers).toEqual([101, 202, 303]);

    // Pause while 40 ms (2 frames: 202, 303) remain unheard in AudioSource.
    queuedDuration = 40;
    expect(controller.pause()).toBe(true);
    expect(controller.isPaused).toBe(true);
    expect(controller.isAudioActive).toBe(true);

    // Resume: must replay frames 202 and 303 cleanly and never abort synthesis.
    controller.resume();
    await speakTask;
    expect(streamAborted).toBe(false);
    expect(controller.isPaused).toBe(false);
    expect(controller.isAudioActive).toBe(false);
    expect(capturedMarkers).toEqual([101, 202, 303, 202, 303]);
  });

  it("replays unheard frames before a frame produced while the reply was paused", async () => {
    const capturedMarkers: number[] = [];
    let queuedDuration = 0;
    const sink: DictationTtsAudioSink = {
      get queuedDuration() {
        return queuedDuration;
      },
      captureFrame: vi.fn(async (frame: AudioFrame) => {
        capturedMarkers.push(frame.data[0]!);
        queuedDuration += 20;
      }),
      waitForPlayout: vi.fn(async () => {
        queuedDuration = 0;
      }),
      clearQueue: vi.fn(() => {
        queuedDuration = 0;
      }),
      close: vi.fn(async () => undefined),
    };
    let releaseSecondFrame!: () => void;
    const secondFrameGate = new Promise<void>((resolve) => {
      releaseSecondFrame = resolve;
    });

    const controller = new DictationTtsController({
      synthesize: vi.fn(async () => ({
        pcm: new Int16Array(480),
        sampleRate: 24_000,
      })),
      synthesizeStream: vi.fn(async function* () {
        yield { pcm: new Int16Array(480).fill(101), sampleRate: 24_000 };
        await secondFrameGate;
        yield { pcm: new Int16Array(480).fill(202), sampleRate: 24_000 };
      }),
      publishTrack: async () => sink,
    });

    const speakTask = controller.speak({
      messageId: "msg_pause_while_waiting",
      text: "Hello pause while waiting.",
    });
    for (let i = 0; i < 20 && capturedMarkers.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(capturedMarkers).toEqual([101]);

    // The consumer is waiting for the next frame when the pause lands, with
    // frame 101 still unheard in the track.
    expect(controller.pause()).toBe(true);
    releaseSecondFrame();
    await new Promise((r) => setTimeout(r, 10));
    expect(capturedMarkers).toEqual([101]);

    controller.resume();
    await speakTask;
    expect(capturedMarkers).toEqual([101, 101, 202]);
  });

  it("observes a failed track publish before the first audio without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const failingPublish = async (): Promise<DictationTtsAudioSink> => {
        throw new Error("publish failed");
      };
      const streaming = new DictationTtsController({
        synthesize: vi.fn(async () => ({
          pcm: new Int16Array(480),
          sampleRate: 24_000,
        })),
        synthesizeStream: vi.fn(async function* () {
          await new Promise((r) => setTimeout(r, 20));
          yield { pcm: new Int16Array(480).fill(1), sampleRate: 24_000 };
        }),
        publishTrack: failingPublish,
      });
      await streaming.speak({ messageId: "msg_stream", text: "Hello there." });

      const batch = new DictationTtsController({
        synthesize: vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 20));
          throw new Error("synthesis failed");
        }),
        publishTrack: failingPublish,
      });
      await batch.speak({ messageId: "msg_batch", text: "Hello there." });
      await new Promise((r) => setTimeout(r, 40));

      expect(unhandled).toEqual([]);
      expect(streaming.isPlaying).toBe(false);
      expect(batch.isPlaying).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
