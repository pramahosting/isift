/* Sign & Edit PDF, "On this device": the same four requests the server answers (inspect, apply, certificate, certify),
   answered here in the browser. The file, the certificate and its password are never sent anywhere.
   Only a page count and a random reference go to the server, so plan limits and usage still apply. */
import './bufferShim';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PDFDocument, PDFName, PDFArray, PDFRef, StandardFonts, rgb, pushGraphicsState, popGraphicsState, setCharacterSpacing, decodePDFRawStream } from 'pdf-lib';
import { pdflibAddPlaceholder } from '@signpdf/placeholder-pdf-lib';
import { P12Signer } from '@signpdf/signer-p12';
import signpdf from '@signpdf/signpdf';
import forge from 'node-forge';
import { Buffer } from 'buffer';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const MAX_PAGES = 30, SCALE = 1.4;
const isSigned = (bytes: Uint8Array) => /\/ByteRange\s*\[/.test(Buffer.from(bytes).toString('latin1'));
const fromB64 = (s: string) => new Uint8Array(Buffer.from(String(s || '').split(',').pop()!, 'base64'));
const toB64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

// ---- content stream reader: returns [{op, args, start, end}] with byte offsets ----
function parseOps(s: string) {
  const ops = []; let i = 0, args = [], start = -1, depth = 0;
  const ws = /[\x00\t\n\f\r ]/, delim = /[\x00\t\n\f\r ()<>\[\]{}\/%]/;
  const word = () => { let j = i + 1; while (j < s.length && !delim.test(s[j])) j++; const w = s.slice(i, j); i = j; return w; };
  while (i < s.length) {
    const c = s[i];
    if (ws.test(c)) { i++; continue; }
    if (c === '%') { while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++; continue; }
    if (start < 0) start = i;
    if (c === '(') { let d = 0; do { if (s[i] === '\\') i++; else if (s[i] === '(') d++; else if (s[i] === ')') d--; i++; } while (i < s.length && d); args.push('(str)'); }
    else if (c === '<' && s[i + 1] === '<') { i += 2; depth++; }
    else if (c === '>' && s[i + 1] === '>') { i += 2; depth--; }
    else if (c === '<') { i = s.indexOf('>', i) + 1 || s.length; args.push('<hex>'); }
    else if (c === '[') { i++; depth++; }
    else if (c === ']') { i++; depth--; }
    else if (c === '{' || c === '}' || c === ')' || c === '>') i++;
    else {
      const w = word();
      if (depth > 0 || c === '/' || /^[+\-.\d]/.test(w) || w === 'true' || w === 'false' || w === 'null') { args.push(w); continue; }
      if (w === 'ID') { const m = /[\x00\t\n\f\r ]EI(?=[\x00\t\n\f\r ]|$)/.exec(s.slice(i)); i = m ? i + m.index + 3 : s.length; }
      ops.push({ op: w, args, start, end: i }); args = []; start = -1;
    }
  }
  return ops;
}
const mul = (m, n) => [m[0]*n[0]+m[1]*n[2], m[0]*n[1]+m[1]*n[3], m[2]*n[0]+m[3]*n[2], m[2]*n[1]+m[3]*n[3], m[4]*n[0]+m[5]*n[2]+n[4], m[4]*n[1]+m[5]*n[3]+n[5]];

// Removes text-drawing instructions that start inside any box (PDF user space). Same method as docedit.py _strip_text.
function stripText(src: string, boxes: number[][], hits: Set<number>) {
  const I = [1,0,0,1,0,0]; let ctm = I, tm = I, tlm = I, lead = 0, prevDel = false; const stack = [], cuts = [];
  const inside = () => { const m = mul(tm, ctm); let hit = false; boxes.forEach((r, k) => { if (m[4] >= r[0]-2 && m[4] <= r[2]+2 && m[5] >= r[1]-1 && m[5] <= r[3]+1) { hits.add(k); hit = true; } }); return hit; };
  const move = (x, y) => { tlm = mul([1,0,0,1,x,y], tlm); tm = tlm; prevDel = false; };
  for (const { op, args, start, end } of parseOps(src)) {
    const n = args.map(Number);
    if (op === 'q') stack.push(ctm);
    else if (op === 'Q') ctm = stack.pop() || I;
    else if (op === 'cm') ctm = mul(n, ctm);
    else if (op === 'BT') { tm = tlm = I; prevDel = false; }
    else if (op === 'Tm') { tm = tlm = n; prevDel = false; }
    else if (op === 'Td') move(n[0], n[1]);
    else if (op === 'TD') { lead = -n[1]; move(n[0], n[1]); }
    else if (op === 'TL') lead = n[0];
    else if (op === 'T*') move(0, -lead);
    else if (op === 'Tj' || op === 'TJ') { prevDel = prevDel || inside(); if (prevDel) cuts.push([start, end, '']); }
    else if (op === "'" || op === '"') { move(0, -lead); if (inside()) { prevDel = true; cuts.push([start, end, 'T*']); } }
  }
  let out = '', at = 0; for (const [a, b, rep] of cuts) { out += src.slice(at, a) + rep; at = b; }
  return out + src.slice(at);
}

function removeText(doc: any, page: any, boxes: number[][]) {
  const ctx = doc.context, raw = page.node.get(PDFName.of('Contents'));
  if (!raw) return new Set();
  const obj = ctx.lookup(raw);
  const refs = obj instanceof PDFArray ? obj.asArray() : [raw];
  const src = refs.map((r) => Buffer.from(decodePDFRawStream(ctx.lookup(r)).decode()).toString('latin1')).join('\n');
  const hits = new Set(), out = stripText(src, boxes, hits);
  if (!hits.size) return hits;
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(Buffer.from(out, 'latin1'))));
  // The old streams must be deleted, or the "removed" words stay inside the saved file.
  for (const r of [raw, ...refs]) if (r instanceof PDFRef) ctx.delete(r);
  return hits;
}

