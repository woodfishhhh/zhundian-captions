import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import WebSocket from "ws";

const DEFAULT_URL = "wss://api.stepfun.com/v1/realtime/asr/stream";

export class StepAudioStreamClient {
  constructor({
    apiKey,
    url = DEFAULT_URL,
    language = "zh",
    prompt = "请准确记录直播语音。",
    silenceDurationMs = 700,
  }) {
    if (!apiKey) {
      throw new Error("STEPFUN_API_KEY is required");
    }

    this.apiKey = apiKey;
    this.url = url;
    this.language = language;
    this.prompt = prompt;
    this.silenceDurationMs = silenceDurationMs;
    this.socket = null;
    this.events = [];
    this.listeners = new Set();
  }

  async connect({ timeoutMs = 15_000 } = {}) {
    if (this.socket) {
      throw new Error("StepAudio client is already connected");
    }

    const socket = new WebSocket(this.url, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
    });
    this.socket = socket;

    socket.on("message", (raw) => {
      const receivedAt = performance.now();
      let event;
      try {
        event = JSON.parse(raw.toString());
      } catch {
        event = { type: "unparseable", raw: raw.toString() };
      }
      event._receivedAt = receivedAt;
      this.events.push(event);
      for (const listener of this.listeners) {
        listener(event);
      }
    });

    await waitForSocketOpen(socket, timeoutMs);
    socket.send(
      JSON.stringify({
        event_id: randomUUID(),
        type: "session.update",
        session: {
          audio: {
            input: {
              format: {
                type: "pcm",
                codec: "pcm_s16le",
                rate: 16_000,
                bits: 16,
                channel: 1,
              },
              transcription: {
                model: "stepaudio-2.5-asr-stream",
                language: this.language,
                prompt: this.prompt,
                full_rerun_on_commit: true,
                enable_itn: true,
                enable_timestamp_align: true,
              },
              turn_detection: {
                type: "server_vad",
                silence_duration_ms: this.silenceDurationMs,
                threshold: 0.5,
              },
            },
          },
        },
      }),
    );

    await this.waitForEvent(
      (event) => event.type === "session.updated",
      timeoutMs,
      "Timed out waiting for StepAudio session.updated",
    );
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  sendPcm(chunk) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error("StepAudio socket is not open");
    }
    this.socket.send(
      JSON.stringify({
        event_id: randomUUID(),
        type: "input_audio_buffer.append",
        audio: Buffer.from(chunk).toString("base64"),
      }),
    );
  }

  waitForEvent(predicate, timeoutMs = 15_000, timeoutMessage = "Event timed out") {
    const existing = this.events.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      const unsubscribe = this.onEvent((event) => {
        if (!predicate(event)) {
          return;
        }
        clearTimeout(timer);
        unsubscribe();
        resolve(event);
      });
    });
  }

  async close() {
    const socket = this.socket;
    this.socket = null;
    if (!socket || socket.readyState === WebSocket.CLOSED) {
      return;
    }

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.close();
    });
  }
}

function waitForSocketOpen(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error("Timed out opening StepAudio WebSocket"));
    }, timeoutMs);

    socket.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
