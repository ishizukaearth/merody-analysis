const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 5173);
const SAMPLE_RATE = 16000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".csv": "text/csv; charset=utf-8",
};

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function safeFileName(name) {
  const base = path.basename(name || "");
  if (!base || base !== name) return null;
  return base;
}

function listAudioFiles() {
  return fs
    .readdirSync(ROOT)
    .filter((file) => /\.(mp3|wav|m4a|flac|ogg)$/i.test(file))
    .map((name) => {
      const stat = fs.statSync(path.join(ROOT, name));
      return { name, size: stat.size };
    });
}

function decodeWithFfmpeg(filePath) {
  return new Promise((resolve, reject) => {
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      filePath,
      "-ac",
      "1",
      "-ar",
      String(SAMPLE_RATE),
      "-f",
      "f32le",
      "pipe:1",
    ];
    const ffmpeg = spawn("ffmpeg", args, { windowsHide: true });
    const chunks = [];
    const errors = [];

    ffmpeg.stdout.on("data", (chunk) => chunks.push(chunk));
    ffmpeg.stderr.on("data", (chunk) => errors.push(chunk));
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(Buffer.concat(errors).toString("utf8") || `ffmpeg exited with ${code}`));
        return;
      }
      const buffer = Buffer.concat(chunks);
      resolve(new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4));
    });
  });
}

