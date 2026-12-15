import { NextRequest, NextResponse } from 'next/server';
import { fetchEmailAttachment, GmailAccountNotConnectedError } from '@/lib/gmail';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const SAFE_INLINE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
]);

function buildContentDisposition(disposition: 'inline' | 'attachment', filename: string): string {
  const sanitized = filename.replace(/[\x00-\x1f\x7f]/g, '_');
  const asciiFallback = sanitized.replace(/["\\]|[^\x20-\x7e]/gu, '_');
  const encodedFilename = encodeURIComponent(sanitized).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedFilename}`;
}

export async function GET(req: NextRequest) {
  try {
    const messageId = req.nextUrl.searchParams.get('messageId');
    const attachmentId = req.nextUrl.searchParams.get('attachmentId');
    const account = req.nextUrl.searchParams.get('account') || undefined;
    const filename = req.nextUrl.searchParams.get('filename') || 'attachment';
    const rawMimeType = req.nextUrl.searchParams.get('mimeType') || '';

    if (!messageId || !attachmentId) {
      return NextResponse.json({ error: 'Missing messageId or attachmentId' }, { status: 400 });
    }

    const buffer = await fetchEmailAttachment(messageId, attachmentId, account);

    const normalizedMime = rawMimeType.split(';')[0].trim().toLowerCase();
    const isSafeInline = SAFE_INLINE_MIME_TYPES.has(normalizedMime);
    const contentType = isSafeInline ? normalizedMime : 'application/octet-stream';
    const disposition = isSafeInline ? 'inline' : 'attachment';

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Disposition': buildContentDisposition(disposition, filename),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  } catch (err: any) {
    const status = err instanceof GmailAccountNotConnectedError ? 404 : 500;
    return NextResponse.json({ error: err.message }, { status });
  }
}