// ---------- reading ----------
const openJs = (bytes: Uint8Array) => pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false, useSystemFonts: true }).promise
  .catch((e: any) => { throw new Error(e?.name === 'PasswordException' ? 'This PDF is password protected. Remove the password first.' : 'This PDF could not be opened. It may be damaged.'); });

/* Lines of text in the shape the editor expects: positions in points from the top-left of the page. */
async function linesOf(page: any) {
  const [x0, , , y1] = page.view, tc = await page.getTextContent();
  const runs = tc.items.filter((i: any) => i.str?.trim() && Math.abs(i.transform[1]) < 0.01).map((i: any) => ({
    str: i.str, x: i.transform[4] - x0, base: y1 - i.transform[5], w: i.width, size: Math.abs(i.transform[3]) || i.height || 11, font: i.fontName }))
    .sort((a: any, b: any) => a.base - b.base || a.x - b.x);
  const lines: any[] = [];
  for (const r of runs) {
    const l = lines[lines.length - 1];
    if (l && Math.abs(l.base - r.base) < 1 && Math.abs(l.size - r.size) < 1 && r.x - l.end < r.size) {
      l.str += (r.x - l.end > r.size * 0.2 && !/\s$/.test(l.str) ? ' ' : '') + r.str; l.end = r.x + r.w;
    } else lines.push({ ...r, end: r.x + r.w });
  }
  return lines.map((l) => {
    let real = ''; try { real = page.commonObjs.get(l.font)?.name || ''; } catch { /* font not loaded: use the family only */ }
    const family = String(tc.styles[l.font]?.fontFamily || ''), low = (real + ' ' + family).toLowerCase();
    return { bbox: [l.x, l.base - l.size * 0.79, l.end, l.base + l.size * 0.21], text: l.str.trim(), size: Math.round(l.size * 10) / 10, words: [], base: l.base, track: 0,
      fam: /courier|mono/.test(low) ? 'Courier' : /times|georgia|garamond|cambria/.test(low) || family === 'serif' ? 'Times' : 'Helvetica',
      bold: /bold|black|heavy|demi/.test(low), italic: /italic|oblique/.test(low) };
  });
}

async function draw(page: any, scale: number) {
  const vp = page.getViewport({ scale }), cv = document.createElement('canvas');
  cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
  await page.render({ canvasContext: cv.getContext('2d', { willReadFrequently: true })!, viewport: vp }).promise;
  return cv;
}

