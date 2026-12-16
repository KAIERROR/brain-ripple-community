import { parentPort, workerData } from 'node:worker_threads';
import { sheetsToText } from '@brain-ripple/contracts/sheet-text';
import type { OfficeJob, OfficeText } from './sandbox.ts';
import { docxToText, pptxToText } from './documents.ts';
import { pdfToText } from './pdf.ts';
import { xlsxToSheets } from './xlsx.ts';

export async function parseOffice(job: OfficeJob): Promise<OfficeText> {
  if (job.kind === 'pdf') return pdfToText(job.data, job.maxBytes);
  if (job.kind === 'docx') return docxToText(job.data, job.maxBytes, job.zip);
  if (job.kind === 'pptx') return pptxToText(job.data, job.maxBytes, job.zip);
  const sheets = xlsxToSheets(job.data, job.caps, job.zip);
  if (typeof sheets === 'string') return sheets;
  return sheetsToText(sheets, job.maxBytes, job.caps);
}

if (parentPort && workerData) {
  let answer: OfficeText;
  try {
    answer = await parseOffice(workerData as OfficeJob);
  } catch {
    // A parser bug on a strange file is the file's problem, not the API's: say it cannot be read.
    answer = 'invalid';
  }
  parentPort.postMessage(answer);
}
