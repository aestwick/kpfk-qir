import { NextRequest, NextResponse } from 'next/server'
import { getStationContext, stationErrorResponse, requireRole } from '@/lib/auth'
import { bumpCacheVersion } from '@/lib/api-cache'
import { logChatUsage } from '@/lib/usage'
import { chatText, isAiChatConfigured, UsageTally } from '@/lib/ai-chat'
import { DEFAULT_CHAT_MODEL } from '@/lib/openai-models'

export async function POST(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  try {
    const result = await getStationContext(request)
    if (result.error) return stationErrorResponse(result.error)
    const { supabase, stationId } = result.context

    // Calls the (paid) translation model and writes the transcript row —
    // editors and up only. Viewers still see an existing translation: it
    // comes back with the episode GET, no POST needed.
    const denied = requireRole(result.context, 'editor')
    if (denied) return stationErrorResponse(denied)

    const episodeId = parseInt(params.id)
    if (!isAiChatConfigured()) {
      return NextResponse.json({ error: 'No AI key configured' }, { status: 500 })
    }

    // Fetch transcript, scoped to this station via the episode_log join
    // (transcripts has no station_id of its own).
    const { data: transcript, error } = await supabase
      .from('transcripts')
      .select('*, episode_log!inner(station_id)')
      .eq('episode_id', episodeId)
      .eq('episode_log.station_id', stationId)
      .single()

    if (error || !transcript) {
      return NextResponse.json({ error: 'Transcript not found' }, { status: 404 })
    }

    // If already translated, return cached result
    if (transcript.english_transcript) {
      return NextResponse.json({
        english_transcript: transcript.english_transcript,
        english_vtt: transcript.english_vtt,
        cached: true,
      })
    }

    if (!transcript.transcript) {
      return NextResponse.json({ error: 'No transcript text to translate' }, { status: 400 })
    }

    // A translation runs about as long as the original, so allow a long answer.
    const usage = new UsageTally()
    const translate = (system: string, user: string) =>
      chatText({ model: DEFAULT_CHAT_MODEL, system, user, effort: 'low', maxOutputTokens: 60_000, usage })

    let englishTranscript: string
    let englishVtt: string | null = null
    try {
      // Translate the full transcript
      englishTranscript = await translate(
        'You are a professional translator. Translate the following text from Spanish to English. Preserve paragraph breaks. Output ONLY the translated text, nothing else.',
        transcript.transcript
      )

      // Translate VTT cues if available
      if (transcript.vtt) {
        // Extract cue texts from VTT, translate in batches, and rebuild
        const cueLines = extractVttCueTexts(transcript.vtt)

        if (cueLines.length > 0) {
          // Batch cue texts into chunks of ~100 to stay within context limits
          const batchSize = 100
          const translatedCues: string[] = []

          for (let i = 0; i < cueLines.length; i += batchSize) {
            const batch = cueLines.slice(i, i + batchSize)
            const numbered = batch.map((text, idx) => `[${i + idx}] ${text}`).join('\n')

            const translated = await translate(
              'Translate each numbered line from Spanish to English. Keep the [N] numbering prefix on each line. Output ONLY the translated numbered lines, nothing else.',
              numbered
            )
            // Parse out the numbered translations
            const lines = translated.split('\n').filter((l) => l.trim())
            for (const line of lines) {
              const match = line.match(/^\[(\d+)\]\s*(.*)/)
              if (match) {
                translatedCues[parseInt(match[1])] = match[2]
              }
            }
          }

          // Rebuild VTT with translated cue texts
          englishVtt = rebuildVttWithTranslations(transcript.vtt, translatedCues)
        }
      }
    } finally {
      // Paid for even if a later part failed.
      await logChatUsage('translate', stationId, episodeId, usage, { language: transcript.language ?? 'es' })
    }

    // Store translations
    await supabase
      .from('transcripts')
      .update({
        english_transcript: englishTranscript,
        english_vtt: englishVtt,
      })
      .eq('episode_id', episodeId)

    // The public API serves these translations (?lang=en) — orphan its cached
    // caption bodies so the fresh translation is visible immediately.
    void bumpCacheVersion(stationId, 'transcripts')
    void bumpCacheVersion(stationId, 'episodes')

    return NextResponse.json({
      english_transcript: englishTranscript,
      english_vtt: englishVtt,
      cached: false,
    })
  } catch (err) {
    console.error('POST /api/episodes/[id]/translate failed:', err)
    return NextResponse.json({ error: 'Translation failed' }, { status: 500 })
  }
}

/** Extract just the text content from each VTT cue */
function extractVttCueTexts(vtt: string): string[] {
  const texts: string[] = []
  const blocks = vtt.split(/\n\n+/)
  for (const block of blocks) {
    const lines = block.trim().split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('-->')) {
        const text = lines.slice(i + 1).join(' ').trim()
        if (text) texts.push(text)
      }
    }
  }
  return texts
}

/** Rebuild VTT, replacing cue texts with translations */
function rebuildVttWithTranslations(vtt: string, translations: string[]): string {
  const blocks = vtt.split(/\n\n+/)
  const result: string[] = []
  let cueIndex = 0

  for (const block of blocks) {
    const lines = block.trim().split('\n')
    let hasTimestamp = false

    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('-->')) {
        hasTimestamp = true
        // Rebuild this cue block with translated text
        const headerLines = lines.slice(0, i + 1)
        const translated = translations[cueIndex] ?? lines.slice(i + 1).join(' ').trim()
        result.push([...headerLines, translated].join('\n'))
        cueIndex++
        break
      }
    }

    if (!hasTimestamp) {
      result.push(block.trim()) // WEBVTT header or other non-cue blocks
    }
  }

  return result.join('\n\n') + '\n'
}
