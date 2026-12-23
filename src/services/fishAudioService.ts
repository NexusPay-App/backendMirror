import axios from 'axios';

const FISH_AUDIO_BASE = 'https://api.fish.audio';

function getFishApiKey(): string | undefined {
  return process.env.FISH_AUDIO_API_KEY || process.env.CALME_FISH_API_KEY;
}

export function fishAudioConfigured(): boolean {
  return Boolean(getFishApiKey());
}

export async function fishAudioTts(text: string): Promise<Buffer> {
  const apiKey = getFishApiKey();
  if (!apiKey) throw new Error('FISH_AUDIO_NOT_CONFIGURED');
  const model = process.env.FISH_AUDIO_TTS_MODEL || 's3-pro-free';
  const res = await axios.post(
    `${FISH_AUDIO_BASE}/v1/tts`,
    { text, format: 'mp3' },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        model,
      },
      responseType: 'arraybuffer',
      timeout: 60000,
    },
  );
  return Buffer.from(res.data);
}

export async function fishAudioStt(audio: Buffer, mimeType: string): Promise<string> {
  const apiKey = getFishApiKey();
  if (!apiKey) throw new Error('FISH_AUDIO_NOT_CONFIGURED');
  const model = process.env.FISH_AUDIO_STT_MODEL || 'transcribe-2-pro';
  const form = new FormData();
  const blob = new Blob([new Uint8Array(audio)], { type: mimeType || 'audio/webm' });
  form.append('audio', blob, 'audio.webm');
  form.append('ignore_timestamps', 'true');
  const res = await axios.post(`${FISH_AUDIO_BASE}/v1/asr`, form, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      model,
    },
    timeout: 120000,
  });
  const data = res.data;
  if (typeof data === 'string') return data;
  if (data && typeof data.text === 'string') return data.text;
  if (data && typeof data.transcript === 'string') return data.transcript;
  return '';
}