// A QR code drawn in the page, and the two ways it is handed over: on a screen and on paper.
import { useEffect, useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Share2 } from 'lucide-react';
import qrcode from 'qrcode-generator';
import { Dialog, toast } from './ui';

export function Qr({ text, label }: { text: string; label: string }) {
  const { n, path } = useMemo(() => {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    const size = q.getModuleCount();
    let d = '';
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (q.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
    return { n: size + 8, path: d };
  }, [text]);
  return <svg className="qr" viewBox={`0 0 ${n} ${n}`} role="img" aria-label={label} aria-hidden={label ? undefined : true} shapeRendering="crispEdges"><path fill="#fff" d={`M0 0h${n}v${n}H0z`} /><path fill="#000" d={path} /></svg>;
}

// What a guest's phone opens. The code comes after the # so that it stays out of server logs.
export const guestLink = (code: string) => `${location.origin}/order.html#${code}`;
// A place in this app, for labels that only staff scan.
export const staffLink = (path: string) => `${location.origin}/#/${path}`;

export function CodeDialog({ title, link, onClose, children }: { title: string; link: string; onClose: () => void; children: ReactNode }) {
  const copy = async () => { try { await navigator.clipboard.writeText(link); toast('Link copied'); } catch { toast('Could not copy. Select the link and copy it yourself.', true); } };
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="form-body code-card">
        <Qr text={link} label={`Code for ${title}`} />
        <div>{children}</div>
        <input readOnly aria-label="Link" value={link} onFocus={e => e.target.select()} />
      </div>
      <footer>
        {'share' in navigator && <button className="ghost" onClick={() => void navigator.share({ title, url: link }).catch(() => { /* they closed the sheet */ })}><Share2 aria-hidden /> Send</button>}
        <button className="ghost" onClick={() => void copy()}><Copy aria-hidden /> Copy link</button>
      </footer>
    </Dialog>
  );
}

// Prints a sheet of codes, one `article` each, and goes away when the print window closes.
export function PrintSheet({ onDone, children }: { onDone: () => void; children: ReactNode }) {
  useEffect(() => {
    window.addEventListener('afterprint', onDone, { once: true });
    window.print();
    return () => window.removeEventListener('afterprint', onDone);
  }, []);
  return createPortal(<div className="qr-sheet">{children}</div>, document.body);
}