async function inspect(bytes: Uint8Array) {
  const doc = await openJs(bytes);
  try {
    if (doc.numPages > MAX_PAGES) throw new Error(`This PDF has ${doc.numPages} pages. Up to ${MAX_PAGES} pages can be edited at once.`);
    const pages: any[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      if (page.rotate % 360) throw new Error('This PDF has turned pages, which cannot be edited on this device yet. Choose "Upload to iSift" for this file.');
      const cv = await draw(page, SCALE), [x0, y0, x1, y1] = page.view;
      pages.push({ w: x1 - x0, h: y1 - y0, scale: SCALE, image: cv.toDataURL('image/jpeg', 0.72), lines: await linesOf(page), images: [] });
    }
    const signatures = isSigned(bytes) ? [{ unverified: true, intact: false }] : [];
    return { kind: 'pdf', pages, signatures };
  } finally { await doc.destroy(); }
}

// ---------- changing ----------
const colour = (h: any, d = '#111827') => { const s = /^#[0-9a-f]{6}$/i.test(h) ? h : d; return rgb(...([1, 3, 5].map((k) => parseInt(s.slice(k, k + 2), 16) / 255) as [number, number, number])); };
const load = (bytes: Uint8Array) => PDFDocument.load(bytes, { updateMetadata: false })
  .catch((e: any) => { throw new Error(/encrypt/i.test(e?.message) ? 'This PDF is password protected. Remove the password first.' : 'This PDF could not be opened. It may be damaged.'); });
const clamp = (v: any, lo: number, hi: number, d: number) => Math.max(lo, Math.min(hi, Number.isFinite(+v) && v !== null && v !== '' ? +v : d));
const fontFor = (o: any) => {
  const b = !!o.bold, i = !!o.italic;
  if (o.fam === 'Times') return b && i ? StandardFonts.TimesRomanBoldItalic : b ? StandardFonts.TimesRomanBold : i ? StandardFonts.TimesRomanItalic : StandardFonts.TimesRoman;
  const k = o.fam === 'Courier' ? 'Courier' : 'Helvetica';
  return (StandardFonts as any)[k + (b && i ? 'BoldOblique' : b ? 'Bold' : i ? 'Oblique' : '')];
};

/* Looks at the page before and after the words were taken out: if the letters still show (they are part of a picture), the area must be covered. */
const ink = (cv: HTMLCanvasElement, r: number[], k: number) => {
  const d = cv.getContext('2d')!.getImageData(r[0] * k, r[1] * k, Math.max(1, (r[2] - r[0]) * k), Math.max(1, (r[3] - r[1]) * k)).data;
  let n = 0; for (let i = 0; i < d.length; i += 4) if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 120) n++; return n;
};

