import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Locate an ffmpeg with drawtext support: $FFMPEG_PATH, Homebrew's keg-only ffmpeg-full,
 * or whatever is on PATH.
 */
export function resolveFfmpeg(): { ffmpeg: string; ffprobe: string } {
  if (process.env.FFMPEG_PATH) {
    return { ffmpeg: process.env.FFMPEG_PATH, ffprobe: process.env.FFPROBE_PATH ?? 'ffprobe' };
  }
  for (const prefix of ['/opt/homebrew/opt/ffmpeg-full/bin', '/usr/local/opt/ffmpeg-full/bin']) {
    if (fs.existsSync(path.join(prefix, 'ffmpeg'))) {
      return { ffmpeg: path.join(prefix, 'ffmpeg'), ffprobe: path.join(prefix, 'ffprobe') };
    }
  }
  return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
}

export function ffmpegAvailable(): boolean {
  try {
    execFileSync(resolveFfmpeg().ffmpeg, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function ffmpegHasDrawtext(): boolean {
  try {
    const out = execFileSync(resolveFfmpeg().ffmpeg, ['-hide_banner', '-filters'], {
      encoding: 'utf8',
    });
    return /\sdrawtext\s/.test(out);
  } catch {
    return false;
  }
}

export const MEDIA_DIR = path.resolve('tests/fixtures/media');

export const SAMPLE = {
  landscape: path.join(MEDIA_DIR, 'sample-landscape.mp4'),
  noAudio: path.join(MEDIA_DIR, 'sample-noaudio.mp4'),
  image: path.join(MEDIA_DIR, 'not-a-video.png'),
  logo: path.join(MEDIA_DIR, 'logo.png'),
};

/** Generate small synthetic fixtures (test pattern + tone). Nothing binary is committed. */
export function generateFixtures(): void {
  if (!ffmpegAvailable()) return;
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const { ffmpeg } = resolveFfmpeg();
  const run = (args: string[]) =>
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  if (!fs.existsSync(SAMPLE.landscape)) {
    run([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100',
      '-t',
      '4',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      SAMPLE.landscape,
    ]);
  }
  if (!fs.existsSync(SAMPLE.noAudio)) {
    run([
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=720x1280:rate=24',
      '-t',
      '3.5',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      SAMPLE.noAudio,
    ]);
  }
  if (!fs.existsSync(SAMPLE.image)) {
    run(['-f', 'lavfi', '-i', 'color=c=red:size=64x64', '-frames:v', '1', SAMPLE.image]);
  }
  if (!fs.existsSync(SAMPLE.logo)) {
    run([
      // Semi-transparent yellow badge with a fully transparent border (real alpha channel).
      '-f',
      'lavfi',
      '-i',
      'color=c=yellow@0.9:size=180x60,format=rgba,pad=200:80:10:10:color=black@0.0',
      '-frames:v',
      '1',
      SAMPLE.logo,
    ]);
  }
}
