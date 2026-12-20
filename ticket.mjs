import {parseReceipt} from './receipt-parse.mjs';

// All three OCR assets are served by the app and cached by its service worker.
export async function scanTicket(file) {
  const asset = path => new URL('./ocr/'+path, import.meta.url).href;
  if (!globalThis.Tesseract) await new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.onload=resolve; script.onerror=reject;
    script.src=asset('tesseract.min.js');
    document.head.append(script);
  });
  let worker, timer, expired=false;
  const scan=async()=>{
    worker=await globalThis.Tesseract.createWorker('eng',1,{
      workerPath:asset('worker.min.js'), workerBlobURL:false,
      corePath:asset('tesseract-core-lstm.wasm.js'), langPath:asset(''),
      cacheMethod:'none', errorHandler:()=>{}
    });
    if(expired) {await worker.terminate();return;}
    const {data}=await worker.recognize(file);
    const parsed=parseReceipt(data.text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean));
    return {merchant:parsed.merchant, date:parsed.date, totalCents:parsed.totalCents, totalSure:parsed.totalSure};
  };
  try {
    return await Promise.race([scan(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Scan timeout')),30000)})]);
  } finally {
    expired=true;clearTimeout(timer);await worker?.terminate();
  }
}

export function activity(txs, summaries, local) {
  const bySource=new Map(local.map(r=>[r.id,r]));
  for(const r of summaries) {
    if(r.deletedAt || r.removed || (r.txId && txs.some(t=>t.id===r.txId))) bySource.delete(r.id);
    else bySource.set(r.id,{...r,stage:r.email?'Email · awaiting bank':'Receipt · awaiting bank'});
  }
  return [...bySource.values()].map(r=>({
    id:r.id,merchant:r.merchant||'Receipt',date:r.date,createdAt:r.createdAt,
    amountCents:r.totalCents>0?-r.totalCents:null, estimate:true, category:r.stage
  }));
}