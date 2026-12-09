
const express = require("express");
const multer = require("multer");
const cors = require("cors");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const ffmpegPath = require("ffmpeg-static");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({
  origin: process.env.ALLOWED_ORIGIN || "*"
}));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = file.mimetype.startsWith("audio/") ||
                    file.mimetype.startsWith("video/");
    cb(allowed ? null : new Error("فقط فایل صوتی یا ویدیویی مجاز است."), allowed);
  }
});

const requests = new Map();

function rateLimit(req, res, next) {
  const ip = req.ip;
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const record = requests.get(ip) || { count: 0, start: now };

  if (now - record.start > hour) {
    record.count = 0;
    record.start = now;
  }

  record.count++;
  requests.set(ip, record);

  if (record.count > 10) {
    return res.status(429).json({ error: "تعداد درخواست‌ها زیاد است. بعداً دوباره امتحان کن." });
  }
  next();
}

function extractAudio(inputBuffer) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "music-"));
    const input = path.join(dir, "input");
    const output = path.join(dir, "sample.mp3");

    fs.writeFileSync(input, inputBuffer);

    const args = [
      "-y", "-i", input,
      "-t", "15",
      "-vn",
      "-ac", "2",
      "-ar", "44100",
      "-b:a", "128k",
      output
    ];

    const process = spawn(ffmpegPath, args);
    let errorText = "";

    process.stderr.on("data", chunk => {
      errorText += chunk.toString();
    });

    process.on("error", err => {
      fs.rmSync(dir, { recursive: true, force: true });
      reject(err);
    });

    process.on("close", code => {
      if (code !== 0 || !fs.existsSync(output)) {
        fs.rmSync(dir, { recursive: true, force: true });
        return reject(new Error("تبدیل فایل صوتی انجام نشد."));
      }

      try {
        const buffer = fs.readFileSync(output);
        fs.rmSync(dir, { recursive: true, force: true });
        resolve(buffer);
      } catch (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        reject(err);
      }
    });
  });
}

async function identifyMusic(sample) {
  const host = process.env.ACR_HOST;
  const accessKey = process.env.ACR_ACCESS_KEY;
  const accessSecret = process.env.ACR_ACCESS_SECRET;

  if (!host || !accessKey || !accessSecret) {
    throw new Error("تنظیمات سرویس تشخیص موسیقی روی سرور کامل نیست.");
  }

  const httpMethod = "POST";
  const httpUri = "/v1/identify";
  const dataType = "audio";
  const signatureVersion = "1";
  const timestamp = Math.floor(Date.now() / 1000);

  const stringToSign = [
    httpMethod,
    httpUri,
    accessKey,
    dataType,
    signatureVersion,
    timestamp
  ].join("\n");

  const signature = crypto
    .createHmac("sha1", accessSecret)
    .update(stringToSign)
    .digest("base64");

  const form = new FormData();
  form.append("sample", new Blob([sample]), "sample.mp3");
  form.append("sample_bytes", String(sample.length));
  form.append("access_key", accessKey);
  form.append("data_type", dataType);
  form.append("signature_version", signatureVersion);
  form.append("signature", signature);
  form.append("timestamp", String(timestamp));

  const response = await fetch(`https://${host}${httpUri}`, {
    method: "POST",
    body: form
  });

  const result = await response.json();

  if (!response.ok || result.status?.code !== 0) {
    throw new Error(result.status?.msg || "سرویس نتوانست آهنگ را شناسایی کند.");
  }

  const music = result.metadata?.music?.[0];
  if (!music) return { title: null, artist: null };

  return {
    title: music.title || null,
    artist: music.artists?.map(a => a.name).filter(Boolean).join(", ") || null
  };
}

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", message: "Music Clip Pro server is running" });
});

app.post("/api/recognize", rateLimit, upload.single("media"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "فایل ارسال نشده است." });
  }

  try {
    const sample = await extractAudio(req.file.buffer);

    if (sample.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: "نمونه صوتی بیش از حد بزرگ است." });
    }

    const result = await identifyMusic(sample);
    res.json(result);
  } catch (err) {
    console.error("Recognition error:", err.message);
    res.status(500).json({ error: err.message || "خطای سرور" });
  }
});

app.use((err, req, res, next) => {
  res.status(400).json({ error: err.message || "درخواست نامعتبر است." });
});

app.listen(PORT, () => {
  console.log(`Music Clip Pro server running on port ${PORT}`);
});
