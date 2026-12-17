import * as pdfjsLib from '/pdfjs/build/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/build/pdf.worker.min.mjs';

const docs = new Map();
export const loadPdf = (url) => {
  if (!docs.has(url)) docs.set(url, pdfjsLib.getDocument({ url, cMapUrl: '/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/pdfjs/standard_fonts/' }).promise);
  return docs.get(url);
};

// 페이지를 cssWidth 폭으로 그리고 { canvas, ratio(가로/세로) }를 돌려줘요
export async function renderPage(pdf, n, cssWidth) {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const vp = page.getViewport({ scale: (cssWidth / base.width) * dpr });
  const canvas = document.createElement('canvas');
  canvas.width = vp.width; canvas.height = vp.height;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  return { canvas, ratio: base.width / base.height };
}

const thumbs = new Map();
export const thumb = (url, n) => {
  const key = url + '#' + n;
  if (!thumbs.has(key)) thumbs.set(key, loadPdf(url).then((pdf) => renderPage(pdf, n, 300)).then(({ canvas }) => canvas.toDataURL('image/jpeg', 0.8)));
  return thumbs.get(key);
};
// data-thumb="n" 이 붙은 <img>를 순서대로 채워요
export async function fillThumbs(root, url) {
  for (const img of root.querySelectorAll('img[data-thumb]')) {
    if (!img.isConnected) return;
    img.src = await thumb(url, Number(img.dataset.thumb));
  }
}
