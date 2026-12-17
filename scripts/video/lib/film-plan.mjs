// Film planning only. No provider dispatch, no invented performance.
const positive = v => typeof v==='number' && Number.isFinite(v) && v>0;
export function planFilm({durationSeconds=5400,shotSeconds=6,deadlineSeconds=3600,workers=[],assemblySeconds=0,qualityReviewSeconds=0,now=Date.now()}={}) {
  if(!positive(durationSeconds)||durationSeconds>10800||!positive(shotSeconds)||shotSeconds>60||!positive(deadlineSeconds)||deadlineSeconds>86400||!Array.isArray(workers)||workers.length>100) throw Error('invalid film target');
  const count=Math.ceil(durationSeconds/shotSeconds);
  if(count>5000)throw Error('too many shots');
  const frameCount=Math.ceil(durationSeconds*24);
  const eligible=workers.filter(w=>typeof w.id==='string'&&w.id&&w.approved===true&&w.permittedWorkload===true&&w.hardStopVerified===true&&w.costUsd===0&&w.qualityPassed===true&&positive(w.measuredShotSeconds)&&w.measuredShotDuration===shotSeconds&&w.profile==='1080p24'&&positive(w.remainingSeconds)&&Number.isFinite(w.observedAt)&&now>=w.observedAt&&now-w.observedAt<=300000);
  if(new Set(eligible.map(w=>w.id)).size!==eligible.length)throw Error('duplicate workers');
  if(!positive(assemblySeconds)||!positive(qualityReviewSeconds))return {status:'blocked',reason:'unmeasured assembly or review',count,frameCount,assignments:[]};
  const renderWindow=deadlineSeconds-assemblySeconds-qualityReviewSeconds;
  if(renderWindow<=0)return {status:'blocked',reason:'deadline exhausted by assembly and review',count,frameCount,assignments:[]};
  const pool=eligible.map(w=>({...w,elapsed:0}));
  const assignments=[];
  for(let i=0;i<count;i++){
    pool.sort((a,b)=>(a.elapsed+a.measuredShotSeconds)-(b.elapsed+b.measuredShotSeconds)||a.id.localeCompare(b.id));
    const w=pool.find(w=>w.elapsed+w.measuredShotSeconds<=Math.min(renderWindow,w.remainingSeconds));
    if(!w)return {status:'blocked',reason:'insufficient verified free capacity',count,frameCount,planned:assignments.length,assignments:[]};
    assignments.push({shot:i,worker:w.id,startSeconds:w.elapsed,finishSeconds:w.elapsed+w.measuredShotSeconds,durationSeconds:Math.min(shotSeconds,durationSeconds-i*shotSeconds)});
    w.elapsed+=w.measuredShotSeconds;
  }
  return {status:'planned-not-rendered',count,frameCount,assignments,estimatedSeconds:Math.max(...pool.map(w=>w.elapsed))+assemblySeconds+qualityReviewSeconds,warning:'Based on supplied measured inputs; no reservation, dispatch, artistic quality guarantee or proof of provider terms.'};
}
