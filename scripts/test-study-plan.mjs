#!/usr/bin/env node
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";
runNpx(["esbuild","src/lib/osler/study-plan.ts","--bundle","--platform=node","--format=cjs","--outfile=out/.study-plan.cjs","--log-level=error"]);
const { buildStudyPlan } = createRequire(import.meta.url)("../out/.study-plan.cjs");
const failures=[];
const eq=(a,b,label)=>{if(JSON.stringify(a)!==JSON.stringify(b))failures.push(`${label}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`)};
let p=buildStudyPlan({dueReviews:100,weakTopics:3,daysToExam:null});
eq([p.due,p.weak,p.fresh,p.total],[12,9,9,30],"balanced");
p=buildStudyPlan({dueReviews:100,weakTopics:3,daysToExam:1});
eq([p.due,p.weak,p.fresh],[17,14,0],"imminent no fresh");
p=buildStudyPlan({dueReviews:2,weakTopics:0,daysToExam:null});
eq([p.due,p.weak,p.fresh,p.total],[2,0,28,30],"spare to fresh");
p=buildStudyPlan({dueReviews:0,weakTopics:2,daysToExam:7});
eq(p.pressure,"near","near pressure");
if(p.fresh>=9)failures.push("near fresh should shrink");
if(failures.length){console.error(failures.join("\n"));process.exit(1)}
console.log("study plan: ok");