async function apply(bytes: Uint8Array, ops: any[]) {
  if (isSigned(bytes)) throw new Error('This PDF is digitally signed, so editing it would break the signature.');
  let doc = await load(bytes);
  const warnings = new Set<string>(), dels = ops.filter((o) => o.t === 'delete'), covers: any[] = [];
  if (dels.length) {
    const hit = new Set<any>();
    for (const p of new Set<number>(dels.map((o) => o.page))) {
      const page = doc.getPages()[p], cb = page.getCropBox(), mine = dels.filter((o) => o.page === p && !o.img);
      const hits = removeText(doc, page, mine.map((o) => { const [a, b, c, d] = o.rect; return [cb.x + a, cb.y + cb.height - d, cb.x + c, cb.y + cb.height - b]; }));
      hits.forEach((k) => hit.add(mine[k]));
    }
    const stripped = await doc.save();
    const before = await openJs(bytes), after = await openJs(stripped);
    try {
      for (const p of new Set<number>(dels.map((o) => o.page))) {
        const a = await before.getPage(p + 1), b = await after.getPage(p + 1);
        const c0 = await draw(a, SCALE), c1 = await draw(b, SCALE), left = await linesOf(b);
        for (const o of dels.filter((x) => x.page === p)) {
          const [x0, y0, x1, y1] = o.rect;
          const readable = !o.img && left.some((l) => l.bbox[0] < x1 && l.bbox[2] > x0 && l.bbox[1] < y1 - 1 && l.bbox[3] > y0 + 1);
          const ink0 = ink(c0, o.rect, SCALE), showing = ink0 >= 6 && ink(c1, o.rect, SCALE) >= 0.6 * ink0;
          if (o.cover) covers.push({ page: p, rect: o.cover, fill: o.fill });
          else if (readable || showing || !hit.has(o)) covers.push({ page: p, rect: o.rect, fill: o.fill });
          if (readable) warnings.add(`Some text on page ${p + 1} could not be removed from the file itself, so it was covered instead. It may still be found by searching the PDF.`);
          if (o.img) warnings.add(`The picture on page ${p + 1} was covered, not removed. It is still inside the file.`);
        }
      }
    } finally { await before.destroy(); await after.destroy(); }
    doc = await load(stripped);
  }
  const pages = doc.getPages(), fonts = new Map<string, any>();
  const box = (o: any) => { const page = pages[o.page], cb = page.getCropBox(), [x0, y0, x1, y1] = o.rect; return { page, x: cb.x + x0, y: cb.y + cb.height - y1, w: x1 - x0, h: y1 - y0 }; };
  for (const c of covers) { const b = box(c); b.page.drawRectangle({ x: b.x, y: b.y, width: b.w, height: b.h, color: colour(c.fill, '#ffffff') }); }
  for (const o of ops) {
    if (o.t === 'delete') continue;
    if (!pages[o.page]) throw new Error('An edit points at a page that does not exist.');
    if (o.t === 'text') {
      const text = String(o.text || '').slice(0, 4000); if (!text.trim()) continue;
      const page = pages[o.page], cb = page.getCropBox(), size = clamp(o.size, 6, 72, 12), name = fontFor(o);
      if (!fonts.has(name)) fonts.set(name, await doc.embedFont(name));
      text.split('\n').forEach((line, k) => {
        page.pushOperators(pushGraphicsState(), setCharacterSpacing(clamp(o.track, 0, 40, 0)));
        try { page.drawText(line, { x: cb.x + +o.x, y: cb.y + cb.height - (+o.y + size * 0.9465 + k * size * 1.2), size, font: fonts.get(name), color: colour(o.color) }); }
        catch { throw new Error('PDF text can use Latin letters, digits and common punctuation only.'); }
        page.pushOperators(popGraphicsState());
      });
    } else if (o.t === 'sign') {
      const b = box(o), img = await doc.embedPng(o.png), k = Math.min(b.w / img.width, b.h / img.height), w = img.width * k, h = img.height * k;
      b.page.drawImage(img, { x: b.x + (b.w - w) / 2, y: b.y + (b.h - h) / 2, width: w, height: h });
    } else if (o.t === 'shape') {
      const b = box(o), col = colour(o.color, '#dc2626'), lw = clamp(o.w, 0.5, 12, 2), { page, x, y, w, h } = b;
      const line = (ax: number, ay: number, bx: number, by: number) => page.drawLine({ start: { x: ax, y: ay }, end: { x: bx, y: by }, thickness: lw, color: col, lineCap: 1 });
      if (o.kind === 'highlight') page.drawRectangle({ x, y, width: w, height: h, color: col, opacity: 0.35 });
      else if (o.kind === 'rect') page.drawRectangle({ x, y, width: w, height: h, borderColor: col, borderWidth: lw });
      else if (o.kind === 'ellipse') page.drawEllipse({ x: x + w / 2, y: y + h / 2, xScale: w / 2, yScale: h / 2, borderColor: col, borderWidth: lw });
      else if (o.kind === 'line' || o.kind === 'arrow') {
        let [ax, ay, bx, by] = o.flip ? [x, y, x + w, y + h] : [x, y + h, x + w, y];
        if (o.rev) [ax, ay, bx, by] = [bx, by, ax, ay];
        line(ax, ay, bx, by);
        if (o.kind === 'arrow') { const ang = Math.atan2(by - ay, bx - ax), hl = 6 + lw * 2; for (const s of [-0.45, 0.45]) line(bx, by, bx - hl * Math.cos(ang + s), by - hl * Math.sin(ang + s)); }
      } else if (o.kind === 'check') { line(x + w * .12, y + h * .5, x + w * .4, y + h * .18); line(x + w * .4, y + h * .18, x + w * .9, y + h * .86); }
      else if (o.kind === 'cross') { line(x + w * .15, y + h * .15, x + w * .85, y + h * .85); line(x + w * .15, y + h * .85, x + w * .85, y + h * .15); }
      else throw new Error('Unknown shape.');
    } else throw new Error('Unknown edit.');
  }
  return { bytes: await doc.save(), warnings: [...warnings] };
}

