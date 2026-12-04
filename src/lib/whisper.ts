import Groq from 'groq-sdk';
import { toFile } from 'groq-sdk/uploads';

/**
 * Transcrição de áudio instantânea com whisper-large-v3 na Groq API
 */
export async function transcribeAudioWithWhisper(audioBuffer: Buffer, filename = 'voice_note.ogg'): Promise<string> {
  const apiKey = (process.env.GROQ_API_KEY || '').trim();
  if (!apiKey) {
    console.warn('GROQ_API_KEY não configurada. Transcrição de áudio não disponível.');
    return '';
  }

  try {
    const groq = new Groq({ apiKey });

    // Converte Buffer para formato aceito pelo SDK da Groq
    const file = await toFile(audioBuffer, filename, { type: 'audio/ogg' });

    const transcription = await groq.audio.transcriptions.create({
      file,
      model: 'whisper-large-v3',
      language: 'pt',
      temperature: 0.1,
      response_format: 'text',
    });

    const result = transcription as unknown as string | { text?: string };
    if (typeof result === 'string') {
      return result.trim();
    }
    return result?.text?.trim() || '';
  } catch (error: any) {
    console.error('Erro ao transcrever áudio com Groq Whisper:', error);
    return '';
  }
}
