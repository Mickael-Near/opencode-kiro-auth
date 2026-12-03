import { describe, expect, test } from 'bun:test'
import { buildHistory } from '../infrastructure/transformers/history-builder.js'
import {
  convertDocumentsToKiroFormat,
  extractAllDocuments,
  sanitizeKiroDocumentName
} from '../plugin/document-handler.js'
import { transformToSdkRequest } from '../plugin/request.js'
import type { CodeWhispererMessage } from '../plugin/types'

const MODEL = 'claude-sonnet-4.6'
const PDF_BYTES = Buffer.from('%PDF-1.4\nsecret\n%%EOF\n')
const PDF_BASE64 = PDF_BYTES.toString('base64')

const auth: any = {
  access: 'access-token',
  refresh: 'refresh-token',
  expires: Date.now() + 60_000,
  authMethod: 'idc',
  region: 'us-east-1'
}

function pdfPart(filename = 'secret.pdf', base64 = PDF_BASE64): any {
  return {
    type: 'file',
    file: {
      filename,
      file_data: `data:application/pdf;base64,${base64}`
    }
  }
}

describe('extractAllDocuments', () => {
  test('extracts an OpenAI PDF file part', () => {
    const documents = extractAllDocuments([pdfPart()])

    expect(documents).toHaveLength(1)
    expect(documents[0]?.filename).toBe('secret.pdf')
    expect(documents[0]?.mediaType).toBe('application/pdf')
    expect(documents[0]?.data).toBe(PDF_BASE64)
  })

  test('ignores text and image parts', () => {
    const documents = extractAllDocuments([
      { type: 'text', text: 'hello' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    ])

    expect(documents).toEqual([])
  })

  test('accepts an Anthropic-shaped base64 document', () => {
    const documents = extractAllDocuments([
      {
        type: 'document',
        title: 'report',
        source: { type: 'base64', media_type: 'application/pdf', data: PDF_BASE64 }
      }
    ])

    expect(documents).toHaveLength(1)
    expect(documents[0]?.filename).toBe('report')
  })

  test('skips a file part without a data URL', () => {
    expect(
      extractAllDocuments([{ type: 'file', file: { filename: 'x.pdf', file_data: 'https://x' } }])
    ).toEqual([])
  })
})

describe('sanitizeKiroDocumentName', () => {
  test('drops the extension and replaces rejected characters', () => {
    expect(sanitizeKiroDocumentName('secret.pdf')).toBe('secret')
    expect(sanitizeKiroDocumentName('v1.2 report (final).pdf')).toBe('v1_2 report (final)')
    expect(sanitizeKiroDocumentName('../../etc/passwd')).toBe('______etc_passwd')
  })

  test('collapses whitespace and falls back to a name', () => {
    expect(sanitizeKiroDocumentName('  my   report  ')).toBe('my report')
    expect(sanitizeKiroDocumentName('   ')).toBe('document')
  })

  test('caps the name at 200 characters', () => {
    expect(sanitizeKiroDocumentName(`${'a'.repeat(250)}.pdf`)).toHaveLength(200)
  })
})

describe('convertDocumentsToKiroFormat', () => {
  test('maps the media type to a Kiro format and keeps bytes', () => {
    const [document] = extractAllDocuments([pdfPart()])
    const result = convertDocumentsToKiroFormat([document!])

    expect(result.omitted).toBe(0)
    expect(result.documents).toHaveLength(1)
    expect(result.documents[0]?.name).toBe('secret')
    expect(result.documents[0]?.format).toBe('pdf')
    expect(Array.from(result.documents[0]!.source.bytes)).toEqual(Array.from(PDF_BYTES))
  })

  test('omits unsupported media types', () => {
    const result = convertDocumentsToKiroFormat([
      { filename: 'archive.zip', mediaType: 'application/zip', data: 'AAAA' }
    ])

    expect(result.documents).toEqual([])
    expect(result.omitted).toBe(1)
  })

  test('caps the document count', () => {
    const documents = Array.from({ length: 7 }, (_, index) =>
      extractAllDocuments([pdfPart(`report-${index}.pdf`)])
    ).flat()
    const result = convertDocumentsToKiroFormat(documents)

    expect(result.documents).toHaveLength(5)
    expect(result.omitted).toBe(2)
  })
})

describe('request wiring', () => {
  test('attaches current-message documents to the SDK request', () => {
    const prepared: any = transformToSdkRequest(
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'read it' }, pdfPart()] }] },
      MODEL,
      auth
    )

    const documents = prepared.conversationState.currentMessage.userInputMessage.documents
    expect(documents).toHaveLength(1)
    expect(documents[0].format).toBe('pdf')
    expect(prepared.conversationState.currentMessage.userInputMessage.content).not.toContain(
      'omitted'
    )
  })

  test('notes documents omitted by the Kiro limit', () => {
    const parts = Array.from({ length: 7 }, (_, index) => pdfPart(`report-${index}.pdf`))
    const prepared: any = transformToSdkRequest(
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'read them' }, ...parts] }] },
      MODEL,
      auth
    )

    expect(prepared.conversationState.currentMessage.userInputMessage.documents).toHaveLength(5)
    expect(prepared.conversationState.currentMessage.userInputMessage.content).toContain(
      '[2 document(s) omitted due to API limits]'
    )
  })
})

describe('history document window', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'first' }, pdfPart('first.pdf')] },
    { role: 'assistant', content: 'ok 1' },
    { role: 'user', content: [{ type: 'text', text: 'second' }, pdfPart('second.pdf')] },
    { role: 'assistant', content: 'ok 2' },
    { role: 'user', content: [{ type: 'text', text: 'current' }, pdfPart('current.pdf')] }
  ]

  const historyUsers = (history: CodeWhispererMessage[]) =>
    history.flatMap((entry) => (entry.userInputMessage ? [entry.userInputMessage] : []))

  test('keeps every document by default', () => {
    const users = historyUsers(buildHistory(messages, MODEL))

    expect(users[0]?.documents).toHaveLength(1)
    expect(users[1]?.documents).toHaveLength(1)
  })

  test('keeps documents only for the configured recent turns', () => {
    const currentOnly = historyUsers(buildHistory(messages, MODEL, 0, 1))

    expect(currentOnly[0]?.documents).toBeUndefined()
    expect(currentOnly[1]?.documents).toBeUndefined()
    expect(currentOnly[0]?.content).toContain('[1 document(s) omitted from history]')

    const currentAndPrevious = historyUsers(buildHistory(messages, MODEL, 0, 2))
    expect(currentAndPrevious[0]?.documents).toBeUndefined()
    expect(currentAndPrevious[1]?.documents).toHaveLength(1)
  })

  test('is wired through transformToSdkRequest', () => {
    const prepared: any = transformToSdkRequest(
      { messages },
      MODEL,
      auth,
      { kind: 'default' },
      undefined,
      undefined,
      0,
      2
    )

    const users = historyUsers(prepared.conversationState.history ?? [])
    expect(users[0]?.documents).toBeUndefined()
    expect(users[1]?.documents).toHaveLength(1)
  })
})
