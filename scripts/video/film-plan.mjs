import fs from 'node:fs/promises';import {planFilm} from './lib/film-plan.mjs';
const file=process.argv[2];if(!file)throw Error('usage: bun scripts/video/film-plan.mjs <measured-capacity.json>');
const input=JSON.parse(await fs.readFile(file,'utf8'));const result=planFilm(input);console.log(JSON.stringify(result,null,2));if(result.status==='blocked')process.exitCode=2;
