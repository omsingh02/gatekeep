/** How a file can be shown in the browser. Shared by the page that shows it and the API that hands out previews. */
export type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'office' | 'none';

const TEXT_TYPES = new Set(['application/json', 'application/javascript', 'application/xml', 'text/javascript']);
export const OFFICE_TYPE = /officedocument|msword|ms-excel|ms-powerpoint/;

export function previewKind(mimeType: string): PreviewKind {
    const mime = mimeType.toLowerCase();
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'audio';
    if (mime === 'application/pdf') return 'pdf';
    if (mime.startsWith('text/') || TEXT_TYPES.has(mime)) return 'text';
    if (OFFICE_TYPE.test(mime)) return 'office';
    return 'none';
}
