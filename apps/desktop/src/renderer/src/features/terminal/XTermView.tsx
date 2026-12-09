import { useEffect, useRef } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { rpc } from '../../lib/rpc';
import { onTerminalData } from '../../store/app';

function themeFromCss(): Record<string, string> {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return {
    background: v('--bg-sunken') || '#080b10',
    foreground: v('--fg') || '#e6edf3',
    cursor: v('--accent') || '#3ddc97',
    selectionBackground: '#3ddc9744',
  };
}

/** Renders an engine-side ConPTY terminal. Output streams straight into xterm (not through React state). */
export function XTermView({ terminalId, readOnly }: { terminalId: string; readOnly?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!host.current) return;
    const term = new Terminal({
      fontFamily: "'JetBrains Mono Variable', 'Cascadia Code', Consolas, monospace",
      fontSize: 12.5,
      cursorBlink: true,
      convertEol: false,
      scrollback: 5000,
      allowProposedApi: false,
      theme: themeFromCss(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    let disposed = false;
    void rpc('terminals.buffer', { terminalId }).then(({ data }) => {
      if (!disposed && data) term.write(data);
    });
    const off = onTerminalData(terminalId, (data) => term.write(data));
    const input = readOnly ? undefined : term.onData((data) => void rpc('terminals.write', { terminalId, data }).catch(() => undefined));
    const resize = () => {
      try {
        fit.fit();
        void rpc('terminals.resize', { terminalId, cols: Math.max(10, term.cols), rows: Math.max(2, term.rows) }).catch(() => undefined);
      } catch {
        /* element hidden */
      }
    };
    const ro = new ResizeObserver(() => resize());
    ro.observe(host.current);
    setTimeout(resize, 30);
    return () => {
      disposed = true;
      ro.disconnect();
      off();
      input?.dispose();
      term.dispose();
    };
  }, [terminalId, readOnly]);
  return <div ref={host} className="h-full w-full bg-bg-sunken" />;
}
