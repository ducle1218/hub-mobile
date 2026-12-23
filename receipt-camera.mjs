// Estimate a bright sheet against the surrounding surface at preview resolution.
// Only the guide uses this estimate. Keep every pixel of the original capture.
export function paper(rgba,w,h) {
  const n=w*h, gray=new Uint8Array(n), queue=new Int32Array(n);
  let edge=0,count=0;
  for(let i=0;i<n;i++){
    const k=i*4;
    gray[i]=(rgba[k]+2*rgba[k+1]+rgba[k+2])>>2;
    if(i<w || i>=n-w || i%w===0 || i%w===w-1){edge+=gray[i];count++;}
  }
  const threshold=Math.max(104,edge/count+27);
  let best=null, max=n*.07;
  for(let start=0;start<n;start++){
    if(gray[start]<threshold)continue;
    let tail=0;
    function add(i){if(gray[i]>=threshold){gray[i]=0;queue[tail++]=i;}}
    add(start);
    const corners=[],scores=[-Infinity,-Infinity,-Infinity,-Infinity];
    for(let j=0;j<tail;j++){
      const i=queue[j],x=i%w,y=Math.floor(i/w);
      if(x)add(i-1);
      if(x<w-1)add(i+1);
      if(y)add(i-w);
      if(y<h-1)add(i+w);
      const ranks=[-x-y,x-y,x+y,y-x];
      for(let c=0;c<4;c++)if(ranks[c]>scores[c]){
        scores[c]=ranks[c];corners[c]=[x,y];
      }
    }
    if(tail<=max || corners.some(([x,y])=>x<=1||x>=w-2||y<=1||y>=h-2))continue;
    let area=0;
    for(let j=0;j<4;j++){
      const [x,y]=corners[j],[a,b]=corners[(j+1)%4];
      area+=(x*b-y*a)/2;
    }
    if(area>n*.09 && tail>area*.53 && tail<area*1.22){best=corners;max=tail;}
  }
  return best;
}

export function scanReceipt(onAccept,onPhoto){
  if(document.querySelector('.receipt-camera'))return;
  const dialog=document.createElement('dialog');
  dialog.className='receipt-camera';
  dialog.innerHTML=`<header><button type="button" data-cancel>Cancel</button><strong>Scan receipt</strong></header>
    <div class="rc-view"><div class="rc-image"><video playsinline muted autoplay></video><canvas hidden></canvas><svg aria-hidden="true" preserveAspectRatio="none"><polygon/></svg><i></i></div></div>
    <p role="status">Starting camera…</p>
    <footer><button type="button" data-photo>Photos</button><button type="button" data-shot aria-label="Capture receipt" disabled></button><button type="button" data-retry hidden>Retake</button><button type="button" data-use hidden>Use receipt</button></footer>`;
  const $=s=>dialog.querySelector(s),video=$('video'),still=$('canvas'),svg=$('svg'),outline=$('polygon');
  const shot=$('[data-shot]'),use=$('[data-use]'),retry=$('[data-retry]'),photo=$('[data-photo]'),hint=$('p');
  const sample=document.createElement('canvas'),ctx=sample.getContext('2d',{willReadFrequently:true});
  let stream,timer,epoch=0,paused=false,takenAt,points;
  function stop(){
    epoch++;clearInterval(timer);
    stream?.getTracks().forEach(t=>t.stop());stream=null;video.srcObject=null;
  }
  function close(){
    stop();document.removeEventListener('visibilitychange',visibility);
    dialog.close();dialog.remove();still.width=still.height=0;
  }
  function visibility(){
    if(document.hidden && !video.hidden){paused=true;stop();shot.disabled=true;}
    else if(!document.hidden && paused){paused=false;start();}
  }
  function preview(){
    if(video.readyState<2 || !video.videoWidth)return;
    shot.disabled=false;
    const ratio=video.videoWidth/video.videoHeight;
    const w=Math.round(180*Math.min(1,ratio)),h=Math.round(180/Math.max(1,ratio));
    if(sample.width!==w||sample.height!==h){
      sample.width=w;sample.height=h;points=null;
      $('.rc-image').style.aspectRatio=String(ratio);
      $('.rc-image').style.width='min(100cqw,'+(100*ratio)+'cqh)';
      svg.setAttribute('viewBox','0 0 '+w+' '+h);
    }
    ctx.drawImage(video,0,0,w,h);
    const found=paper(ctx.getImageData(0,0,w,h).data,w,h);
    if(found && points)found.forEach((p,i)=>p.forEach((v,k)=>p[k]=.55*v+.45*points[i][k]));
    points=found;
    const guide=found||[[w*.16,h*.08],[w*.84,h*.08],[w*.84,h*.92],[w*.16,h*.92]];
    outline.setAttribute('points',guide.join(' '));
    svg.classList.toggle('found',!!found);
    const message=found?'Receipt detected · Hold steady':'Fit the whole receipt in the frame';
    if(hint.textContent!==message)hint.textContent=message;
  }
  async function start(){
    stop();
    const current=epoch;
    points=null;shot.disabled=true;video.hidden=false;still.hidden=true;
    retry.hidden=use.hidden=true;photo.hidden=shot.hidden=false;
    dialog.classList.remove('review');hint.textContent='Starting camera…';
    try{
      const feed=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:2560},height:{ideal:1920}},audio:false});
      if(epoch!==current){feed.getTracks().forEach(t=>t.stop());return;}
      stream=feed;video.srcObject=feed;await video.play();
      if(epoch!==current)return;
      timer=setInterval(preview,140);preview();
    }catch{
      if(epoch!==current)return;
      stop();hint.textContent='Camera unavailable. Choose a photo or allow camera access and retry.';
      retry.textContent='Retry';
      retry.hidden=false;shot.hidden=true;
    }
  }
  shot.onclick=()=>{
    if(!video.videoWidth||shot.disabled)return;
    still.width=video.videoWidth;still.height=video.videoHeight;
    still.getContext('2d').drawImage(video,0,0);takenAt=new Date().toISOString();
    video.hidden=true;still.hidden=false;stop();
    dialog.classList.add('review');hint.textContent='Check that the store, date and total are clear';
    retry.textContent='Retake';
    shot.hidden=photo.hidden=true;retry.hidden=use.hidden=false;use.focus();
  };
  use.onclick=()=>{
    const current=epoch;
    use.disabled=retry.disabled=true;
    still.toBlob(file=>{
      if(epoch!==current)return;
      if(!file){hint.textContent='Could not save this frame. Try again.';use.disabled=retry.disabled=false;return;}
      close();onAccept(file,takenAt);
    },'image/jpeg',.96);
  };
  retry.onclick=start;
  photo.onclick=()=>{close();onPhoto();};
  $('[data-cancel]').onclick=close;
  dialog.oncancel=e=>{e.preventDefault();close();};
  document.body.append(dialog);dialog.showModal();
  document.addEventListener('visibilitychange',visibility);
  start();
}
