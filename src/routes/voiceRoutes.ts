import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate } from '../middleware/auth';
import { fishAudioConfigured, fishAudioTts, fishAudioStt } from '../services/fishAudioService';

const router = Router();

router.get('/status', (_req, res) => {
  res.json({ success: true, data: { configured: fishAudioConfigured() } });
});

router.use(authenticate);

router.post('/tts', rateLimit({ windowMs: 60_000, limit: 30, keyGenerator: (req: any) => String(req.user?._id || 'anon') }), async (req, res) => {
  if (!fishAudioConfigured()) {
    return void res.status(503).json({ success: false, error: { code: 'FISH_AUDIO_NOT_CONFIGURED', message: 'Fish Audio is not configured on this server.' } });
  }
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 5000) {
    return void res.status(400).json({ success: false, error: { code: 'INVALID_TEXT', message: 'Provide text up to 5000 characters.' } });
  }
  try {
    const audio = await fishAudioTts(text);
    res.set('Content-Type', 'audio/mpeg');
    res.set('Cache-Control', 'no-store');
    res.send(audio);
  } catch (error) {
    console.error('[voice:tts]', error instanceof Error ? error.message : error);
    res.status(502).json({ success: false, error: { code: 'TTS_FAILED', message: 'Text-to-speech failed.' } });
  }
});

router.post('/stt', rateLimit({ windowMs: 60_000, limit: 20, keyGenerator: (req: any) => String(req.user?._id || 'anon') }), async (req, res) => {
  if (!fishAudioConfigured()) {
    return void res.status(503).json({ success: false, error: { code: 'FISH_AUDIO_NOT_CONFIGURED', message: 'Fish Audio is not configured on this server.' } });
  }
  const audioB64 = typeof req.body?.audio === 'string' ? req.body.audio : '';
  if (!audioB64) {
    return void res.status(400).json({ success: false, error: { code: 'INVALID_AUDIO', message: 'Provide base64 audio.' } });
  }
  const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'audio/webm';
  try {
    const buf = Buffer.from(audioB64, 'base64');
    const text = await fishAudioStt(buf, mimeType);
    res.json({ success: true, data: { text } });
  } catch (error) {
    console.error('[voice:stt]', error instanceof Error ? error.message : error);
    res.status(502).json({ success: false, error: { code: 'STT_FAILED', message: 'Speech-to-text failed.' } });
  }
});

export default router;