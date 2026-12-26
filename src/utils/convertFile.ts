import ffmpeg from "fluent-ffmpeg";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { createRequire } from "module";
import { AppError } from "./appError.js";
import sharp from "sharp";

const require = createRequire(import.meta.url);

function resolveFfmpegPath(): string | null {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  if (fs.existsSync("/usr/bin/ffmpeg")) {
    return "/usr/bin/ffmpeg";
  }
  try {
    const staticPath = require("ffmpeg-static") as string | null;
    if (staticPath && fs.existsSync(staticPath)) {
      return staticPath;
    }
  } catch {
    // ffmpeg-static not installed; fall back to system PATH
  }
  return null;
}

const resolvedFfmpegPath = resolveFfmpegPath();
if (resolvedFfmpegPath) {
  ffmpeg.setFfmpegPath(resolvedFfmpegPath);
}

/**
 * Converts any uploaded audio buffer (webm, m4a, mp3, wav, ogg, etc.) into a
 * WhatsApp-compliant OGG Opus mono 48kHz voice note (playable on iOS, Android & Web).
 * Uses seekable temp files so MP4/M4A/WebM containers never fail with "moov atom not found"
 * and so the resulting OGG file always carries valid duration/header metadata.
 */
export const convertVoiceBuffer = async (inputBuffer: Buffer): Promise<Buffer> => {
  const id = crypto.randomBytes(8).toString("hex");
  const tmpDir = os.tmpdir();
  const inputPath = path.join(tmpDir, `wa-voice-in-${id}`);
  const outputPath = path.join(tmpDir, `wa-voice-out-${id}.ogg`);

  await fs.promises.writeFile(inputPath, inputBuffer);

  try {
    await new Promise<void>((resolve, reject) => {
      ffmpeg(inputPath)
        .noVideo()
        .audioFilters("asetpts=PTS-STARTPTS")
        .audioCodec("libopus")
        .audioChannels(1)
        .audioFrequency(48000)
        .audioBitrate("16k")
        .format("ogg")
        .outputOptions([
          "-application voip",
          "-vbr on",
          "-frame_duration 20",
          "-avoid_negative_ts make_zero",
        ])
        .on("end", () => resolve())
        .on("error", (err) => reject(err))
        .save(outputPath);
    });

    return await fs.promises.readFile(outputPath);
  } finally {
    await Promise.all([
      fs.promises.unlink(inputPath).catch(() => {}),
      fs.promises.unlink(outputPath).catch(() => {}),
    ]);
  }
};

/**
 * Computes exact integer duration (seconds) and a WhatsApp-spec 64-byte waveform
 * (Uint8Array of 0..100 normalized amplitudes) from any audio buffer using ffmpeg.
 * Prevents iOS/Android WhatsApp from rejecting or failing to play ptt voice notes.
 */
export const extractAudioMetadata = async (
  audioBuffer: Buffer,
): Promise<{ seconds: number; waveform: Uint8Array }> => {
  const id = crypto.randomBytes(8).toString("hex");
  const tmpDir = os.tmpdir();
  const inputPath = path.join(tmpDir, `wa-wave-in-${id}.ogg`);
  const pcmPath = path.join(tmpDir, `wa-wave-out-${id}.pcm`);

  await fs.promises.writeFile(inputPath, audioBuffer);

  try {
    await new Promise<void>((resolve, reject) => {
      ffmpeg(inputPath)
        .noVideo()
        .audioChannels(1)
        .audioFrequency(8000)
        .format("s16le")
        .on("end", () => resolve())
        .on("error", (err) => reject(err))
        .save(pcmPath);
    });

    const pcm = await fs.promises.readFile(pcmPath);
    const totalSamples = Math.floor(pcm.length / 2);
    const seconds = Math.max(1, Math.round(totalSamples / 8000));

    const bars = 64;
    const waveform = new Uint8Array(bars);
    if (totalSamples > 0) {
      const blockSize = Math.max(1, Math.floor(totalSamples / bars));
      const rawAmps = new Float64Array(bars);
      let maxAmp = 0;
      for (let i = 0; i < bars; i++) {
        const start = i * blockSize;
        const end = Math.min(totalSamples, start + blockSize);
        let sum = 0;
        let count = 0;
        for (let j = start; j < end; j++) {
          sum += Math.abs(pcm.readInt16LE(j * 2));
          count++;
        }
        const avg = count > 0 ? sum / count : 0;
        rawAmps[i] = avg;
        if (avg > maxAmp) maxAmp = avg;
      }
      if (maxAmp > 0) {
        for (let i = 0; i < bars; i++) {
          waveform[i] = Math.min(100, Math.round((rawAmps[i]! / maxAmp) * 100));
        }
      }
    }

    return { seconds, waveform };
  } finally {
    await Promise.all([
      fs.promises.unlink(inputPath).catch(() => {}),
      fs.promises.unlink(pcmPath).catch(() => {}),
    ]);
  }
};

export const convertImageBuffer = async (
  input: Buffer,
): Promise<{ buffer: Buffer; mimeType: string; ext: string }> => {
  try {
    const outputBuffer = await sharp(input).png({ quality: 80 }).toBuffer();

    return {
      buffer: outputBuffer,
      mimeType: "image/png",
      ext: "png",
    };
  } catch (err) {
    console.error("Image conversion error:", err);
    throw new AppError("فشل في تحويل الصورة", 500);
  }
};
