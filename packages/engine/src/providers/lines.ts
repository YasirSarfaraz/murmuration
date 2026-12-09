import type { Readable } from 'node:stream';

/**
 * Split a byte stream into UTF-8 lines. Lines longer than `maxLineBytes` are dropped (with a callback) so a runaway
 * provider cannot exhaust memory.
 */
export function readLines(
  stream: Readable,
  onLine: (line: string) => void,
  options: { maxLineBytes?: number; onOversize?: (bytes: number) => void } = {},
): () => void {
  const max = options.maxLineBytes ?? 32 * 1024 * 1024;
  let buffer = '';
  let dropping = false;
  stream.setEncoding('utf8');
  const onData = (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (dropping) {
        dropping = false;
        continue;
      }
      if (line.length > 0) onLine(line);
    }
    if (buffer.length > max) {
      options.onOversize?.(buffer.length);
      buffer = '';
      dropping = true;
    }
  };
  const onEnd = () => {
    if (buffer.length > 0 && !dropping) onLine(buffer.replace(/\r$/, ''));
    buffer = '';
  };
  stream.on('data', onData);
  stream.on('end', onEnd);
  return () => {
    stream.off('data', onData);
    stream.off('end', onEnd);
  };
}

export function tryParseJson(line: string): unknown {
  if (!line || (line[0] !== '{' && line[0] !== '[')) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
