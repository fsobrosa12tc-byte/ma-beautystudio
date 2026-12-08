const GROQ_TRANSCRIPTION_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GEMINI_AUDIO_MODELS = ['gemini-3.8-flash', 'gemini-2.5-flash'] as const;

async function transcribeWithGroqWhisper(audioBuffer: Buffer, filename: string): Promise<string> {
  const groqApiKey = (process.env.GROQ_API_KEY || '').trim();
  if (!groqApiKey) return '';

  try {
    const formData = new FormData();
    const blob = new Blob([new Uint8Array(audioBuffer)], { type: 'audio/ogg' });
    formData.append('file', blob, filename);
    formData.append('model', 'whisper-large-v3-turbo');
    formData.append('language', 'pt');
    formData.append('temperature', '0');
    formData.append('response_format', 'json');

    const res = await fetch(GROQ_TRANSCRIPTION_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqApiKey}`,
      },
      body: formData,
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.error('[DOROTHY AUDIO GROQ ERROR]', `HTTP ${res.status}: ${errBody}`);
      return '';
    }

    const json = (await res.json()) as { text?: string };
    return (json?.text || '').trim();
  } catch (error) {
    console.error('[DOROTHY AUDIO GROQ ERROR]', error);
    return '';
  }
}

async function transcribeWithGemini(audioBuffer: Buffer): Promise<string> {
  const geminiApiKey = (process.env.GOOGLE_GENERATIVE_AI_API_KEY || '').trim();
  if (!geminiApiKey) return '';

  const base64Audio = audioBuffer.toString('base64');

  for (const modelId of GEMINI_AUDIO_MODELS) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(geminiApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  {
                    text: 'Transcreva fielmente este áudio em português do Brasil. Retorne apenas a transcrição exata do que foi falado, sem comentários.',
                  },
                  {
                    inlineData: {
                      mimeType: 'audio/ogg',
                      data: base64Audio,
                    },
                  },
                ],
              },
            ],
            generationConfig: {
              temperature: 0,
            },
          }),
          signal: AbortSignal.timeout(15_000),
        }
      );

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.error('[DOROTHY AUDIO GEMINI ERROR]', `${modelId} HTTP ${res.status}: ${errBody}`);
        continue;
      }

      const json = (await res.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{ text?: string }>;
          };
        }>;
      };

      const text = (json.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || '')
        .join(' ')
        .trim();

      if (text) return text;
    } catch (error) {
      console.error('[DOROTHY AUDIO GEMINI ERROR]', modelId, error);
    }
  }

  return '';
}

/**
 * Transcrição de áudio multimodal:
 * 1) Groq Whisper (whisper-large-v3-turbo, pt, audio.ogg)
 * 2) Fallback automático para Google Gemini (inlineData audio/ogg)
 */
export async function transcribeAudioWithWhisper(audioBuffer: Buffer, filename = 'audio.ogg'): Promise<string> {
  const groqText = await transcribeWithGroqWhisper(audioBuffer, filename);
  if (groqText) return groqText;

  const geminiText = await transcribeWithGemini(audioBuffer);
  if (geminiText) return geminiText;

  return '';
}
