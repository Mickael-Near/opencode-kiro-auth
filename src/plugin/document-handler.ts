import { base64ToUint8Array } from './image-handler.js'
import type { KiroDocument } from './types'

interface UnifiedDocument {
  filename: string
  mediaType: string
  data: string
}

/** Kiro accepts at most a handful of documents per message. */
const MAX_KIRO_DOCUMENTS = 5

/** Kiro rejects names longer than 200 characters. */
const MAX_KIRO_DOCUMENT_NAME_LENGTH = 200

/** Media types Kiro can read, mapped to the format it expects in `documents`. */
const KIRO_DOCUMENT_FORMATS: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/csv': 'csv',
  'text/html': 'html',
  'text/markdown': 'md',
  'text/plain': 'txt'
}

interface DocumentConversionResult {
  documents: KiroDocument[]
  omitted: number
}

/** Split a `data:<media-type>;base64,<payload>` URL into its parts. */
function parseDataUrl(value: string): { mediaType: string; data: string } | null {
  if (!value.startsWith('data:')) return null

  const comma = value.indexOf(',')
  if (comma === -1) return null

  const header = value.slice('data:'.length, comma)
  const data = value.slice(comma + 1)
  if (!header || !data) return null

  return { mediaType: header.split(';')[0] || '', data }
}

/**
 * Pull documents out of an OpenAI-compatible message. The openai-compatible
 * provider turns PDF attachments into `type: "file"` parts with a data URL;
 * Anthropic-shaped `document` parts are accepted too for direct callers.
 */
export function extractAllDocuments(content: any): UnifiedDocument[] {
  if (!Array.isArray(content)) return []

  const documents: UnifiedDocument[] = []
  for (const item of content) {
    if (item?.type === 'file' && item.file) {
      const fileData = typeof item.file.file_data === 'string' ? item.file.file_data : undefined
      const parsed = fileData ? parseDataUrl(fileData) : null
      if (!parsed) continue

      documents.push({
        filename: typeof item.file.filename === 'string' ? item.file.filename : 'document',
        mediaType: parsed.mediaType,
        data: parsed.data
      })
    } else if (item?.type === 'document' && item.source?.type === 'base64') {
      documents.push({
        filename: typeof item.title === 'string' ? item.title : 'document',
        mediaType: item.source.media_type || 'application/octet-stream',
        data: item.source.data
      })
    }
  }

  return documents
}

/**
 * Kiro document names allow letters, digits, spaces, hyphens, underscores,
 * parentheses and square brackets, with no consecutive spaces. The extension is
 * carried separately in `format`, and dots are rejected in the name.
 */
export function sanitizeKiroDocumentName(name: string): string {
  let base = name.trim()

  const lastDot = base.lastIndexOf('.')
  if (lastDot > 0 && lastDot > base.lastIndexOf('/')) {
    base = base.slice(0, lastDot)
  }

  base = base.replace(/[^A-Za-z0-9 _\-()\[\]]/g, '_')
  base = base.replace(/\s+/g, ' ').trim()
  base = base.slice(0, MAX_KIRO_DOCUMENT_NAME_LENGTH).trim()

  return base || 'document'
}

export function convertDocumentsToKiroFormat(
  documents: UnifiedDocument[]
): DocumentConversionResult {
  const selected: UnifiedDocument[] = []

  for (const document of documents) {
    if (selected.length >= MAX_KIRO_DOCUMENTS) break
    if (!KIRO_DOCUMENT_FORMATS[document.mediaType]) continue
    selected.push(document)
  }

  return {
    documents: selected.map((document) => ({
      name: sanitizeKiroDocumentName(document.filename),
      format: KIRO_DOCUMENT_FORMATS[document.mediaType]!,
      source: { bytes: base64ToUint8Array(document.data) }
    })),
    omitted: documents.length - selected.length
  }
}
