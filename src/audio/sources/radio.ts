export interface Station { url: string; name: string }

export function stationUrl(value: string, base?: string): string {
  let url: URL;
  try { url = new URL(value.trim(), base); }
  catch { throw new Error('Enter a full HTTP or HTTPS stream URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP or HTTPS stream URL without embedded credentials.');
  }
  return url.href;
}

export function parsePlaylist(text: string, base?: string): Station[] {
  if (/^#[ \t]*EXT-X-/im.test(text)) throw new Error('HLS playlists need a direct audio stream URL instead.');
  const result: Station[] = [];
  const titles = new Map<string, string>();
  const lines = text.split(/\r?\n/).map(s => s.trim());
  for (const line of lines) {
    const title = /^Title(\d+)=(.*)/i.exec(line);
    if (title) titles.set(title[1], title[2].trim());
  }
  let label = '';
  for (const line of lines) {
    // Some broadcasters and Webradiostreams.nl put a space after the comment marker.
    if (/^#\s*EXTINF:[^,]*,/i.test(line)) label = line.slice(line.indexOf(',') + 1).trim();
    if (!line || /^[#;\[]/.test(line)) continue;
    const file = /^File(\d+)=(.*)/i.exec(line);
    if (!file && /^\w+=/.test(line)) continue;
    try {
      const url = stationUrl(file ? file[2] : line, base);
      const name = (file ? titles.get(file[1]) : label) || new URL(url).hostname;
      result.push({ url, name });
    } catch { /* Skip local paths and unsupported schemes. */ }
    label = '';
  }
  if (!result.length) throw new Error('No HTTP or HTTPS stations found in this playlist.');
  return result;
}

const MAX_BYTES = 1024 * 1024;

export async function readStations(input: File | string, signal: AbortSignal): Promise<Station[]> {
  if (typeof input !== 'string') {
    if (input.size > MAX_BYTES) throw new Error('Choose a playlist smaller than 1 MB.');
    return parsePlaylist(await input.text());
  }
  const url = stationUrl(input);
  const { pathname, hostname } = new URL(url);
  if (!/\.(m3u8?|pls)$/i.test(pathname)) return [{ url, name: hostname }];
  const res = await fetch(url, { signal, credentials: 'omit' });
  if (!res.ok || !res.body) throw new Error('Could not open this playlist. Try a direct stream URL.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0, text = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error('This URL does not look like a playlist smaller than 1 MB.');
    }
    text += decoder.decode(value, { stream: true });
  }
  return parsePlaylist(text + decoder.decode(), res.url);
}