function median(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function midiToNote(midi) {
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  return `${names[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
}

function freqToMidi(freq) {
  return Math.round(69 + 12 * Math.log2(freq / 440));
}

function estimatePitch(samples, start, frameSize, range) {
  let rms = 0;
  for (let i = 0; i < frameSize; i += 1) {
    const sample = samples[start + i] || 0;
    rms += sample * sample;
  }
  rms = Math.sqrt(rms / frameSize);
  if (rms < 0.012) return null;

  const minTau = Math.floor(SAMPLE_RATE / range.max);
  const maxTau = Math.floor(SAMPLE_RATE / range.min);
  let bestTau = 0;
  let bestScore = -Infinity;

  for (let tau = minTau; tau <= maxTau; tau += 1) {
    let corr = 0;
    let energyA = 0;
    let energyB = 0;
    for (let i = 0; i < frameSize - maxTau; i += 2) {
      const a = samples[start + i] || 0;
      const b = samples[start + i + tau] || 0;
      corr += a * b;
      energyA += a * a;
      energyB += b * b;
    }
    const denom = Math.sqrt(energyA * energyB) || 1;
    const score = corr / denom;
    if (score > bestScore) {
      bestScore = score;
      bestTau = tau;
    }
  }

  if (bestScore < 0.42 || !bestTau) return null;

  let refinedTau = bestTau;
  if (bestTau > minTau && bestTau < maxTau) {
    const scores = [];
    for (const tau of [bestTau - 1, bestTau, bestTau + 1]) {
      let corr = 0;
      let energyA = 0;
      let energyB = 0;
      for (let i = 0; i < frameSize - maxTau; i += 2) {
        const a = samples[start + i] || 0;
        const b = samples[start + i + tau] || 0;
        corr += a * b;
        energyA += a * a;
        energyB += b * b;
      }
      scores.push(corr / (Math.sqrt(energyA * energyB) || 1));
    }
    const [left, center, right] = scores;
    const divisor = left - 2 * center + right;
    if (Math.abs(divisor) > 0.0001) {
      refinedTau = bestTau + 0.5 * (left - right) / divisor;
    }
  }

  const frequency = SAMPLE_RATE / refinedTau;
  if (!Number.isFinite(frequency) || frequency < range.min || frequency > range.max) return null;
  return { frequency, confidence: bestScore, rms };
}

function smoothFrames(frames) {
  return frames.map((frame, index) => {
    if (!frame.frequency) return frame;
    const nearby = frames
      .slice(Math.max(0, index - 2), Math.min(frames.length, index + 3))
      .filter((item) => item.frequency)
      .map((item) => item.midi);
    const midi = Math.round(median(nearby));
    return { ...frame, midi, note: midiToNote(midi) };
  });
}

function mergeNotes(frames, hopMs) {
  const notes = [];
  let current = null;

  for (const frame of frames) {
    if (!frame.frequency) {
      if (current) current.gap += hopMs;
      if (current && current.gap > hopMs * 2) {
        current.durationMs = Math.max(0, current.endMs - current.startMs);
        notes.push(current);
        current = null;
      }
      continue;
    }

    if (!current) {
      current = {
        note: frame.note,
        midi: frame.midi,
        startMs: frame.timeMs,
        endMs: frame.timeMs + hopMs,
        durationMs: hopMs,
        samples: [frame.frequency],
        confidence: frame.confidence,
        gap: 0,
      };
      continue;
    }

    if (Math.abs(frame.midi - current.midi) <= 1 && current.gap <= hopMs * 2) {
      current.samples.push(frame.frequency);
      current.midi = Math.round(median(current.samples.map(freqToMidi)));
      current.note = midiToNote(current.midi);
      current.endMs = frame.timeMs + hopMs;
      current.confidence = Math.max(current.confidence, frame.confidence);
      current.gap = 0;
      continue;
    }

    current.durationMs = Math.max(0, current.endMs - current.startMs);
    notes.push(current);
    current = {
      note: frame.note,
      midi: frame.midi,
      startMs: frame.timeMs,
      endMs: frame.timeMs + hopMs,
      durationMs: hopMs,
      samples: [frame.frequency],
      confidence: frame.confidence,
      gap: 0,
    };
  }

  if (current) {
    current.durationMs = Math.max(0, current.endMs - current.startMs);
    notes.push(current);
  }

  return notes
    .filter((note) => note.durationMs >= 120)
    .map((note, index) => ({
      index: index + 1,
      note: note.note,
      midi: note.midi,
      frequency: Number(median(note.samples).toFixed(2)),
      startMs: Math.round(note.startMs),
      durationMs: Math.round(note.durationMs),
      confidence: Number(note.confidence.toFixed(2)),
    }));
}

async function analyzeAudio(filePath, range) {
  const samples = await decodeWithFfmpeg(filePath);
  const frameSize = 2048;
  const hopSize = 1024;
  const hopMs = (hopSize / SAMPLE_RATE) * 1000;
  const frames = [];

  for (let start = 0; start + frameSize < samples.length; start += hopSize) {
    const pitch = estimatePitch(samples, start, frameSize, range);
    const timeMs = (start / SAMPLE_RATE) * 1000;
    if (!pitch) {
      frames.push({ timeMs, frequency: null, midi: null, note: null, confidence: 0 });
      continue;
    }
    const midi = freqToMidi(pitch.frequency);
    frames.push({
      timeMs,
      frequency: pitch.frequency,
      midi,
      note: midiToNote(midi),
      confidence: pitch.confidence,
      rms: pitch.rms,
    });
  }

  const smoothed = smoothFrames(frames);
  const notes = mergeNotes(smoothed, hopMs);
  return {
    sampleRate: SAMPLE_RATE,
    durationMs: Math.round((samples.length / SAMPLE_RATE) * 1000),
    notes,
  };
}

function serveStatic(req, res, pathname) {
  const fileName = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
  const fullPath = path.resolve(ROOT, fileName);
  if (!fullPath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(fullPath, (error, data) => {
    if (error) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME_TYPES[path.extname(fullPath).toLowerCase()] || "application/octet-stream" });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === "/api/files") {
      sendJson(res, 200, { files: listAudioFiles() });
      return;
    }
    if (url.pathname === "/api/analyze") {
      const name = safeFileName(url.searchParams.get("file"));
      const min = Math.max(70, Math.min(600, Number(url.searchParams.get("min")) || 140));
      const max = Math.max(min + 80, Math.min(1200, Number(url.searchParams.get("max")) || 880));
      if (!name) {
        sendJson(res, 400, { error: "音声ファイル名が不正です。" });
        return;
      }
      const fullPath = path.join(ROOT, name);
      if (!fs.existsSync(fullPath)) {
        sendJson(res, 404, { error: "音声ファイルが見つかりません。" });
        return;
      }
      const result = await analyzeAudio(fullPath, { min, max });
      sendJson(res, 200, { file: name, range: { min, max }, ...result });
      return;
    }
    if (url.pathname.startsWith("/audio/")) {
      const name = safeFileName(decodeURIComponent(url.pathname.replace("/audio/", "")));
      if (!name) {
        res.writeHead(400);
        res.end("Bad request");
        return;
      }
      serveStatic(req, res, `/${encodeURIComponent(name)}`);
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (error) {
    sendJson(res, 500, { error: error.message });
  }
});

server.listen(PORT, () => {
  console.log(`Melody analysis app: http://localhost:${PORT}`);
});