// ---------- certificate ----------
async function makeCertificate(name: string, email: string, password: string) {
  if (!name.trim() || password.length < 8) throw new Error('Enter a name and a password of at least 8 characters.');
  forge.options.usePureJavaScript = false;
  const keys = await new Promise<any>((ok, no) => forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 }, (e: any, k: any) => (e ? no(e) : ok(k))));
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + forge.util.bytesToHex(forge.random.getBytesSync(16));
  cert.validity.notBefore = new Date(Date.now() - 300e3);
  cert.validity.notAfter = new Date(Date.now() + 3 * 365 * 86400e3);
  const who: any[] = [{ name: 'commonName', value: forge.util.encodeUtf8(name.trim()), valueTagClass: forge.asn1.Type.UTF8 }];
  if (email.trim()) who.push({ name: 'emailAddress', value: email.trim().slice(0, 120), valueTagClass: forge.asn1.Type.IA5STRING });
  cert.setSubject(who); cert.setIssuer(who);
  cert.setExtensions([{ name: 'basicConstraints', cA: false, critical: true }, { name: 'keyUsage', digitalSignature: true, nonRepudiation: true, critical: true }, { name: 'extKeyUsage', emailProtection: true }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: 'aes256' });
  return Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary');
}

async function certify(bytes: Uint8Array, p12: Uint8Array, password: string, { reason = '', location = '', page = 0, visible = true }) {
  if (isSigned(bytes)) throw new Error('This PDF already has a digital signature.');
  let signer: any, name = '';
  try {
    signer = new P12Signer(Buffer.from(p12), { passphrase: password });
    const bag: any = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(Buffer.from(p12).toString('binary')), password);
    const c = bag.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag][0].cert;
    name = forge.util.decodeUtf8(c.subject.getField('CN').value);
  } catch { throw new Error('The certificate could not be opened. Check the password and that the file is a .p12 or .pfx certificate with its private key.'); }
  const doc = await load(bytes);
  const pg = doc.getPages()[Math.max(0, Math.min(page, doc.getPageCount() - 1))], box = pg.getCropBox(), font = await doc.embedFont(StandardFonts.Helvetica);
  const when = new Date();
  if (visible) pg.drawText(`Digitally signed by ${name}\nDate: ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC`.replace(/[^\x20-\x7e\n\xa0-\xff]/g, '?'), { x: box.x + box.width - 250, y: box.y + 48, size: 9, lineHeight: 12, font });
  pdflibAddPlaceholder({ pdfDoc: doc, reason, name, contactInfo: '', location, signingTime: when, signatureLength: 16000, widgetRect: [0, 0, 0, 0] });
  const ready = Buffer.from(await doc.save({ useObjectStreams: false }));
  return signpdf.sign(ready, signer, when);
}

// ---------- the four requests ----------
type Server = (path: string, opts: any) => Promise<any>;
const report = (server: Server, body: any) => server('/docedit/local', { method: 'POST', body: JSON.stringify(body) });

export async function localRequest(path: string, opts: any, server: Server, ref: string): Promise<any> {
  const p = JSON.parse(opts.body || '{}');
  if (path === '/docedit/inspect') {
    const info = await inspect(fromB64(p.data));
    await report(server, { action: 'open', pages: info.pages.length, count: !!p.count });   // plan limits: the server can refuse
    return { ...info, name: p.name };
  }
  if (path === '/docedit/apply') {
    const out = await apply(fromB64(p.data), p.ops);
    report(server, { action: 'edit', ref }).catch(() => {});
    return { name: p.name, data: toB64(out.bytes), warnings: out.warnings };
  }
  if (path === '/docedit/certificate') return { name: 'isift-signing-certificate.p12', data: toB64(await makeCertificate(p.name || '', p.email || '', p.password || '')) };
  if (path === '/docedit/certify') {
    const out = await certify(fromB64(p.data), fromB64(p.p12), p.password || '', p);
    report(server, { action: 'sign', ref }).catch(() => {});
    return { name: p.name, data: toB64(new Uint8Array(out)) };
  }
  throw new Error('This cannot be done on this device.');   // never fall through to the server with a file
}
