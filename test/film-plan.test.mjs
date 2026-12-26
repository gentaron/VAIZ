import {test,expect} from 'bun:test';import {planFilm} from '../scripts/video/lib/film-plan.mjs';
const now=1000000;
const w={id:'w',approved:true,permittedWorkload:true,hardStopVerified:true,costUsd:0,qualityPassed:true,measuredShotSeconds:10,measuredShotDuration:6,profile:'1080p24',remainingSeconds:100,observedAt:now};
test('full length target denied without measurement',()=>{const r=planFilm();expect(r.status).toBe('blocked');expect(r.count).toBe(900);expect(r.frameCount).toBe(129600);});
test('short measured capacity plan',()=>{const r=planFilm({durationSeconds:12,deadlineSeconds:60,workers:[w],assemblySeconds:5,qualityReviewSeconds:5,now});expect(r.status).toBe('planned-not-rendered');expect(r.estimatedSeconds).toBe(30);});
test('paid or stale worker denied',()=>{for(const worker of [{...w,costUsd:1},{...w,observedAt:0}])expect(planFilm({durationSeconds:12,workers:[worker],assemblySeconds:5,qualityReviewSeconds:5,now}).status).toBe('blocked');});
