import { NextRequest, NextResponse } from 'next/server';
import { fetchEmailAttachment } from '@/lib/gmail';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const SAFE_INLINE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
]);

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
    const safeFilename = filename.replace(/["\\\r\n\x00-\x1f\x7f]/g, '_');

    const normalizedMime = rawMimeType.split(';')[0].trim().toLowerCase();
    const isSafeInline = SAFE_INLINE_MIME_TYPES.has(normalizedMime);
    const contentType = isSafeInline ? normalizedMime : 'application/octet-stream';
    const disposition = isSafeInline ? 'inline' : 'attachment';

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Disposition': `${disposition}; filename="${safeFilename}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
