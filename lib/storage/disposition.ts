/**
 * A Content-Disposition value that makes the browser save the file under `filename`. The plain `filename`
 * is an ASCII fallback for old clients; `filename*` carries the real name, accents and all (RFC 6266).
 */
export function attachmentDisposition(filename: string): string {
    const fallback = filename.replace(/[^\x20-\x7e]|["\\%]/g, '_');
    const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
